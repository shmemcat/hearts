"""
WebSocket handlers for the /lobby namespace.

Handles real-time lobby seat management: connect, join, leave, start_game,
reconnect, and explicit departures with host migration.
"""

from hearts_server.runtime import runtime_state

import threading
from typing import Callable, Dict, Optional, Tuple

from flask import request
from flask_socketio import emit, join_room, leave_room
from socketio.exceptions import ConnectionRefusedError

from hearts_server.ai.factory import VALID_DIFFICULTIES
from hearts_server.extensions import db
from hearts_server.game_accounts import game_lock, get_socket_auth_token
from hearts_server.lobby import (
    Lobby,
    get_lobby,
    join_lobby,
    leave_lobby,
    close_lobby,
    start_game,
    cancel_disconnect_timer,
)
from hearts_server.multiplayer_socket import create_multiplayer_game
from hearts_server.jwt_utils import get_current_user, get_user_from_token


def _current_socket_user(credentials=None):
    user = get_current_user()
    if user is None:
        raw = (
            credentials.get("auth_token") if isinstance(credentials, dict) else None
        ) or request.args.get("auth_token")
        token = raw.strip() if isinstance(raw, str) else ""
        if not token:
            token = (
                get_socket_auth_token(
                    getattr(request, "namespace", "/lobby"),
                    getattr(request, "sid", None),
                )
                or ""
            )
        if token:
            user = get_user_from_token(token)
    return user

LOBBY_RECONNECT_SECONDS = 120

# SID -> (lobby_code, player_token or None)
_sid_to_lobby: Dict[str, Tuple[str, Optional[str]]] = runtime_state(
    "hearts_server.lobby_sids"
)
_empty_lobbies = runtime_state("hearts_server.empty_lobbies")
_lobby_departures = runtime_state("hearts_server.lobby_departures")


def _broadcast_lobby_update(lobby: Lobby) -> None:
    emit(
        "lobby_update", lobby.to_dict(), room=f"lobby:{lobby.code}", namespace="/lobby"
    )


def _emit_lobby_update_to(lobby: Lobby, sid: str) -> None:
    emit("lobby_update", lobby.to_dict(), to=sid, namespace="/lobby")


def _game_started_payload(
    lobby: Lobby,
    game_id: str,
    difficulty: str,
    *,
    seat_index: Optional[int] = None,
    player_token: Optional[str] = None,
) -> dict:
    assignments = (
        [{"seat_index": seat_index, "player_token": player_token}]
        if seat_index is not None and player_token
        else []
    )
    return {
        "game_id": game_id,
        "difficulty": difficulty,
        "seat_index": seat_index,
        "player_token": player_token,
        "seat_assignments": assignments,
        "seats": lobby.to_dict()["seats"],
    }


def _lobby_connections(lobby: Lobby):
    from hearts_server.multiplayer_socket import _sid_to_game

    connections = {
        (code, token) for code, token in _sid_to_lobby.values() if code == lobby.code
    }
    # A player viewing completed results can still choose Play Again. Count
    # every tab, including results tabs that use the gameplay namespace.
    connections.update(
        (lobby.code, info["player_token"])
        for info in _sid_to_game.values()
        if info.get("lobby_code") == lobby.code
        and not info.get("spectator")
        and info.get("player_token") in lobby.player_tokens
    )
    return connections


class CancelableTimer:
    """Thread-safe cancelable wrapper around threading.Timer."""

    def __init__(
        self,
        delay: float,
        callback: Callable[["CancelableTimer"], None],
        *,
        daemon: bool = True,
    ) -> None:
        self.delay = delay
        self.callback = callback
        self.cancelled = False
        self._timer = threading.Timer(delay, self._run)
        self._timer.daemon = daemon

    def start(self) -> "CancelableTimer":
        self._timer.start()
        return self

    def cancel(self) -> None:
        self.cancelled = True
        self._timer.cancel()

    def _run(self) -> None:
        if self.cancelled:
            return
        self.callback(self)


def _create_timer(
    delay: float, callback: Callable[[CancelableTimer], None]
) -> CancelableTimer:
    return CancelableTimer(delay, callback)


def cancel_lobby_departure(code: str, player_token: Optional[str]) -> None:
    timer = _lobby_departures.pop((code, player_token), None)
    if timer is not None:
        timer.cancel()


def cancel_lobby_timers(code: str) -> None:
    _empty_lobbies.pop(code, None)
    for membership in [key for key in _lobby_departures if key[0] == code]:
        timer = _lobby_departures.pop(membership, None)
        if timer is not None:
            timer.cancel()


def cancel_all_lobby_timers() -> None:
    _empty_lobbies.clear()
    for membership in list(_lobby_departures):
        timer = _lobby_departures.pop(membership, None)
        if timer is not None:
            timer.cancel()


