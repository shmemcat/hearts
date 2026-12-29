"""Game-owned account cleanup and write exclusion for the single game worker.

The receipt tables use separate metadata so the pinned legacy bootstrap remains
unchanged. Provision them explicitly before enabling the remote account client.
"""

from contextlib import nullcontext
from functools import wraps
import inspect
import json
import secrets
import threading
from urllib.parse import parse_qs
import uuid
from engineio import exceptions as eio_exceptions
from engineio import packet as eio_packet
from flask import Blueprint, current_app, g, jsonify, request
from flask_socketio import emit
from socketio.exceptions import ConnectionRefusedError
from wsproto.utilities import ProtocolError as WebSocketProtocolError
from sqlalchemy import (
    Column,
    DateTime,
    Integer,
    MetaData,
    String,
    Table,
    select,
)
from sqlalchemy.exc import SQLAlchemyError
from hearts_server.extensions import db
from hearts_server.account_contracts import AccountsUnavailable
from hearts_server.schema import schema_ready
from hearts_server.time_utils import utcnow

metadata = MetaData()
_MISSING = object()
POLLING_CLOSE_DRAIN_SECONDS = 1.5
receipts = {}
versions = {}
for game in ("hearts",):
    receipts[game] = Table(
        game + "_account_deletions",
        metadata,
        Column("user_id", Integer, primary_key=True),
        Column("request_id", String(32), nullable=False),
        Column("deleted_at", DateTime, nullable=False),
    )
    versions[game] = Table(
        game + "_account_schema_version",
        metadata,
        Column("version", String(32), primary_key=True),
    )


class GameGate:
    """Thread-aware reentrant gate; never held during identity validation."""

    def __init__(self):
        self.lock, self._owner, self.depth = (threading.RLock(), None, 0)

    @property
    def owner(self):
        ident = threading.get_ident()
        return ident if self._owner == ident else None

    def _is_owned(self) -> bool:
        return self._owner == threading.get_ident()

    def outside_gate(self) -> bool:
        return self._owner != threading.get_ident()

    def __enter__(self):
        self.lock.acquire()
        self._owner = threading.get_ident()
        self.depth += 1
        return self

    def __exit__(self, *args):
        self.depth -= 1
        if not self.depth:
            self._owner = None
        self.lock.release()


def game_lock():
    return current_app.extensions.get("game_account_gate", nullcontext())


def accounts_available(user_id):
    if not user_id or not current_app.extensions.get("remote_accounts_enabled"):
        return True
    from hearts_server.account_access import accounts

    try:
        accounts().public_profiles([user_id])
        return True
    except AccountsUnavailable:
        return False


def games_for_app():
    return ("hearts",)


def deleted_user_ids(user_ids, game=None):
    """Return the subset of user_ids with a deletion receipt in batched queries."""
    if not current_app.extensions.get("remote_accounts_enabled"):
        return set()
    ids = sorted({uid for uid in user_ids if uid})
    if not ids:
        return set()
    deleted = set()
    for name in (game,) if game else games_for_app():
        col = receipts[name].c.user_id
        for offset in range(0, len(ids), 500):
            chunk = ids[offset : offset + 500]
            deleted.update(
                db.session.execute(select(col).where(col.in_(chunk))).scalars()
            )
    return deleted


def is_deleted(user_id, game=None):
    if not current_app.extensions.get("remote_accounts_enabled") or not user_id:
        return False
    return user_id in deleted_user_ids([user_id], game=game)


def _legacy_games():
    from hearts_server.models import ActiveGame

    rows = db.session.execute(
        select(ActiveGame.state_json).where(ActiveGame.is_multiplayer.is_(True))
    ).scalars()
    return any(
        json.loads(state_json).get("account_links_version", 0) < 1
        for state_json in rows
    )


def _receipt(game, user_id, request_id):
    if not db.session.execute(
        select(receipts[game].c.user_id).where(receipts[game].c.user_id == user_id)
    ).first():
        db.session.execute(
            receipts[game]
            .insert()
            .values(
                user_id=user_id, request_id=request_id, deleted_at=utcnow()
            )
        )


