"""Retain small completion receipts while pruning retired game snapshots."""

import json
import threading
import time
from datetime import timezone

from sqlalchemy import cast, func, or_

from .extensions import db
from .models import ActiveGame
from .time_utils import utcfromtimestamp

RETENTION_SECONDS = 24 * 60 * 60
CLEANUP_INTERVAL_SECONDS = 60 * 60


def data_for(row):
    return json.loads(row.state_json) if row else {}


def close_data(data, reason, *, recorded_users=(), now=None):
    data.setdefault("_closed_at", time.time() if now is None else now)
    data.setdefault("_closed", reason)
    data["_recorded_users"] = sorted(
        set(data.get("_recorded_users", [])) | set(recorded_users)
    )
    data.setdefault("state", {})["game_over"] = True
    return data


def evict(game_id, *, is_multiplayer=None):
    from . import game_routes, multiplayer_socket

    if is_multiplayer is not True:
        game_routes._store.pop(game_id, None)
    if is_multiplayer is not False:
        multiplayer_socket._runners.pop(game_id, None)


def retire_game(
    game_id, *, reason="completed", runner=None, recorded_users=(), is_multiplayer=None
):
    filters = {"game_id": game_id}
    if is_multiplayer is not None:
        filters["is_multiplayer"] = is_multiplayer
    row = ActiveGame.query.filter_by(**filters).first()
    if row:
        previous = data_for(row)
        data = runner.to_dict() if runner and not previous.get("_closed") else previous
        row.state_json = json.dumps(
            close_data(data, reason, recorded_users=recorded_users)
        )
    evict(game_id, is_multiplayer=is_multiplayer)
    db.session.commit()


def compact(data):
    state = data.get("state", {})
    result = {
        key: value
        for key, value in data.items()
        if key
        in {
            "_closed",
            "_closed_at",
            "_recorded_users",
            "_unknown_start",
            "_completion_handled",
            "difficulty",
            "utc_offset_minutes",
            "account_links_version",
            "human_moon_shots",
            "human_hearts_broken",
            "moon_shots",
            "hearts_broken_count",
            "terminated",
        }
    }
    result["state"] = {
        key: value
        for key, value in state.items()
        if key
        in {
            "round",
            "scores",
            "round_scores",
            "game_over",
            "winner_index",
        }
    }
    result["state"]["game_over"] = True
    if "seats" in data:
        result["seats"] = [
            {
                key: seat.get(key)
                for key in ("user_id", "is_human", "conceded", "utc_offset_minutes")
            }
            for seat in data["seats"]
        ]
    result["_storage_pruned"] = True
    return result


def _state_json_flags():
    """Return SQL expressions for (_storage_pruned, _closed, state.game_over)."""
    if db.engine.dialect.name == "postgresql":
        value = cast(ActiveGame.state_json, db.JSON)
        return (
            value["_storage_pruned"].as_boolean(),
            value["_closed"].as_string(),
            value["state"]["game_over"].as_boolean(),
        )
    return (
        func.json_extract(ActiveGame.state_json, "$._storage_pruned"),
        func.json_extract(ActiveGame.state_json, "$._closed"),
        func.json_extract(ActiveGame.state_json, "$.state.game_over"),
    )


def unfinished_games_query():
    """Query ActiveGame rows that are not pruned, closed, or finished in SQL."""
    pruned, closed, finished = _state_json_flags()
    return ActiveGame.query.filter(
        pruned.is_not(True),
        closed.is_(None),
        finished.is_not(True),
    )


def cleanup_closed_games(now=None, *, limit=200, multiplayer_only=False):
    now = time.time() if now is None else now
    cutoff = now - RETENTION_SECONDS
    pruned, closed, finished = _state_json_flags()
    query = ActiveGame.query.filter(
        pruned.is_not(True),
        or_(closed.is_not(None), finished.is_(True)),
        ActiveGame.updated_at <= utcfromtimestamp(cutoff),
    )
    if multiplayer_only:
        query = query.filter_by(is_multiplayer=True)
    count = 0
    for row in query.order_by(ActiveGame.updated_at).limit(limit):
        data = data_for(row)
        closed_at = data.get(
            "_closed_at", row.updated_at.replace(tzinfo=timezone.utc).timestamp()
        )
        if closed_at > cutoff:
            continue
        close_data(data, data.get("_closed", "completed"), now=closed_at)
        row.state_json = json.dumps(compact(data))
        evict(row.game_id)
        count += 1
    db.session.commit()
    return {"games_compacted": count}


def register_maintenance(app, socketio=None):
    from .game_accounts import game_lock
    from .schema import schema_ready

    stop_event = threading.Event()

    def run(now=None):
        with app.app_context(), game_lock():
            if not schema_ready():
                return {}
            return cleanup_closed_games(now)

    app.extensions["cleanup_storage"] = run
    app.extensions["storage_cleanup_stop"] = stop_event

    def worker():
        while not stop_event.is_set():
            try:
                run()
            except Exception:
                with app.app_context():
                    db.session.rollback()
                app.logger.exception("Hearts storage cleanup failed")
            finally:
                with app.app_context():
                    db.session.remove()
            if stop_event.wait(CLEANUP_INTERVAL_SECONDS):
                break

    if app.config.get("START_STORAGE_CLEANUP", not app.testing):
        thread = threading.Thread(
            target=worker,
            name="hearts-storage-cleanup",
            daemon=True,
        )
        app.extensions["storage_cleanup_thread"] = thread
        thread.start()
