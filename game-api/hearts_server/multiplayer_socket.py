"""
WebSocket handlers for the /multi namespace (multiplayer gameplay).

Each player connects with game_id + player_token. Spectators connect with
game_id only (no token). State is emitted per-player (each sees only their
own hand). Play/trick events are broadcast to the entire room.
"""

from hearts_server.runtime import runtime_state

import logging
import json
from typing import Any, Dict, Optional, Set, Tuple

from flask import current_app, g, request
from flask_socketio import emit, join_room

logger = logging.getLogger(__name__)

from hearts_server.extensions import db
from hearts_server.game.card import Card
from hearts_server.lobby import get_lobby, close_lobby, cancel_disconnect_timer, migrate_host
from hearts_server.models import ActiveGame, DifficultyStats, GameResult, UserStats
from hearts_server.multiplayer_runner import MultiplayerRunner, SeatConfig
from hearts_server.multiplayer_game_ops import (
    GameOps,
    make_game_callbacks,
    advance_if_bot_turn,
)
from hearts_server.jwt_utils import get_current_user, get_user_from_token
from hearts_server.account_contracts import AccountsUnavailable
from hearts_server.game_accounts import game_lock, is_deleted
from hearts_server.stats_routes import (
    _calendar_achievements,
    _compute_newly_unlocked,
    _is_in_all_time_top_10,
    _recorded_games,
    _valid_utc_offset,
)
from hearts_server.storage_cleanup import RETENTION_SECONDS, close_data, data_for, retire_game

_FINISHED_GAME_RETENTION_SECONDS = RETENTION_SECONDS


def _get_user_from_query_token():
    """Compatibility for existing multiplayer clients; apply normal JWT revocation."""
    token = (request.args.get("auth_token") or "").strip()
    return get_user_from_token(token) if token else None


def _resolve_socket_user():
    """Read already-primed account identity without issuing RPCs under game_lock()."""
    if g.get("cards_account_event_primed"):
        return g.get("current_user")
    user = get_current_user()
    if user is None:
        user = _get_user_from_query_token()
    return user


# game_id -> MultiplayerRunner
_runners: Dict[str, MultiplayerRunner] = runtime_state("hearts_server.multi_runners")

# SID -> {game_id, seat_index} or {game_id, spectator: True}
_sid_to_game: Dict[str, Dict[str, Any]] = runtime_state(
    "hearts_server.multi_sid_to_game"
)

# player_token -> SID (for targeted emits)
_token_to_sid: Dict[str, str] = runtime_state("hearts_server.multi_token_to_sid")

# game_id -> set of spectator SIDs
_spectator_sids: Dict[str, Set[str]] = runtime_state(
    "hearts_server.multi_spectator_sids"
)

# player_token -> cancelable timer for disconnect timers
_disconnect_timers: Dict[str, Any] = runtime_state(
    "hearts_server.multi_disconnect_timers"
)

# game_id -> {seat_index -> jwt_user_id} â€” tracked at connect time
_game_auth: Dict[str, Dict[int, int]] = runtime_state("hearts_server.multi_game_auth")

# Legacy handles are retained only to cancel jobs created by older code.
# Started games never schedule warning or kick timers.
_idle_timers: Dict[str, Dict[int, Any]] = runtime_state(
    "hearts_server.multi_idle_timers"
)

# game_id -> {seat_index -> cancelable timer} for idle warning timers
_idle_warning_timers: Dict[str, Dict[int, Any]] = runtime_state(
    "hearts_server.multi_idle_warning_timers"
)
_idle_warned = runtime_state("hearts_server.multi_idle_warned", set)


def _get_runner(game_id: str) -> Optional[MultiplayerRunner]:
    runner = _runners.get(game_id)
    if runner is not None:
        return runner
    row = ActiveGame.query.filter_by(game_id=game_id, is_multiplayer=True).first()
    if row is None:
        return None
    if data_for(row).get("_closed"):
        return None
    runner = MultiplayerRunner.from_json(row.state_json)
    _runners[game_id] = runner
    _game_auth[game_id] = {
        index: seat.user_id for index, seat in enumerate(runner.seats) if seat.user_id
    }
    return runner


def is_game_stale(row: ActiveGame) -> bool:
    """Only finished snapshots are eligible for age-based cleanup."""
    from datetime import timedelta
    from hearts_server.time_utils import utcnow

    if not json.loads(row.state_json).get("state", {}).get("game_over"):
        return False
    threshold = utcnow() - timedelta(seconds=_FINISHED_GAME_RETENTION_SECONDS)
    last_activity = row.updated_at or row.created_at
    return last_activity is not None and last_activity < threshold


def cleanup_game_if_stale(game_id: str) -> bool:
    from hearts_server.storage_cleanup import cleanup_closed_games
    cleanup_closed_games(multiplayer_only=True)
    row = ActiveGame.query.filter_by(game_id=game_id, is_multiplayer=True).first()
    return bool(row and data_for(row).get("_closed"))