def schedule_lobby_disconnect(
    lobby: Lobby, player_token: Optional[str], socketio, app
) -> None:
    """Release an absent member, or the whole empty lobby, after two minutes."""
    membership = (lobby.code, player_token)
    if lobby.status != "waiting" or (
        player_token and player_token not in lobby.player_tokens
    ):
        return
    connections = _lobby_connections(lobby)
    if membership in connections:
        return
    cancel_lobby_departure(lobby.code, player_token)

    def close_empty(timer: CancelableTimer) -> None:
        with app.app_context():
            try:
                with game_lock():
                    if (
                        timer.cancelled
                        or _lobby_departures.get(membership) is not timer
                    ):
                        return
                    _lobby_departures.pop(membership, None)
                    last_departure = _empty_lobbies.get(lobby.code) is timer
                    if last_departure:
                        _empty_lobbies.pop(lobby.code, None)
                    current = get_lobby(lobby.code)
                    if not current or current.status != "waiting":
                        return
                    current_connections = _lobby_connections(current)
                    if membership in current_connections:
                        return
                    empty = last_departure and not current_connections
                    if empty or (
                        player_token in current.player_tokens
                        and len(current.player_tokens) == 1
                    ):
                        close_lobby(lobby.code, current.host_token)
                        cancel_lobby_timers(lobby.code)
                        socketio.emit(
                            "lobby_closed",
                            {},
                            room=f"lobby:{lobby.code}",
                            namespace="/lobby",
                        )
                    elif player_token:
                        if leave_lobby(lobby.code, player_token) is not None:
                            if current.status == "finished":
                                cancel_lobby_timers(lobby.code)
                                socketio.emit(
                                    "lobby_closed",
                                    {},
                                    room=f"lobby:{lobby.code}",
                                    namespace="/lobby",
                                )
                            else:
                                socketio.emit(
                                    "lobby_update",
                                    current.to_dict(),
                                    room=f"lobby:{lobby.code}",
                                    namespace="/lobby",
                                )
                                if current.previous_game_id:
                                    host_seat = current.player_tokens.get(
                                        current.host_token
                                    )
                                    socketio.emit(
                                        "host_changed",
                                        {"host_seat": host_seat},
                                        room=f"game:{current.previous_game_id}",
                                        namespace="/multi",
                                    )
            except Exception:
                app.logger.exception(
                    "Lobby disconnect timer failed for %s", lobby.code
                )
            finally:
                db.session.remove()

    timer = _create_timer(LOBBY_RECONNECT_SECONDS, close_empty)
    _lobby_departures[membership] = timer
    if not connections:
        _empty_lobbies[lobby.code] = timer
    timer.start()