def _cleanup_hearts(user_id):
    from hearts_server.models import (
        ActiveGame,
        UserStats,
        DifficultyStats,
        UserPreferences,
        GameResult,
    )
    from hearts_server import (
        game_routes,
        game_socket,
        lobby,
        lobby_socket,
        multiplayer_socket as mp,
    )
    from hearts_server.stats_routes import _recorded_games

    if _legacy_games():
        return False
    socketio = current_app.extensions["socketio"]
    identities = current_app.extensions.get("game_socket_identities", {})
    solo_ids = [row.game_id for row in ActiveGame.query.filter_by(user_id=user_id)]
    for game_id in solo_ids:
        game_routes._store.pop(game_id, None)
    for sid, game_id in list(game_socket._sid_to_game_id.items()):
        if game_id in solo_ids:
            game_socket._sid_to_game_id.pop(sid, None)
            game_socket._sid_to_icon.pop(sid, None)
            identities.pop(("/game", sid), None)
            _release_active_socket("/game", sid)
            socketio.server.disconnect(sid, namespace="/game")
    rows = {row.game_id: row for row in ActiveGame.query.filter_by(is_multiplayer=True)}
    for game_id in set(rows) | set(mp._runners) | set(mp._game_auth):
        row = rows.get(game_id)
        if row is not None:
            retired = json.loads(row.state_json)
            if retired.get("_closed"):
                retired["_recorded_users"] = [uid for uid in retired.get("_recorded_users", []) if uid != user_id]
                for seat in retired.get("seats", []):
                    if seat.get("user_id") == user_id:
                        seat.update(user_id=None, player_token=None, name="Deleted player")
                row.state_json = json.dumps(retired)
                continue
        runner = mp._runners.get(game_id)
        if runner is None:
            if row is None:
                for seat_index, uid in list(mp._game_auth.get(game_id, {}).items()):
                    if uid == user_id:
                        mp._game_auth[game_id].pop(seat_index, None)
                continue
            from hearts_server.multiplayer_runner import MultiplayerRunner

            runner = MultiplayerRunner.from_json(row.state_json)
        changed = False
        for index, seat in enumerate(runner.seats):
            if (
                seat.user_id != user_id
                and mp._game_auth.get(game_id, {}).get(index) != user_id
            ):
                continue
            token = seat.player_token
            if runner.is_active_human(index):
                runner.concede_player(index)
            seat.name, seat.icon, seat.user_id = (f"Bot {index + 1}", "robot", None)
            seat.is_human, seat.conceded, seat.player_token = (False, True, None)
            mp._game_auth.get(game_id, {}).pop(index, None)
            mp._cancel_idle_timer(game_id, index)
            if token:
                timer = mp._disconnect_timers.pop(token, None)
                if timer:
                    timer.cancel()
                sid = mp._token_to_sid.pop(token, None)
                if sid:
                    mp._sid_to_game.pop(sid, None)
                    identities.pop(("/multi", sid), None)
                    _release_active_socket("/multi", sid)
                    socketio.server.disconnect(sid, namespace="/multi")
            changed = True
        if changed:
            if row is not None:
                row.state_json = runner.to_json()
            if game_id in mp._runners:
                mp._runners[game_id] = runner
                cleaned_games = g.get("hearts_cleaned_games")
                if cleaned_games is None:
                    cleaned_games = set()
                    g.hearts_cleaned_games = cleaned_games
                cleaned_games.add(game_id)
    for value in list(lobby._lobbies.values()):
        for index, seat in enumerate(value.seats):
            if seat and seat.user_id == user_id:
                token, sid = (seat.player_token, seat.sid)
                lobby.cancel_disconnect_timer(value, token)
                lobby_socket.cancel_lobby_departure(value.code, token)
                value.player_tokens.pop(token, None)
                value.seats[index] = None
                if sid:
                    lobby_socket._sid_to_lobby.pop(sid, None)
                    identities.pop(("/lobby", sid), None)
                    _release_active_socket("/lobby", sid)
                    socketio.server.disconnect(sid, namespace="/lobby")
                if value.host_token == token:
                    if lobby.migrate_host(value.code) is None:
                        value.host_token = uuid.uuid4().hex
                if value.status == "finished":
                    lobby_socket.cancel_lobby_timers(value.code)
                cleaned_lobbies = g.get("hearts_cleaned_lobbies")
                if cleaned_lobbies is None:
                    cleaned_lobbies = set()
                    g.hearts_cleaned_lobbies = cleaned_lobbies
                cleaned_lobbies.add(value.code)
    cleaned_spectator_games = set()
    for key, uid in list(identities.items()):
        if uid == user_id:
            ns, sid = key
            identities.pop(key, None)
            if ns == "/lobby":
                lobby_socket._sid_to_lobby.pop(sid, None)
            elif ns == "/multi":
                info = mp._sid_to_game.pop(sid, None)
                for gid, specs in list(mp._spectator_sids.items()):
                    if sid in specs:
                        specs.discard(sid)
                        if not specs:
                            mp._spectator_sids.pop(gid, None)
                if info and info.get("spectator") and info.get("game_id"):
                    cleaned_spectator_games.add(info["game_id"])
            elif ns == "/game":
                game_socket._sid_to_game_id.pop(sid, None)
                game_socket._sid_to_icon.pop(sid, None)
            _release_active_socket(ns, sid)
            socketio.server.disconnect(sid, namespace=ns)
    for sid, info in list(mp._sid_to_game.items()):
        if info.get("spectator") and info.get("user_id") == user_id:
            mp._sid_to_game.pop(sid, None)
            gid = info.get("game_id")
            if gid:
                specs = mp._spectator_sids.get(gid)
                if specs:
                    specs.discard(sid)
                    if not specs:
                        mp._spectator_sids.pop(gid, None)
                cleaned_spectator_games.add(gid)
            _release_active_socket("/multi", sid)
            socketio.server.disconnect(sid, namespace="/multi")
    if cleaned_spectator_games:
        existing_spec_games = g.get("hearts_cleaned_spectator_games")
        if existing_spec_games is None:
            g.hearts_cleaned_spectator_games = set(cleaned_spectator_games)
        else:
            existing_spec_games.update(cleaned_spectator_games)
    for key in list(_recorded_games):
        if str(key).startswith(str(user_id) + ":"):
            _recorded_games.discard(key)
    for model in (ActiveGame, UserStats, DifficultyStats, UserPreferences, GameResult):
        model.query.filter_by(user_id=user_id).delete(synchronize_session=False)
    return True