def cleanup_stale_multiplayer_games() -> int:
    from hearts_server.storage_cleanup import cleanup_closed_games
    return cleanup_closed_games(multiplayer_only=True)["games_compacted"]


def _save_to_db(
    game_id: str, runner: MultiplayerRunner, lobby_code: Optional[str] = None
) -> None:
    from hearts_server.time_utils import utcnow

    row = ActiveGame.query.filter_by(game_id=game_id).first()
    if row is None:
        row = ActiveGame(
            game_id=game_id,
            difficulty=runner.difficulty,
            state_json=runner.to_json(),
            is_multiplayer=True,
            lobby_code=lobby_code,
        )
        db.session.add(row)
    else:
        if data_for(row).get("_closed"):
            return
        row.state_json = runner.to_json()
        row.updated_at = utcnow()
    db.session.commit()


class SeatAuthError(PermissionError):
    """Raised when an authenticated seat action does not match the caller."""

    def __init__(self, message: str, status_code: int) -> None:
        super().__init__(message)
        self.status_code = status_code


def _delete_game(game_id: str, *, runner=None, reason="completed", recorded_users=()) -> None:
    retire_game(
        game_id,
        reason=reason,
        runner=runner,
        recorded_users=recorded_users,
        is_multiplayer=True,
    )


def _room(game_id: str) -> str:
    return f"game:{game_id}"


def _find_seat_by_token(runner: MultiplayerRunner, token: str) -> Optional[int]:
    for i, seat in enumerate(runner.seats):
        if seat.player_token == token and runner.is_active_human(i):
            return i
    return None


def _cancel_idle_timer(game_id: str, seat_idx: int) -> None:
    """Cancel both warning and kick timers for a single seat."""
    _idle_warned.discard((game_id, seat_idx))
    warn_timers = _idle_warning_timers.get(game_id)
    if warn_timers:
        t = warn_timers.pop(seat_idx, None)
        if t is not None:
            t.cancel()
    kick_timers = _idle_timers.get(game_id)
    if kick_timers:
        t = kick_timers.pop(seat_idx, None)
        if t is not None:
            t.cancel()


def _cancel_all_idle_timers(game_id: str) -> None:
    """Cancel all idle timers for a game."""
    _idle_warned.difference_update({key for key in _idle_warned if key[0] == game_id})
    for store in (_idle_warning_timers, _idle_timers):
        timers = store.pop(game_id, None)
        if timers:
            for t in timers.values():
                t.cancel()


def _host_seat_index(game_id: str, runner: MultiplayerRunner) -> Optional[int]:
    """Resolve the current or successor host seat among active human players."""
    row = ActiveGame.query.filter_by(game_id=game_id, is_multiplayer=True).first()
    lobby = get_lobby(row.lobby_code) if row and row.lobby_code else None
    if lobby is not None:
        host_idx = lobby.player_tokens.get(lobby.host_token)
        if host_idx is not None and 0 <= host_idx < 4 and runner.is_active_human(host_idx):
            return host_idx
        for token, idx in lobby.player_tokens.items():
            if 0 <= idx < 4 and runner.is_active_human(idx):
                return idx
    for i in range(4):
        if runner.is_active_human(i):
            return i
    return None


def _viewer_user_id_for_sid(
    game_id: str, runner: Optional[MultiplayerRunner], info: Dict[str, Any]
) -> Optional[int]:
    if info.get("spectator"):
        return info.get("user_id")
    seat_idx = info.get("seat_index")
    if seat_idx is None:
        return None
    if runner is not None and 0 <= seat_idx < len(runner.seats):
        uid = runner.seats[seat_idx].user_id
        if uid is not None:
            return uid
    return _game_auth.get(game_id, {}).get(seat_idx)


def _build_spectators_payload(
    game_id: str,
    runner: Optional[MultiplayerRunner],
    viewer_user_id: Optional[int] = None,
) -> Dict[str, Any]:
    """Build sanitized spectator list for a viewer without leaking user_ids."""
    active_seat_uids: Set[int] = set()
    if runner is not None:
        auth_map = _game_auth.get(game_id, {})
        for i, seat in enumerate(runner.seats):
            if runner.is_active_human(i):
                uid = seat.user_id or auth_map.get(i)
                if uid is not None:
                    active_seat_uids.add(uid)

    signed_in_by_uid: Dict[int, Dict[str, Any]] = {}
    guest_count = 0
    for sid in list(_spectator_sids.get(game_id, set())):
        info = _sid_to_game.get(sid)
        if not info or info.get("game_id") != game_id or not info.get("spectator"):
            continue
        uid = info.get("user_id")
        if uid is not None:
            if uid in active_seat_uids:
                continue
            if uid not in signed_in_by_uid:
                signed_in_by_uid[uid] = {
                    "name": info.get("username") or "Player",
                    "icon": info.get("profile_icon") or "user",
                    "you": viewer_user_id is not None and uid == viewer_user_id,
                }
        else:
            guest_count += 1

    users = sorted(
        signed_in_by_uid.values(),
        key=lambda u: (not u["you"], u["name"].lower(), u["name"]),
    )
    return {"users": users, "guestCount": guest_count}