def register_lobby_socket(socketio, app):

    @socketio.on("connect", namespace="/lobby")
    def on_connect(auth=None):
        # Namespace auth is refreshed on every reconnect. Transport query
        # parameters can belong to an earlier namespace/session.
        credentials = auth if isinstance(auth, dict) else request.args
        raw_code = credentials.get("lobby_code")
        raw_token = credentials.get("player_token")
        code = raw_code.strip().upper() if isinstance(raw_code, str) else ""
        player_token = raw_token.strip() if isinstance(raw_token, str) else None

        if not code:
            return False

        lobby = get_lobby(code)
        if lobby is None:
            raise ConnectionRefusedError(
                "Lobby not found", {"code": "LOBBY_NOT_FOUND"}
            )

        if lobby.status == "finished":
            join_room(f"lobby:{code}")
            _sid_to_lobby[request.sid] = (code, None)
            _empty_lobbies.pop(code, None)
            emit("lobby_closed", {}, namespace="/lobby")
            return

        # Reconnect: if player_token matches a seat, restore their SID
        if player_token and player_token in lobby.player_tokens:
            seat_idx = lobby.player_tokens[player_token]
            seat = lobby.seats[seat_idx]
            if seat and not seat.is_ai:
                user = _current_socket_user(credentials)
                if seat.user_id:
                    if not user or user.id != seat.user_id:
                        return False
                elif user:
                    return False
                join_room(f"lobby:{code}")
                _sid_to_lobby[request.sid] = (code, player_token)
                _empty_lobbies.pop(code, None)
                cancel_lobby_departure(code, player_token)
                seat.sid = request.sid
                cancel_disconnect_timer(lobby, player_token)
                lobby.touch()
                emit(
                    "lobby_session",
                    {"seat_index": seat_idx, "player_token": player_token},
                    namespace="/lobby",
                )
                _broadcast_lobby_update(lobby)
                if lobby.status == "playing" and lobby.game_id:
                    # A sleeping phone may have missed the original start event.
                    emit(
                        "game_started",
                        _game_started_payload(
                            lobby,
                            lobby.game_id,
                            lobby.difficulty,
                            seat_index=seat_idx,
                            player_token=player_token,
                        ),
                        namespace="/lobby",
                    )
                return

        join_room(f"lobby:{code}")
        _sid_to_lobby[request.sid] = (code, None)
        _empty_lobbies.pop(code, None)
        cancel_lobby_departure(code, None)
        emit(
            "lobby_session",
            {"seat_index": None, "player_token": None},
            namespace="/lobby",
        )
        _emit_lobby_update_to(lobby, request.sid)
        if lobby.status == "playing" and lobby.game_id:
            emit(
                "game_started",
                _game_started_payload(lobby, lobby.game_id, lobby.difficulty),
                namespace="/lobby",
            )

    @socketio.on("disconnect", namespace="/lobby")
    def on_disconnect():
        sid = request.sid
        info = _sid_to_lobby.pop(sid, None)
        if info is None:
            return
        code, player_token = info

        lobby = get_lobby(code)
        if lobby is None or lobby.status != "waiting":
            return
        schedule_lobby_disconnect(lobby, player_token, socketio, app)

    @socketio.on("join", namespace="/lobby")
    def on_join(data):
        info = _sid_to_lobby.get(request.sid)
        if info is None:
            emit("error", {"message": "Not connected to a lobby"}, namespace="/lobby")
            return
        code, existing_token = info
        lobby = get_lobby(code)
        if lobby is None:
            emit("error", {"message": "Lobby not found"}, namespace="/lobby")
            return
        if existing_token and existing_token in lobby.player_tokens:
            emit(
                "error",
                {"message": "Already seated in this lobby"},
                namespace="/lobby",
            )
            return
        if not isinstance(data, dict):
            emit("error", {"message": "Name is required"}, namespace="/lobby")
            return
        raw_name = data.get("name")
        if not isinstance(raw_name, str):
            emit("error", {"message": "Name is required"}, namespace="/lobby")
            return
        name = raw_name.strip()
        if not name:
            emit("error", {"message": "Name is required"}, namespace="/lobby")
            return
        raw_icon = data.get("icon")
        if raw_icon is not None and not isinstance(raw_icon, str):
            emit("error", {"message": "Invalid icon"}, namespace="/lobby")
            return
        icon = (raw_icon.strip() if isinstance(raw_icon, str) else "") or "user"
        raw_seat = data.get("seat_preference")
        if raw_seat is None:
            seat_preference = None
        elif isinstance(raw_seat, bool) or not isinstance(raw_seat, int):
            emit("error", {"message": "Invalid seat number"}, namespace="/lobby")
            return
        else:
            seat_preference = raw_seat

        try:
            from hearts_server.game_limits import ensure_capacity, open_games, principal
            user = _current_socket_user()
            key = principal(user.id if user else None)
            ensure_capacity(open_games(key))
            seat_idx, token = join_lobby(
                code, name, icon=icon, seat_preference=seat_preference
            )
        except ValueError as e:
            emit("error", {"message": str(e)}, namespace="/lobby")
            return

        lobby = get_lobby(code)
        if lobby is None:
            return
        seat = lobby.seats[seat_idx]
        if seat:
            seat.sid = request.sid
            seat.user_id = user.id if user else None
            seat.guest_key = key if not user else None

        _sid_to_lobby[request.sid] = (code, token)

        emit(
            "join_ack",
            {"seat_index": seat_idx, "player_token": token},
            namespace="/lobby",
        )
        _broadcast_lobby_update(lobby)

    @socketio.on("leave", namespace="/lobby")
    def on_leave():
        info = _sid_to_lobby.get(request.sid)
        if info is None:
            return
        code, player_token = info
        if player_token is None:
            return

        lobby = get_lobby(code)
        if lobby is not None and lobby.status != "waiting":
            if lobby.status == "playing":
                emit(
                    "error",
                    {"message": "Game has already started"},
                    namespace="/lobby",
                )
                return {"ok": False, "error": "Game has already started"}
            return

        freed = leave_lobby(code, player_token)
        if freed is None:
            return
        cancel_lobby_departure(code, player_token)

        lobby = get_lobby(code)
        if lobby is None or lobby.status == "finished":
            cancel_lobby_timers(code)
            socketio.emit("lobby_closed", {}, room=f"lobby:{code}", namespace="/lobby")
        else:
            _broadcast_lobby_update(lobby)
            if lobby.previous_game_id:
                host_seat = lobby.player_tokens.get(lobby.host_token)
                socketio.emit(
                    "host_changed",
                    {"host_seat": host_seat},
                    room=f"game:{lobby.previous_game_id}",
                    namespace="/multi",
                )

        _sid_to_lobby[request.sid] = (code, None)

    @socketio.on("close_lobby", namespace="/lobby")
    def on_close_lobby():
        info = _sid_to_lobby.get(request.sid)
        if info is None:
            return
        code, player_token = info
        if player_token is None:
            emit("error", {"message": "You are not in this lobby"}, namespace="/lobby")
            return

        if not close_lobby(code, player_token):
            emit(
                "error",
                {"message": "Only the host can close the lobby"},
                namespace="/lobby",
            )
            return

        cancel_lobby_timers(code)
        socketio.emit("lobby_closed", {}, room=f"lobby:{code}", namespace="/lobby")

    @socketio.on("start_game", namespace="/lobby")
    def on_start_game(data):
        info = _sid_to_lobby.get(request.sid)
        if info is None:
            emit("error", {"message": "Not connected to a lobby"}, namespace="/lobby")
            return
        code, player_token = info
        if player_token is None:
            emit("error", {"message": "You are not in this lobby"}, namespace="/lobby")
            return

        lobby = get_lobby(code)
        if lobby is None:
            emit("error", {"message": "Lobby not found"}, namespace="/lobby")
            return
        if player_token != lobby.host_token:
            emit(
                "error",
                {"message": "Only the host can start the game"},
                namespace="/lobby",
            )
            return
        if lobby.status != "waiting":
            emit(
                "error",
                {
                    "message": (
                        "Game has already started"
                        if lobby.status == "playing"
                        else "Lobby is no longer waiting"
                    )
                },
                namespace="/lobby",
            )
            return
        if player_token not in lobby.player_tokens:
            emit(
                "error",
                {"message": "Not seated in this lobby"},
                namespace="/lobby",
            )
            return

        raw_difficulty = (
            data.get("difficulty") if isinstance(data, dict) else "easy"
        )
        difficulty = (
            raw_difficulty.lower().strip()
            if isinstance(raw_difficulty, str) and raw_difficulty.strip()
            else "easy"
            if raw_difficulty is None or raw_difficulty == ""
            else ""
        )
        if difficulty not in VALID_DIFFICULTIES:
            emit("error", {"message": "Invalid difficulty"}, namespace="/lobby")
            return

        try:
            from hearts_server.game_limits import check_creation, ensure_capacity, open_games
            for seat in lobby.seats:
                if seat and not seat.is_ai:
                    key = f"account:{seat.user_id}" if seat.user_id else seat.guest_key
                    if key:
                        ensure_capacity(open_games(key), player=seat.name)
            if lobby.previous_game_id:
                host = lobby.seats[lobby.player_tokens[player_token]]
                if host is None:
                    raise ValueError("Not seated in this lobby")
                check_creation(f"account:{host.user_id}" if host.user_id else host.guest_key or player_token)
            game_id = start_game(code, difficulty)
        except ValueError as e:
            emit("error", {"message": str(e)}, namespace="/lobby")
            return

        # Build seats data for the multiplayer runner
        seats_data = []
        for i, seat in enumerate(lobby.seats):
            if seat is None:
                seats_data.append(
                    {"name": f"Bot {i}", "is_ai": True, "player_token": None}
                )
            else:
                seats_data.append(
                    {
                        "name": seat.name,
                        "is_ai": seat.is_ai,
                        "player_token": seat.player_token,
                        "icon": seat.icon,
                        "user_id": seat.user_id,
                        "guest_key": seat.guest_key,
                    }
                )

        cancel_lobby_timers(code)
        create_multiplayer_game(game_id, code, difficulty, seats_data, socketio)

        for sid, (sid_code, sid_token) in list(_sid_to_lobby.items()):
            if sid_code != code:
                continue
            if sid_token and sid_token in lobby.player_tokens:
                seat_idx = lobby.player_tokens[sid_token]
                payload = _game_started_payload(
                    lobby,
                    game_id,
                    difficulty,
                    seat_index=seat_idx,
                    player_token=sid_token,
                )
            else:
                payload = _game_started_payload(lobby, game_id, difficulty)
            socketio.emit("game_started", payload, to=sid, namespace="/lobby")

        if lobby.previous_game_id:
            from hearts_server.multiplayer_socket import _sid_to_game

            prev_game_id = lobby.previous_game_id
            for sid, sid_info in list(_sid_to_game.items()):
                if sid_info.get("game_id") != prev_game_id:
                    continue
                sid_token = (
                    None if sid_info.get("spectator") else sid_info.get("player_token")
                )
                if sid_token and sid_token in lobby.player_tokens:
                    seat_idx = lobby.player_tokens[sid_token]
                    payload = _game_started_payload(
                        lobby,
                        game_id,
                        difficulty,
                        seat_index=seat_idx,
                        player_token=sid_token,
                    )
                else:
                    payload = _game_started_payload(lobby, game_id, difficulty)
                socketio.emit(
                    "play_again_started", payload, to=sid, namespace="/multi"
                )
            lobby.previous_game_id = None