def resume_cleaned_games(app, game_ids):
    """Publish committed cleanup and resume bots without delaying the account ACK."""
    from hearts_server import multiplayer_socket as mp
    from hearts_server.multiplayer_game_ops import advance_if_bot_turn

    with app.app_context():
        try:
            with game_lock():
                socketio = app.extensions["socketio"]
                for game_id in game_ids:
                    runner = mp._runners.get(game_id)
                    if runner is None:
                        continue
                    if runner.terminated:
                        mp._on_game_complete(game_id, runner, socketio)
                        continue
                    mp._emit_state_to_all(game_id, runner, socketio)
                    if runner.state.game_over:
                        socketio.emit(
                            "game_terminated", {}, room=mp._room(game_id), namespace="/multi"
                        )
                        mp._cancel_all_idle_timers(game_id)
                        mp._delete_game(game_id)
                        mp._game_auth.pop(game_id, None)
                    else:
                        advance_if_bot_turn(game_id, runner, mp._build_ops(socketio, app))
        finally:
            db.session.remove()


def register_private_game_api(app):
    blueprint = Blueprint(
        "private_game_accounts", __name__, url_prefix="/_internal/games/v1"
    )

    @blueprint.post("/<game>/<operation>")
    def dispatch(game, operation):
        if (
            game not in games_for_app()
            or operation not in {"preferences", "delete-user"}
            or (operation == "preferences" and game != "hearts")
        ):
            return (jsonify(error="Not found"), 404)
        expected = app.config["GAME_ACCOUNT_TOKENS"].get(game, "")
        token = request.headers.get("Authorization", "")
        if (
            request.headers.get("X-Cards-Service") != "accounts"
            or not expected
            or len(token) > 1024
            or (not token.startswith("Bearer "))
            or (
                not secrets.compare_digest(
                    token[7:].encode("utf-8"), expected.encode("utf-8")
                )
            )
        ):
            return (jsonify(error="Unauthorized"), 401)
        from hearts_server.account_http import body

        data = body()
        user_id = data.get("user_id")
        if type(user_id) is not int or not 0 < user_id < 2**63:
            return (jsonify(error="Invalid user ID"), 400)
        with game_lock():
            if operation == "preferences":
                from hearts_server.models import UserPreferences

                row = (
                    None
                    if is_deleted(user_id)
                    else UserPreferences.query.filter_by(user_id=user_id).first()
                )
                return jsonify(version=1, preferences=row.to_dict() if row else None)
            request_id = data.get("request_id")
            if (
                not isinstance(request_id, str)
                or len(request_id) != 32
                or any((c not in "0123456789abcdef" for c in request_id))
            ):
                return (jsonify(error="Invalid request ID"), 400)
            if not is_deleted(user_id, game):
                try:
                    complete = _cleanup_hearts(user_id)
                    if not complete:
                        db.session.rollback()
                        return (
                            jsonify(version=1, deleted=False, request_id=request_id),
                            202,
                        )
                    _receipt(game, user_id, request_id)
                    db.session.commit()
                    from hearts_server.lobby import get_lobby

                    for code in g.pop("hearts_cleaned_lobbies", set()):
                        lobby = get_lobby(code)
                        if lobby:
                            if lobby.status == "finished":
                                app.extensions["socketio"].emit(
                                    "lobby_closed",
                                    {},
                                    room=f"lobby:{code}",
                                    namespace="/lobby",
                                )
                            else:
                                app.extensions["socketio"].emit(
                                    "lobby_update",
                                    lobby.to_dict(),
                                    room=f"lobby:{code}",
                                    namespace="/lobby",
                                )
                                if lobby.previous_game_id:
                                    host_seat = lobby.player_tokens.get(
                                        lobby.host_token
                                    )
                                    app.extensions["socketio"].emit(
                                        "host_changed",
                                        {"host_seat": host_seat},
                                        room=f"game:{lobby.previous_game_id}",
                                        namespace="/multi",
                                    )
                    changed = g.pop("hearts_cleaned_games", set())
                    if changed:
                        app.extensions["socketio"].start_background_task(
                            resume_cleaned_games, app, changed
                        )
                    cleaned_spec_games = g.pop("hearts_cleaned_spectator_games", set())
                    if cleaned_spec_games:
                        from hearts_server import multiplayer_socket as mp

                        for spec_game_id in cleaned_spec_games:
                            runner = mp._runners.get(spec_game_id)
                            if runner is None or not runner.terminated:
                                mp._emit_spectators_to_all(
                                    spec_game_id, runner, app.extensions["socketio"]
                                )
                except (SQLAlchemyError, ValueError, KeyError, TypeError):
                    db.session.rollback()
                    return (jsonify(error="Cleanup will retry"), 503)
            return jsonify(version=1, deleted=True, request_id=request_id)

    @blueprint.after_request
    def no_store(response):
        response.headers["Cache-Control"] = "no-store"
        return response

    app.register_blueprint(blueprint)