def _emit_spectators_to_all(
    game_id: str, runner: Optional[MultiplayerRunner], socketio
) -> None:
    """Broadcast personalized spectator summaries to every connected socket in game_id."""
    for sid, info in list(_sid_to_game.items()):
        if info.get("game_id") != game_id:
            continue
        viewer_uid = _viewer_user_id_for_sid(game_id, runner, info)
        socketio.emit(
            "spectators_updated",
            {"spectators": _build_spectators_payload(game_id, runner, viewer_uid)},
            room=sid,
            namespace="/multi",
        )


def _attach_host_metadata(
    state: Dict[str, Any], host_seat: Optional[int], seat_index: Optional[int]
) -> Dict[str, Any]:
    for i, player in enumerate(state.get("players", [])):
        player["host"] = host_seat is not None and i == host_seat
    state["host_seat"] = host_seat
    state["is_host"] = (
        seat_index is not None and host_seat is not None and seat_index == host_seat
    )
    return state


def _emit_state_to_all(game_id: str, runner: MultiplayerRunner, socketio) -> None:
    """Send personalized state to each connected player and public state to spectators."""
    host_seat = _host_seat_index(game_id, runner)
    for token, sid in list(_token_to_sid.items()):
        info = _sid_to_game.get(sid)
        if info is None or info.get("game_id") != game_id:
            continue
        seat = info.get("seat_index")
        if seat is not None:
            viewer_uid = _viewer_user_id_for_sid(game_id, runner, info)
            payload = _attach_host_metadata(
                runner.get_state_for_player(seat), host_seat, seat
            )
            payload["spectators"] = _build_spectators_payload(
                game_id, runner, viewer_uid
            )
            socketio.emit(
                "state",
                payload,
                to=sid,
                namespace="/multi",
            )

    spectators = _spectator_sids.get(game_id, set())
    if spectators:
        base_spec_state = _attach_host_metadata(
            runner.get_state_for_spectator(), host_seat, None
        )
        for sid in list(spectators):
            info = _sid_to_game.get(sid) or {}
            viewer_uid = info.get("user_id")
            spec_payload = {
                **base_spec_state,
                "spectators": _build_spectators_payload(game_id, runner, viewer_uid),
            }
            socketio.emit("state", spec_payload, to=sid, namespace="/multi")


def _on_game_complete(game_id: str, runner: MultiplayerRunner, socketio) -> None:
    """Record stats for authenticated players and clean up."""
    _cancel_all_idle_timers(game_id)
    existing = ActiveGame.query.filter_by(game_id=game_id).first()
    lobby_code = existing.lobby_code if existing else None
    previous = data_for(existing)
    if previous.get("_closed") and (previous["_closed"] != "completed" or previous.get("_completion_handled")):
        return
    if runner.terminated:
        active = ActiveGame.query.filter_by(game_id=game_id).first()
        if active is None:
            return
        if active.lobby_code:
            lobby = get_lobby(active.lobby_code)
            if lobby:
                from hearts_server.lobby_socket import cancel_lobby_timers

                lobby.status = "waiting"
                close_lobby(lobby.code, lobby.host_token)
                cancel_lobby_timers(lobby.code)
                socketio.emit("lobby_closed", {}, room=f"lobby:{lobby.code}", namespace="/lobby")
        socketio.emit("game_terminated", {}, room=_room(game_id), namespace="/multi")
        _delete_game(game_id, runner=runner, reason="cancelled")
        _game_auth.pop(game_id, None)
        return
    auth_map = _game_auth.get(game_id, {})
    logger.info(
        "_on_game_complete: game=%s auth_map=%s scores=%s",
        game_id,
        auth_map,
        runner.state.scores,
    )

    committed_user_ids: list = []
    try:
        scores = runner.state.scores
        min_score = min(scores)
        winners = [i for i, s in enumerate(scores) if s == min_score]
        moon_shots_map = runner.moon_shots
        hearts_broken_map = runner.hearts_broken_count
        round_count = runner.state.round

        active = ActiveGame.query.filter_by(game_id=game_id).first()
        if active and active.lobby_code:
            lobby_code = active.lobby_code

        unlocked_per_seat: Dict[int, list] = {}

        for seat_idx, user_id in auth_map.items():
            if user_id in previous.get("_recorded_users", []):
                continue
            if is_deleted(user_id):
                continue
            seat = runner.seats[seat_idx]
            if seat.conceded:
                continue
            player_score = int(scores[seat_idx])
            won = seat_idx in winners and len(winners) == 1
            seat_moon_shots = moon_shots_map.get(seat_idx, 0)
            seat_hearts_broken = hearts_broken_map.get(seat_idx, 0)

            opponent_scores = [int(scores[i]) for i in range(4) if i != seat_idx]

            # Per-category stats (multiplayer)
            ds = DifficultyStats.query.filter_by(
                user_id=user_id, category="multiplayer"
            ).first()
            if not ds:
                ds = DifficultyStats(user_id=user_id, category="multiplayer")
                db.session.add(ds)
                db.session.flush()
            ds.games_played += 1
            if won:
                ds.games_won += 1
                ds.current_win_streak += 1
                if ds.current_win_streak > ds.max_win_streak:
                    ds.max_win_streak = ds.current_win_streak
            else:
                ds.current_win_streak = 0
            ds.total_points += player_score
            ds.moon_shots += seat_moon_shots
            if ds.best_score is None or player_score < ds.best_score:
                ds.best_score = player_score
            if ds.worst_score is None or player_score > ds.worst_score:
                ds.worst_score = player_score

            # Global user stats
            us = UserStats.query.filter_by(user_id=user_id).first()
            if not us:
                us = UserStats(user_id=user_id)
                db.session.add(us)
                db.session.flush()

            old_snapshot = {
                "games_played": us.games_played,
                "games_won": us.games_won,
                "moon_shots": us.moon_shots,
                "best_score": us.best_score,
                "hard_wins": us.hard_wins,
                "harder_wins": us.harder_wins,
                "hardest_wins": us.hardest_wins,
                "max_win_streak": us.max_win_streak,
                "night_owl": us.night_owl,
                "lucky_seven": us.lucky_seven,
                "double_moon": us.double_moon,
                "early_bird": us.early_bird,
                "lonely_heart": us.lonely_heart,
                "photo_finish": us.photo_finish,
                "demolition": us.demolition,
                "speed_demon": us.speed_demon,
                "marathon": us.marathon,
                "eclipse": us.eclipse,
                "heartbreaker": us.heartbreaker,
                "monthly_star": us.monthly_star,
                "hall_of_fame": us.hall_of_fame,
                "new_year": us.new_year,
                "lucky_clover": us.lucky_clover,
                "easter_egg": us.easter_egg,
                "fireworks": us.fireworks,
                "spooky": us.spooky,
                "thankful": us.thankful,
                "christmas_spirit": us.christmas_spirit,
                "biggest_loser": us.biggest_loser,
            }

            us.games_played += 1
            if won:
                us.games_won += 1
                us.current_win_streak += 1
                if us.current_win_streak > us.max_win_streak:
                    us.max_win_streak = us.current_win_streak
            else:
                us.current_win_streak = 0
            us.total_points += player_score
            us.moon_shots += seat_moon_shots
            if us.best_score is None or player_score < us.best_score:
                us.best_score = player_score
            if us.worst_score is None or player_score > us.worst_score:
                us.worst_score = player_score
            if player_score == 125 and not us.biggest_loser:
                us.biggest_loser = True

            # Boolean achievements
            if runner.state.game_over and active:
                for achievement in _calendar_achievements(
                    active.created_at, seat.utc_offset_minutes
                ):
                    setattr(us, achievement, True)
            if won and player_score == 7 and not us.lucky_seven:
                us.lucky_seven = True
            if seat_moon_shots >= 2 and not us.double_moon:
                us.double_moon = True
            if seat_moon_shots >= 3 and not us.eclipse:
                us.eclipse = True
            if seat_hearts_broken >= 5 and not us.heartbreaker:
                us.heartbreaker = True
            if won and opponent_scores and not us.photo_finish:
                if min(opponent_scores) - player_score == 1:
                    us.photo_finish = True
            if won and opponent_scores and not us.demolition:
                if all(s >= 100 for s in opponent_scores):
                    us.demolition = True
            if won and round_count > 0 and round_count <= 4 and not us.speed_demon:
                us.speed_demon = True
            if round_count >= 10 and not us.marathon:
                us.marathon = True

            if won and not us.hall_of_fame:
                if _is_in_all_time_top_10(user_id, "multiplayer", "multiplayer"):
                    us.hall_of_fame = True

            newly_unlocked = _compute_newly_unlocked(
                old_snapshot, us, won, player_score
            )
            if newly_unlocked:
                unlocked_per_seat[seat_idx] = newly_unlocked

            # Game result log (for leaderboard)
            db.session.add(
                GameResult(
                    user_id=user_id,
                    difficulty="multiplayer",
                    won=won,
                )
            )

            committed_user_ids.append(user_id)

        if active:
            active.state_json = json.dumps(close_data(
                {**runner.to_dict(), "_completion_handled": True}, "completed",
                recorded_users=[*previous.get("_recorded_users", []), *committed_user_ids]
            ))
        db.session.commit()

        # Only mark as recorded AFTER the commit succeeds so the HTTP
        # fallback in stats_routes.record_game can still work if the
        # commit failed.
        for uid in committed_user_ids:
            _recorded_games.add(f"{uid}:{game_id}")

        logger.info(
            "_on_game_complete: committed stats for game=%s users=%s",
            game_id,
            list(auth_map.values()),
        )

        # Emit achievement unlocks to each player
        for seat_idx, unlocked in unlocked_per_seat.items():
            sid = None
            seat = runner.seats[seat_idx]
            if seat.player_token:
                sid = _token_to_sid.get(seat.player_token)
            if sid:
                socketio.emit(
                    "achievements_unlocked",
                    {"newly_unlocked": unlocked},
                    to=sid,
                    namespace="/multi",
                )

    except Exception:
        logger.exception(
            "_on_game_complete: failed to record stats for game=%s â€” "
            "HTTP fallback will handle recording",
            game_id,
        )
        db.session.rollback()
        committed_user_ids = []

    if lobby_code:
        lobby = get_lobby(lobby_code)
        if lobby:
            from hearts_server.lobby_socket import schedule_lobby_disconnect

            lobby.status = "waiting"
            lobby.previous_game_id = lobby.game_id or game_id
            lobby.game_id = None
            for token in list(lobby._disconnect_timers):
                cancel_disconnect_timer(lobby, token)
            for index, seat in enumerate(lobby.seats):
                if seat:
                    seat.sid = None
                    if not runner.is_active_human(index) and not seat.is_ai:
                        lobby.player_tokens.pop(seat.player_token, None)
                        lobby.seats[index] = None
                token = runner.seats[index].player_token
                if token:
                    timer = _disconnect_timers.pop(token, None)
                    if timer is not None:
                        timer.cancel()
            # Results sockets still represent people in the retained group.
            for info in _sid_to_game.values():
                if info.get("game_id") != game_id or info.get("spectator"):
                    continue
                index = info.get("seat_index")
                if index is not None and runner.is_active_human(index):
                    info.update(
                        lobby_code=lobby.code,
                        player_token=runner.seats[index].player_token,
                    )
            migrate_host(lobby.code)
            lobby.touch()
            if lobby.status == "finished":
                socketio.emit(
                    "lobby_closed", {}, room=f"lobby:{lobby.code}", namespace="/lobby"
                )
            else:
                for token in lobby.player_tokens:
                    schedule_lobby_disconnect(
                        lobby, token, socketio, current_app._get_current_object()
                    )

    _delete_game(game_id, runner=runner, recorded_users=committed_user_ids)
    _game_auth.pop(game_id, None)