def _extract_auth_token(auth):
    if not isinstance(auth, dict):
        return None
    raw = auth.get("auth_token")
    if not isinstance(raw, str):
        return None
    token = raw.strip()
    return token or None


def get_socket_auth_token(namespace, sid):
    active_lock = current_app.extensions.get("active_socket_lock")
    auth_tokens = current_app.extensions.get("game_socket_auth_tokens")
    if auth_tokens is None:
        return None
    key = (namespace, sid)
    if active_lock is None:
        return auth_tokens.get(key)
    with active_lock:
        return auth_tokens.get(key)


def _set_socket_auth_token(namespace, sid, token):
    active_lock = current_app.extensions.get("active_socket_lock")
    auth_tokens = current_app.extensions.get("game_socket_auth_tokens")
    if auth_tokens is None:
        return
    key = (namespace, sid)
    if active_lock is None:
        if token:
            auth_tokens[key] = token
        else:
            auth_tokens.pop(key, None)
        return
    with active_lock:
        if token:
            auth_tokens[key] = token
        else:
            auth_tokens.pop(key, None)


def _pop_socket_auth_token(namespace, sid):
    active_lock = current_app.extensions.get("active_socket_lock")
    auth_tokens = current_app.extensions.get("game_socket_auth_tokens")
    if auth_tokens is None:
        return None
    key = (namespace, sid)
    if active_lock is None:
        return auth_tokens.pop(key, None)
    with active_lock:
        return auth_tokens.pop(key, None)


def _release_active_socket(namespace, sid):
    active_lock = current_app.extensions.get("active_socket_lock")
    active_sids = current_app.extensions.get("active_socket_sids")
    auth_tokens = current_app.extensions.get("game_socket_auth_tokens")
    key = (namespace, sid)
    if active_lock is None:
        if active_sids is not None:
            active_sids.discard(key)
        if auth_tokens is not None:
            auth_tokens.pop(key, None)
        return
    with active_lock:
        if active_sids is not None:
            active_sids.discard(key)
        if auth_tokens is not None:
            auth_tokens.pop(key, None)


def _accepts_connect_auth(handler):
    sig = inspect.signature(handler)
    for param in sig.parameters.values():
        if param.kind in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.VAR_POSITIONAL,
        ):
            return True
    return False


def _prime_identity(auth=None):
    from hearts_server.account_access import accounts

    port = accounts()
    g.pop("cards_account_event_primed", None)
    port.refresh()
    user = port.cookie_user()
    token = request.headers.get("Authorization", "")
    if not user and token.startswith("Bearer "):
        bearer = token[7:].strip()
        if bearer:
            user = port.legacy_user(bearer)
    if not user:
        auth_token = _extract_auth_token(auth)
        if auth_token:
            user = port.legacy_user(auth_token)
    if not user:
        raw_arg_token = request.args.get("auth_token")
        arg_token = raw_arg_token.strip() if isinstance(raw_arg_token, str) else ""
        if arg_token:
            user = port.legacy_user(arg_token)
    g.cards_account_event_primed = True
    if user:
        g.current_user = user
    else:
        g.pop("current_user", None)
    return user