def _game_over_broadcast_state(
    game_id: str, runner: MultiplayerRunner
) -> Dict[str, Any]:
    """Build room-wide game_over state with host markers without stamping is_host=False."""
    host_seat = _host_seat_index(game_id, runner)
    state = runner.get_state_for_spectator()
    for i, player in enumerate(state.get("players", [])):
        player["host"] = host_seat is not None and i == host_seat
    state["host_seat"] = host_seat
    state["spectators"] = _build_spectators_payload(
        game_id, runner, viewer_user_id=None
    )
    return state


def _build_ops(socketio, app) -> GameOps:
    return GameOps(
        socketio=socketio,
        app=app,
        room=_room,
        emit_state_to_all=_emit_state_to_all,
        save_to_db=_save_to_db,
        cancel_all_idle_timers=_cancel_all_idle_timers,
        on_game_complete=_on_game_complete,
        game_over_state=_game_over_broadcast_state,
    )


def concede_multiplayer_by_token(
    game_id: str,
    player_token: str,
    socketio,
    app,
    *,
    user_id: Optional[int] = None,
) -> Optional[str]:
    """Concede a multiplayer player by their player_token (for REST API use).

    Returns 'conceded', 'terminated', or None if the game/seat wasn't found.
    Raises SeatAuthError if the seat belongs to a signed-in user that does
    not match user_id.
    """
    runner = _get_runner(game_id)
    if runner is None:
        return None

    seat_idx = _find_seat_by_token(runner, player_token)
    if seat_idx is None:
        return None
    seat = runner.seats[seat_idx]
    if not seat.is_human or seat.conceded:
        return None

    expected_uid = seat.user_id or _game_auth.get(game_id, {}).get(seat_idx)
    if expected_uid is not None:
        if user_id is None:
            raise SeatAuthError("Authentication required", 401)
        if user_id != expected_uid:
            raise SeatAuthError("You can only concede your own seat", 403)

    _cancel_idle_timer(game_id, seat_idx)
    timer = _disconnect_timers.pop(player_token, None)
    if timer is not None:
        timer.cancel()

    original_uid = seat.user_id or _game_auth.get(game_id, {}).get(seat_idx)
    original_name = seat.name
    original_icon = seat.icon or "user"

    try:
        result = runner.concede_player(seat_idx)
    except ValueError:
        return None

    socketio.emit(
        "player_conceded",
        {
            "seat_index": seat_idx,
            "name": runner.seats[seat_idx].name,
            "reason": "conceded",
        },
        room=_room(game_id),
        namespace="/multi",
    )

    # Move to spectator if connected
    sid = _token_to_sid.pop(player_token, None)
    if sid:
        _sid_to_game[sid] = {
            "game_id": game_id,
            "spectator": True,
            "user_id": original_uid,
            "username": original_name if original_uid is not None else None,
            "profile_icon": original_icon if original_uid is not None else None,
        }
        specs = _spectator_sids.setdefault(game_id, set())
        specs.add(sid)

    if result == "terminated":
        _cancel_all_idle_timers(game_id)
        _on_game_complete(game_id, runner, socketio)
    else:
        _emit_state_to_all(game_id, runner, socketio)
        _emit_spectators_to_all(game_id, runner, socketio)
        _save_to_db(game_id, runner)

        advance_if_bot_turn(game_id, runner, _build_ops(socketio, app))

    return result


def create_multiplayer_game(
    game_id: str,
    lobby_code: str,
    difficulty: str,
    seats_data: list,
    socketio,
) -> MultiplayerRunner:
    """Called by lobby_socket when the host starts the game.

    seats_data: list of 4 dicts with {name, is_ai, player_token}.
    """
    seats = []
    for sd in seats_data:
        seats.append(
            SeatConfig(
                name=sd["name"],
                is_human=not sd["is_ai"],
                player_token=sd.get("player_token"),
                icon=sd.get("icon", "robot" if sd["is_ai"] else "user"),
                user_id=sd.get("user_id"),
                guest_key=sd.get("guest_key"),
            )
        )

    runner = MultiplayerRunner.new_game(seats, difficulty=difficulty)
    _runners[game_id] = runner
    _game_auth[game_id] = {
        index: seat.user_id for index, seat in enumerate(runner.seats) if seat.user_id
    }
    _save_to_db(game_id, runner, lobby_code=lobby_code)

    app = current_app._get_current_object()

    advance_if_bot_turn(game_id, runner, _build_ops(socketio, app))

    return runner


_unstick_in_progress: Set[str] = runtime_state(
    "hearts_server.multi_unstick_in_progress", set
)


def _try_unstick_game(game_id: str, runner: MultiplayerRunner, socketio) -> None:
    """If a bot's turn is stuck (playing phase) or all human passes are in
    but passes weren't applied, try to advance the game.  Called from
    request_state as a lightweight recovery mechanism.
    """
    if runner.state.game_over:
        return
    if game_id in _unstick_in_progress:
        return

    phase = runner.state.phase.value
    needs_advance = False

    if phase == "playing" and not runner.is_active_human(runner.state.whose_turn):
        needs_advance = True
    elif phase == "passing":
        humans = [i for i in range(4) if runner.is_active_human(i)]
        if humans and all(i in runner.pending_passes for i in humans):
            needs_advance = True

    if not needs_advance:
        return

    _unstick_in_progress.add(game_id)
    try:
        app = current_app._get_current_object()

        if phase == "passing":
            runner.apply_all_passes()
            _emit_state_to_all(game_id, runner, socketio)
            _save_to_db(game_id, runner)

        advance_if_bot_turn(game_id, runner, _build_ops(socketio, app))
    except Exception:
        logger.exception("Error in _try_unstick_game: game=%s", game_id)
    finally:
        _unstick_in_progress.discard(game_id)