def install_remote_runtime(app):
    app.extensions["game_account_gate"] = GameGate()
    app.extensions["remote_accounts_enabled"] = True
    app.extensions["game_socket_identities"] = {}
    app.extensions["game_socket_auth_tokens"] = {}
    app.extensions["active_socket_sids"] = set()
    app.extensions["active_socket_lock"] = threading.Lock()
    with app.app_context():
        if db.engine.dialect.name == "sqlite":
            from sqlalchemy import event

            @event.listens_for(db.engine, "connect")
            def foreign_keys(connection, record):
                connection.execute("PRAGMA foreign_keys=ON")

    register_private_game_api(app)

    @app.before_request
    def prepare_game_request():
        if request.path.startswith("/_internal/") or request.endpoint in {
            "health",
            "ready",
        }:
            return None
        if not schema_ready():
            return (jsonify(error="Game account integration is not ready."), 503)
        db.session.rollback()
        user = _prime_identity()
        if (
            request.blueprint
            in {
                "games",
                "stats",
                "prefs",
                "lobbies",
            }
            or request.endpoint == "leaderboard.reset_month"
        ):
            gate = app.extensions["game_account_gate"]
            gate.__enter__()
            g.cards_game_gate = gate
            if user and is_deleted(user.id):
                return (jsonify(error="Your account is no longer available."), 401)

    @app.teardown_request
    def finish_game_request(error):
        gate = g.pop("cards_game_gate", None)
        if gate:
            gate.__exit__(None, None, None)
        g.pop("cards_account_event_primed", None)
        g.pop("cards_remote_accounts", None)
        g.pop("hearts_cleaned_games", None)
        g.pop("hearts_cleaned_spectator_games", None)
        g.pop("hearts_cleaned_lobbies", None)