def register_multiplayer_socket(socketio):

    @socketio.on("connect", namespace="/multi")
    def on_connect():
        try:
            game_id = (request.args.get("game_id") or "").strip()
            player_token = (request.args.get("player_token") or "").strip() or None
            offset = request.args.get("utc_offset_minutes")
            if offset is not None:
                try:
                    offset = int(offset)
                except ValueError:
                    return False
                if not _valid_utc_offset(offset):
                    return False

            if not game_id:
                return False

            runner = _get_runner(game_id)
            if runner is None:
                return False

            if runner.terminated:
                join_room(_room(game_id))
                _on_game_complete(game_id, runner, socketio)
                return

            if player_token:
                seat_idx = _find_seat_by_token(runner, player_token)
                if seat_idx is not None:
                    # Resolve accounts before replacing reconnect bookkeeping.
                    user = _resolve_socket_user()
                    expected = (
                        runner.seats[seat_idx].user_id
                        or _game_auth.get(game_id, {}).get(seat_idx)
                    )
                    if expected:
                        if not user or user.id != expected:
                            return False
                    elif user:
                        return False
                    join_room(_room(game_id))
                    # Keep the first local offset across reconnects and server reloads.
                    if runner.seats[seat_idx].utc_offset_minutes is None:
                        runner.seats[seat_idx].utc_offset_minutes = offset
                    timer = _disconnect_timers.pop(player_token, None)
                    if timer is not None:
                        timer.cancel()

                    _sid_to_game[request.sid] = {
                        "game_id": game_id,
                        "seat_index": seat_idx,
                    }
                    _token_to_sid[player_token] = request.sid

                    if user:
                        auth = _game_auth.setdefault(game_id, {})
                        auth[seat_idx] = user.id
                        _save_to_db(game_id, runner)
                        logger.info(
                            "on_connect: verified auth game=%s seat=%d user=%d (auth_map=%s)",
                            game_id,
                            seat_idx,
                            user.id,
                            auth,
                        )
                    else:
                        logger.warning(
                            "on_connect: guest seat game=%s seat=%d",
                            game_id,
                            seat_idx,
                        )

                    _cancel_all_idle_timers(game_id)

                    host_seat = _host_seat_index(game_id, runner)
                    viewer_uid = user.id if user else expected
                    state_payload = _attach_host_metadata(
                        runner.get_state_for_player(seat_idx), host_seat, seat_idx
                    )
                    state_payload["spectators"] = _build_spectators_payload(
                        game_id, runner, viewer_uid
                    )
                    emit(
                        "state",
                        state_payload,
                        namespace="/multi",
                    )
                    if viewer_uid is not None and any(
                        (_sid_to_game.get(spec_sid) or {}).get("user_id") == viewer_uid
                        for spec_sid in _spectator_sids.get(game_id, set())
                    ):
                        _emit_spectators_to_all(game_id, runner, socketio)
                    return

            user = _resolve_socket_user()
            join_room(_room(game_id))
            _sid_to_game[request.sid] = {
                "game_id": game_id,
                "spectator": True,
                "user_id": user.id if user else None,
                "username": user.username if user else None,
                "profile_icon": (user.profile_icon or "user") if user else None,
            }
            specs = _spectator_sids.setdefault(game_id, set())
            specs.add(request.sid)
            host_seat = _host_seat_index(game_id, runner)
            viewer_uid = user.id if user else None
            spec_state = _attach_host_metadata(
                runner.get_state_for_spectator(), host_seat, None
            )
            spec_state["spectators"] = _build_spectators_payload(
                game_id, runner, viewer_uid
            )
            emit(
                "state",
                spec_state,
                namespace="/multi",
            )
            _emit_spectators_to_all(game_id, runner, socketio)
        except AccountsUnavailable:
            raise
        except Exception:
            logger.exception("on_connect error")
            return False

    @socketio.on("request_state", namespace="/multi")
    def on_request_state():
        info = _sid_to_game.get(request.sid)
        if not info:
            return
        game_id = info["game_id"]
        runner = _get_runner(game_id)
        if runner is None:
            return
        if runner.terminated:
            _on_game_complete(game_id, runner, socketio)
            return
        host_seat = _host_seat_index(game_id, runner)
        viewer_uid = _viewer_user_id_for_sid(game_id, runner, info)
        if info.get("spectator"):
            payload = _attach_host_metadata(
                runner.get_state_for_spectator(), host_seat, None
            )
            payload["spectators"] = _build_spectators_payload(
                game_id, runner, viewer_uid
            )
            emit(
                "state",
                payload,
                namespace="/multi",
            )
        else:
            seat = info.get("seat_index")
            if seat is not None and runner.is_active_human(seat):
                payload = _attach_host_metadata(
                    runner.get_state_for_player(seat), host_seat, seat
                )
                payload["spectators"] = _build_spectators_payload(
                    game_id, runner, viewer_uid
                )
                emit(
                    "state",
                    payload,
                    namespace="/multi",
                )
            else:
                payload = _attach_host_metadata(
                    runner.get_state_for_spectator(), host_seat, None
                )
                payload["spectators"] = _build_spectators_payload(
                    game_id, runner, viewer_uid
                )
                emit(
                    "state",
                    payload,
                    namespace="/multi",
                )

        _try_unstick_game(game_id, runner, socketio)

    @socketio.on("disconnect", namespace="/multi")
    def on_disconnect():
        info = _sid_to_game.pop(request.sid, None)
        if info is None:
            return

        game_id = info["game_id"]

        if info.get("lobby_code"):
            from hearts_server.lobby_socket import schedule_lobby_disconnect

            token = info["player_token"]
            if _token_to_sid.get(token) == request.sid:
                _token_to_sid.pop(token, None)
            lobby = get_lobby(info["lobby_code"])
            if lobby is not None:
                schedule_lobby_disconnect(
                    lobby, token, socketio, current_app._get_current_object()
                )
            return

        if info.get("spectator"):
            specs = _spectator_sids.get(game_id, set())
            specs.discard(request.sid)
            if not specs:
                _spectator_sids.pop(game_id, None)
            _emit_spectators_to_all(game_id, _get_runner(game_id), socketio)
            return

        seat_idx = info.get("seat_index")
        if seat_idx is None:
            return

        runner = _get_runner(game_id)
        if runner is None:
            return

        seat = runner.seats[seat_idx]
        if not seat.is_human or seat.conceded:
            return

        token = seat.player_token

        # Started seats remain owned indefinitely when their connection drops.
        if token and _token_to_sid.get(token) == request.sid:
            _token_to_sid.pop(token, None)

    @socketio.on("pass", namespace="/multi")
    def on_pass(data):
        info = _sid_to_game.get(request.sid)
        if not info or info.get("spectator"):
            emit("error", {"message": "Not a player"}, namespace="/multi")
            return

        game_id = info["game_id"]
        seat_idx = info["seat_index"]
        runner = _get_runner(game_id)
        if runner is None:
            emit("error", {"message": "Game not found"}, namespace="/multi")
            return

        raw = data.get("cards") if isinstance(data, dict) else None
        if not isinstance(raw, list) or len(raw) != 3:
            emit(
                "error",
                {"message": "Must provide exactly 3 card codes"},
                namespace="/multi",
            )
            return

        try:
            cards = [Card.from_code(str(c)) for c in raw]
        except ValueError as e:
            emit("error", {"message": str(e)}, namespace="/multi")
            return

        try:
            result = runner.submit_pass(seat_idx, cards)
        except ValueError as e:
            emit("error", {"message": str(e)}, namespace="/multi")
            return

        _cancel_idle_timer(game_id, seat_idx)
        app = current_app._get_current_object()

        if result == "waiting":
            emit("pass_received", {"seat_index": seat_idx}, namespace="/multi")
            _save_to_db(game_id, runner)
        elif result == "applied":
            _emit_state_to_all(game_id, runner, socketio)
            _save_to_db(game_id, runner)

            advance_if_bot_turn(game_id, runner, _build_ops(socketio, app))

    @socketio.on("play", namespace="/multi")
    def on_play_message(data):
        info = _sid_to_game.get(request.sid)
        if not info or info.get("spectator"):
            emit("error", {"message": "Not a player"}, namespace="/multi")
            return

        game_id = info["game_id"]
        seat_idx = info["seat_index"]
        runner = _get_runner(game_id)
        if runner is None:
            emit("error", {"message": "Game not found"}, namespace="/multi")
            return

        raw = data.get("card") if isinstance(data, dict) else None
        if raw is None:
            emit("error", {"message": "Must provide a 'card' code"}, namespace="/multi")
            return

        try:
            card = Card.from_code(str(raw))
        except ValueError as e:
            emit("error", {"message": str(e)}, namespace="/multi")
            return

        _cancel_idle_timer(game_id, seat_idx)
        app = current_app._get_current_object()

        on_play, on_trick_complete, on_done = make_game_callbacks(
            game_id, runner, _build_ops(socketio, app)
        )

        try:
            runner.submit_play(
                seat_idx,
                card,
                on_play=on_play,
                on_trick_complete=on_trick_complete,
                on_done=on_done,
            )
        except ValueError as e:
            emit("error", {"message": str(e)}, namespace="/multi")

    @socketio.on("concede", namespace="/multi")
    def on_concede():
        info = _sid_to_game.get(request.sid)
        if not info or info.get("spectator"):
            emit("error", {"message": "Not a player"}, namespace="/multi")
            return {"status": "error"}

        game_id = info["game_id"]
        seat_idx = info["seat_index"]
        runner = _get_runner(game_id)
        if runner is None:
            emit("error", {"message": "Game not found"}, namespace="/multi")
            return {"status": "error"}

        _cancel_idle_timer(game_id, seat_idx)
        seat = runner.seats[seat_idx]
        token = seat.player_token
        original_uid = seat.user_id or _game_auth.get(game_id, {}).get(seat_idx)
        original_name = seat.name
        original_icon = seat.icon or "user"
        if token:
            timer = _disconnect_timers.pop(token, None)
            if timer is not None:
                timer.cancel()

        try:
            result = runner.concede_player(seat_idx)
        except ValueError as e:
            emit("error", {"message": str(e)}, namespace="/multi")
            return {"status": "error"}

        socketio.emit(
            "player_conceded",
            {
                "seat_index": seat_idx,
                "name": runner.seats[seat_idx].name,
                "reason": "conceded",
            },
            room=_room(game_id),
            namespace="/multi",
        )

        # Move this player to spectator
        _sid_to_game[request.sid] = {
            "game_id": game_id,
            "spectator": True,
            "user_id": original_uid,
            "username": original_name if original_uid is not None else None,
            "profile_icon": original_icon if original_uid is not None else None,
        }
        specs = _spectator_sids.setdefault(game_id, set())
        specs.add(request.sid)
        if token:
            _token_to_sid.pop(token, None)

        if result == "terminated":
            _cancel_all_idle_timers(game_id)
            _on_game_complete(game_id, runner, socketio)
        else:
            app = current_app._get_current_object()
            _emit_state_to_all(game_id, runner, socketio)
            _emit_spectators_to_all(game_id, runner, socketio)
            _save_to_db(game_id, runner)

            advance_if_bot_turn(game_id, runner, _build_ops(socketio, app))

        return {"status": result}