def install_socket_dispatch(socketio, app=None):
    original = socketio.on
    server = socketio.server
    eio = server.eio
    eio_pending = [0]
    eio_pending_local = threading.local()
    closing_lock = threading.Lock()
    closing_eio_sids = {}

    def _is_closing_eio(eio_sid):
        with closing_lock:
            return eio_sid in closing_eio_sids

    def _finalize_closing_eio(eio_sid, sock=None):
        with closing_lock:
            was_closing = eio_sid in closing_eio_sids
            timer = closing_eio_sids.pop(eio_sid, None)
        if timer is not None:
            timer.cancel()
        target_sock = sock if sock is not None else eio.sockets.get(eio_sid)
        if was_closing and target_sock is not None:
            target_sock.close(
                wait=False,
                abort=True,
                reason=eio.reason.SERVER_DISCONNECT,
            )
        eio.sockets.pop(eio_sid, None)
        server.environ.pop(eio_sid, None)

    def _wrap_socket_get(eio_sid, sock):
        if getattr(sock, "_hearts_guarded_get", False):
            return
        original_handle_get = sock.handle_get_request

        def guarded_handle_get(req_environ, start_response):
            connections = [
                s.strip()
                for s in req_environ.get("HTTP_CONNECTION", "").lower().split(",")
            ]
            transport = req_environ.get("HTTP_UPGRADE", "").lower()
            is_upgrade = (
                "upgrade" in connections
                and transport in sock.upgrade_protocols
            )
            if is_upgrade and _is_closing_eio(eio_sid):
                return eio._bad_request("Session is closing")
            try:
                return original_handle_get(req_environ, start_response)
            finally:
                if (
                    not is_upgrade
                    and not sock.upgrading
                    and not sock.upgraded
                    and _is_closing_eio(eio_sid)
                ):
                    _finalize_closing_eio(eio_sid, sock)

        sock.handle_get_request = guarded_handle_get
        sock._hearts_guarded_get = True

    def _schedule_polling_close(eio_sid, sock):
        if sock.closed:
            _finalize_closing_eio(eio_sid, sock)
            return
        _wrap_socket_get(eio_sid, sock)
        with closing_lock:
            if eio_sid in closing_eio_sids:
                return
            closing_eio_sids[eio_sid] = None
        server.environ.pop(eio_sid, None)
        try:
            sock.send(eio_packet.Packet(eio_packet.CLOSE))
        except eio_exceptions.SocketIsClosedError:
            _finalize_closing_eio(eio_sid, sock)
            return
        if sock.closed:
            _finalize_closing_eio(eio_sid, sock)
            return
        timer = threading.Timer(
            POLLING_CLOSE_DRAIN_SECONDS,
            _finalize_closing_eio,
            args=(eio_sid, sock),
        )
        timer.daemon = True
        with closing_lock:
            if eio_sid not in closing_eio_sids:
                return
            closing_eio_sids[eio_sid] = timer
            timer.start()

    def _release_eio_pending():
        if getattr(eio_pending_local, "active", False):
            eio_pending_local.active = False
            target_app = app
            active_lock = (
                target_app.extensions.get("active_socket_lock")
                if target_app is not None
                else None
            )
            if active_lock is not None:
                with active_lock:
                    eio_pending[0] = max(0, eio_pending[0] - 1)
            else:
                eio_pending[0] = max(0, eio_pending[0] - 1)

    def _close_eio_session(eio_sid):
        with closing_lock:
            timer = closing_eio_sids.pop(eio_sid, None)
        if timer is not None:
            timer.cancel()
        sock = eio.sockets.pop(eio_sid, None)
        if sock is not None:
            sock.close(
                wait=False,
                abort=True,
                reason=eio.reason.SERVER_DISCONNECT,
            )
        server.environ.pop(eio_sid, None)

    def _bad_websocket_request(message="Invalid websocket upgrade"):
        bad = eio._bad_request(message)
        bad["headers"] = [
            *bad["headers"],
            ("Cache-Control", "no-store"),
            ("X-Content-Type-Options", "nosniff"),
        ]
        return bad

    def _send_bad_websocket_request(
        environ, start_response, message="Invalid websocket upgrade"
    ):
        bad = _bad_websocket_request(message)
        cors_headers = []
        if eio.cors_allowed_origins != []:
            origin = environ.get("HTTP_ORIGIN")
            allowed_origins = (
                eio._cors_allowed_origins(environ) if origin else None
            )
            if (
                not origin
                or allowed_origins is None
                or origin in allowed_origins
            ):
                cors_headers = eio._cors_headers(environ)
        start_response(bad["status"], bad["headers"] + cors_headers)
        return [bad["response"]]

    def _is_websocket_upgrade_attempt(environ):
        upgrade = (environ.get("HTTP_UPGRADE") or "").strip().lower()
        connections = [
            part.strip().lower()
            for part in (environ.get("HTTP_CONNECTION") or "").split(",")
        ]
        return upgrade == "websocket" and "upgrade" in connections

    def _has_websocket_upgrade_headers(environ):
        if not _is_websocket_upgrade_attempt(environ):
            return False
        version = (environ.get("HTTP_SEC_WEBSOCKET_VERSION") or "").strip()
        key = (environ.get("HTTP_SEC_WEBSOCKET_KEY") or "").strip()
        return version == "13" and bool(key)

    original_eio_handle_request = eio.handle_request

    def guarded_eio_handle_request(environ, start_response):
        upgrade_sock = None
        if environ.get("REQUEST_METHOD") == "GET":
            query = parse_qs(environ.get("QUERY_STRING", ""))
            sid = query["sid"][0] if "sid" in query else None
            transport = query.get("transport", ["polling"])[0]
            upgrade_header = (environ.get("HTTP_UPGRADE") or "").strip().lower()
            is_upgrade_attempt = _is_websocket_upgrade_attempt(environ)
            if transport == "websocket" and not _has_websocket_upgrade_headers(
                environ
            ):
                return _send_bad_websocket_request(environ, start_response)
            if sid is not None:
                if is_upgrade_attempt and not _has_websocket_upgrade_headers(
                    environ
                ):
                    return _send_bad_websocket_request(environ, start_response)
                if is_upgrade_attempt or upgrade_header == "websocket":
                    sock = eio.sockets.get(sid)
                    if sock is not None and (
                        getattr(sock, "upgraded", False)
                        or getattr(sock, "upgrading", False)
                    ):
                        return _send_bad_websocket_request(
                            environ, start_response
                        )
                    if is_upgrade_attempt:
                        upgrade_sock = sock
        response_started = False

        def tracking_start_response(*args, **kwargs):
            nonlocal response_started
            response_started = True
            return start_response(*args, **kwargs)

        try:
            return original_eio_handle_request(environ, tracking_start_response)
        except WebSocketProtocolError:
            if (
                upgrade_sock is not None
                and not getattr(upgrade_sock, "upgraded", False)
            ):
                upgrade_sock.upgrading = False
            if response_started:
                raise
            return _send_bad_websocket_request(environ, start_response)

    eio.handle_request = guarded_eio_handle_request

    original_eio_connect = eio._handle_connect
    original_eio_connect_handler = eio.handlers.get("connect")

    def wrapped_eio_connect_handler(sid, environ):
        eio_pending_local.eio_sid = sid
        _release_eio_pending()
        sock = eio.sockets.get(sid)
        if sock is not None:
            _wrap_socket_get(sid, sock)
        if original_eio_connect_handler is not None:
            return original_eio_connect_handler(sid, environ)
        return None

    eio.on("connect", wrapped_eio_connect_handler)

    original_eio_disconnect_handler = eio.handlers.get("disconnect")

    def wrapped_eio_disconnect_handler(sid, *args):
        with closing_lock:
            was_closing = sid in closing_eio_sids
            timer = closing_eio_sids.pop(sid, None)
        if timer is not None:
            timer.cancel()
        if was_closing:
            eio.sockets.pop(sid, None)
        if original_eio_disconnect_handler is not None:
            return original_eio_disconnect_handler(sid, *args)
        return None

    eio.on("disconnect", wrapped_eio_disconnect_handler)

    original_eio_shutdown = eio.shutdown

    def wrapped_eio_shutdown():
        with closing_lock:
            pending = list(closing_eio_sids.items())
            closing_eio_sids.clear()
        for eio_sid, timer in pending:
            if timer is not None:
                timer.cancel()
            sock = eio.sockets.pop(eio_sid, None)
            if sock is not None:
                sock.close(
                    wait=False,
                    abort=True,
                    reason=eio.reason.SERVER_DISCONNECT,
                )
            server.environ.pop(eio_sid, None)
        return original_eio_shutdown()

    eio.shutdown = wrapped_eio_shutdown

    def bounded_eio_connect(environ, start_response, transport, jsonp_index=None):
        if transport == "websocket" and not _has_websocket_upgrade_headers(environ):
            return _bad_websocket_request()
        target_app = app or environ.get("flask.app")
        max_connections = (
            target_app.config.get("MAX_SOCKET_CONNECTIONS", 96)
            if target_app is not None
            else 96
        )
        active_lock = (
            target_app.extensions.get("active_socket_lock")
            if target_app is not None
            else None
        )
        eio_pending_local.eio_sid = None
        if max_connections >= 0:
            lock_ctx = active_lock if active_lock is not None else nullcontext()
            with lock_ctx:
                live_eio = sum(
                    1 for sock in list(eio.sockets.values()) if not sock.closed
                )
                if live_eio + eio_pending[0] >= max_connections:
                    body = json.dumps(
                        {
                            "error": "Server busy, please retry",
                            "code": "SERVER_BUSY",
                        }
                    ).encode("utf-8")
                    return {
                        "status": "503 Service Unavailable",
                        "headers": [
                            ("Content-Type", "application/json"),
                            ("Cache-Control", "no-store"),
                        ],
                        "response": body,
                    }
                eio_pending[0] += 1
                eio_pending_local.active = True
        failed = False
        try:
            return original_eio_connect(
                environ, start_response, transport, jsonp_index
            )
        except WebSocketProtocolError:
            failed = True
            if transport == "websocket":
                return _bad_websocket_request()
            raise
        except BaseException:
            failed = True
            raise
        finally:
            eio_sid = getattr(eio_pending_local, "eio_sid", None)
            eio_pending_local.eio_sid = None
            _release_eio_pending()
            if eio_sid is not None and (transport == "websocket" or failed):
                if eio_sid in eio.sockets or eio_sid in server.environ:
                    _close_eio_session(eio_sid)

    eio._handle_connect = bounded_eio_connect

    original_sio_connect = server._handle_connect

    def guarded_sio_connect(eio_sid, namespace, data):
        if eio_sid not in server.environ or _is_closing_eio(eio_sid):
            return
        ns = namespace or "/"
        try:
            return original_sio_connect(eio_sid, namespace, data)
        finally:
            sid = server.manager.sid_from_eio_sid(eio_sid, ns)
            if not sid or not server.manager.is_connected(sid, ns):
                has_other_namespace = any(
                    other_ns != ns
                    and (
                        other_sid := server.manager.sid_from_eio_sid(
                            eio_sid, other_ns
                        )
                    )
                    is not None
                    and server.manager.is_connected(other_sid, other_ns)
                    for other_ns in list(server.manager.get_namespaces())
                )
                if not has_other_namespace:
                    sock = eio.sockets.get(eio_sid)
                    if sock is None:
                        server.environ.pop(eio_sid, None)
                    elif sock.upgraded:
                        sock.close(
                            wait=False,
                            abort=False,
                            reason=eio.reason.SERVER_DISCONNECT,
                        )
                        eio.sockets.pop(eio_sid, None)
                        server.environ.pop(eio_sid, None)
                    else:
                        _schedule_polling_close(eio_sid, sock)

    server.namespaces = []
    server._handle_connect = guarded_sio_connect

    def on(event, namespace=None, **options):
        decorate = original(event, namespace=namespace, **options)

        def register(handler):
            accepts_connect_auth = (
                _accepts_connect_auth(handler) if event == "connect" else True
            )

            @wraps(handler)
            def wrapped(*args, **kwargs):
                identities = current_app.extensions["game_socket_identities"]
                identity_key = (namespace, request.sid)
                if event == "disconnect":
                    try:
                        with game_lock():
                            identities.pop(identity_key, None)
                            _pop_socket_auth_token(namespace, request.sid)
                            return handler(*args, **kwargs)
                    finally:
                        _release_active_socket(namespace, request.sid)
                reserved = False
                connected = False
                if event == "connect":
                    active_lock = current_app.extensions["active_socket_lock"]
                    active_sids = current_app.extensions["active_socket_sids"]
                    max_connections = current_app.config.get(
                        "MAX_SOCKET_CONNECTIONS", 96
                    )
                    with active_lock:
                        if identity_key not in active_sids:
                            if (
                                max_connections >= 0
                                and len(active_sids) >= max_connections
                            ):
                                raise ConnectionRefusedError(
                                    "Server busy, please retry"
                                )
                            active_sids.add(identity_key)
                            reserved = True
                try:
                    if not schema_ready():
                        return (
                            False
                            if event == "connect"
                            else {"ok": False, "error": "Game service is not ready."}
                        )
                    db.session.rollback()
                    connect_auth = args[0] if (event == "connect" and args) else None
                    connect_auth_token = (
                        _extract_auth_token(connect_auth)
                        if event == "connect"
                        else None
                    )
                    stored_auth_token = (
                        None
                        if event == "connect"
                        else get_socket_auth_token(namespace, request.sid)
                    )
                    effective_auth = (
                        connect_auth
                        if event == "connect"
                        else (
                            {"auth_token": stored_auth_token}
                            if stored_auth_token
                            else None
                        )
                    )
                    has_legacy_token = bool(
                        request.headers.get("Authorization", "").startswith("Bearer ")
                        or (request.args.get("auth_token") or "").strip()
                        or stored_auth_token
                    )
                    known_guest = (
                        event != "connect"
                        and not has_legacy_token
                        and identities.get(identity_key, _MISSING) is None
                    )
                    if known_guest:
                        g.cards_remote_accounts = {
                            "session": {
                                "user": None,
                                "session": None,
                                "valid_origin": False,
                                "valid_csrf": False,
                            }
                        }
                        g.cards_account_event_primed = True
                        g.pop("current_user", None)
                    user = (
                        None
                        if known_guest
                        else _prime_identity(auth=effective_auth)
                    )
                    if event == "connect" and namespace == "/game":
                        from hearts_server.models import ActiveGame
                        from hearts_server.account_access import accounts

                        row = ActiveGame.query.filter_by(
                            game_id=request.args.get("game_id"),
                            is_multiplayer=False,
                        ).first()
                        if row and row.user_id:
                            g.cards_game_icon = (
                                accounts()
                                .public_profiles([row.user_id])
                                .get(row.user_id)
                            )
                    db.session.rollback()
                    with game_lock():
                        if user and is_deleted(user.id):
                            return (
                                False
                                if event == "connect"
                                else {
                                    "ok": False,
                                    "error": "Your account is no longer available.",
                                }
                            )
                        expected = identities.get(identity_key)
                        if (
                            event != "connect"
                            and expected
                            and (not user or user.id != expected)
                        ):
                            message = "Your account changed. Sign in again to rejoin this game."
                            if namespace in {"/game", "/lobby", "/multi"}:
                                emit("error", {"message": message}, namespace=namespace)
                            return {"ok": False, "error": message}
                        if namespace == "/multi" and event not in {
                            "connect",
                            "disconnect",
                        }:
                            from hearts_server import multiplayer_socket as mp

                            info = mp._sid_to_game.get(request.sid, {})
                            expected = mp._game_auth.get(info.get("game_id"), {}).get(
                                info.get("seat_index")
                            )
                            if expected and (not user or user.id != expected):
                                emit(
                                    "error",
                                    {
                                        "message": "Your account changed. Sign in again to rejoin this game."
                                    },
                                    namespace=namespace,
                                )
                                return {"ok": False}
                        if event == "connect":
                            result = (
                                handler(*args, **kwargs)
                                if accepts_connect_auth
                                else handler()
                            )
                        else:
                            result = handler(*args, **kwargs)
                        if event == "connect" and result is not False:
                            identities[identity_key] = user.id if user else None
                            _set_socket_auth_token(
                                namespace, request.sid, connect_auth_token
                            )
                            connected = True
                        return result
                finally:
                    if reserved and not connected:
                        _release_active_socket(namespace, request.sid)
                    elif event == "connect" and not connected:
                        _pop_socket_auth_token(namespace, request.sid)
                    g.pop("cards_account_event_primed", None)
                    g.pop("cards_remote_accounts", None)
                    g.pop("cards_game_icon", None)
                    g.pop("current_user", None)

            return decorate(wrapped)

        return register

    socketio.on = on
