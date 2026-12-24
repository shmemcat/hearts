"""Regression tests for Audit 2 Hearts fixes."""

from dataclasses import replace
from datetime import datetime
from uuid import uuid4

import pytest

from hearts_server import game_routes, lobby, lobby_socket, multiplayer_socket as mp
from hearts_server.extensions import db
from hearts_server.models import ActiveGame, GameResult
from hearts_server.multiplayer_runner import MultiplayerRunner, SeatConfig
from tests.conftest import CALLBACK_KEY, ORIGIN, add_profile, auth_headers
from tests.test_stats_routes import _create_user_and_token


# ── Bug 3: Post-game host migration emits host_changed to /multi ──────


def test_post_game_disconnect_timeout_emits_host_changed_to_multi(app, monkeypatch):
    lobby.reset_store()
    lobby_socket._sid_to_lobby.clear()
    lobby_socket._lobby_departures.clear()
    lobby_socket._empty_lobbies.clear()

    lob = lobby.create_lobby("Alice", num_ai=0)
    seat1_idx, tok1 = lobby.join_lobby(lob.code, "Bob")
    assert seat1_idx == 1
    lob.previous_game_id = "prev-game-timeout"

    emitted = []
    timers = []

    class FakeSocketIO:
        def emit(self, event, data, **kwargs):
            emitted.append((event, data, kwargs))

    class FakeTimer:
        def __init__(self, delay, callback):
            self.delay = delay
            self.callback = callback
            self.cancelled = False

        def start(self):
            return self

        def cancel(self):
            self.cancelled = True

    def create_timer(delay, callback):
        timer = FakeTimer(delay, callback)
        timers.append(timer)
        return timer

    monkeypatch.setattr(lobby_socket, "_create_timer", create_timer)
    fake_io = FakeSocketIO()
    # Keep Bob connected on /multi (retained group) while host Alice disconnects.
    mp._sid_to_game["bob-sid"] = {
        "game_id": "prev-game-timeout",
        "seat_index": 1,
        "lobby_code": lob.code,
        "player_token": tok1,
    }
    try:
        lobby_socket.schedule_lobby_disconnect(lob, lob.host_token, fake_io, app)
        assert len(timers) == 1
        timers[0].callback(timers[0])
    finally:
        mp._sid_to_game.pop("bob-sid", None)
        lobby.reset_store()
        lobby_socket.cancel_all_lobby_timers()

    assert lob.host_token == tok1
    assert any(
        ev == "host_changed"
        and data == {"host_seat": 1}
        and kw.get("room") == "game:prev-game-timeout"
        and kw.get("namespace") == "/multi"
        for ev, data, kw in emitted
    )


def test_post_game_account_deletion_emits_host_changed_to_multi(app, client, monkeypatch):
    lobby.reset_store()
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")

    lob = lobby.create_lobby("Alice", num_ai=0)
    lob.seats[0].user_id = 42
    seat1_idx, tok1 = lobby.join_lobby(lob.code, "Bob")
    lob.seats[seat1_idx].user_id = 43
    lob.previous_game_id = "prev-game-delete"

    emitted = []
    orig_emit = app.extensions["socketio"].emit

    def capture_emit(event, data=None, **kwargs):
        emitted.append((event, data, kwargs))
        return orig_emit(event, data, **kwargs)

    monkeypatch.setattr(app.extensions["socketio"], "emit", capture_emit)
    try:
        resp = client.post(
            "/_internal/games/v1/hearts/delete-user",
            json={"user_id": 42, "request_id": uuid4().hex},
            headers={
                "X-Cards-Service": "accounts",
                "Authorization": f"Bearer {CALLBACK_KEY}",
            },
        )
        assert resp.status_code == 200
        assert lob.host_token == tok1
        assert any(
            ev == "host_changed"
            and data == {"host_seat": 1}
            and kw.get("room") == "game:prev-game-delete"
            and kw.get("namespace") == "/multi"
            for ev, data, kw in emitted
        )
    finally:
        lobby.reset_store()


# ── Bug 4: Unknown offset & multiplayer offset spoofing in /stats/record ──


def test_stats_record_unknown_offset_does_not_award_utc_calendar_badges(auth_client):
    _, token = _create_user_and_token(auth_client)
    headers = auth_headers(token)
    game_id = auth_client.post("/games/start", json={}, headers=headers).json["game_id"]
    runner = game_routes._get_runner(game_id)
    runner._state = replace(
        runner.state, game_over=True, scores=(20, 40, 60, 100), winner_index=0
    )
    game_routes._save_to_db(game_id, runner)
    row = ActiveGame.query.filter_by(game_id=game_id).one()
    # 2026-01-01 03:00 UTC would trigger night_owl + new_year if UTC fallback ran.
    row.created_at = datetime(2026, 1, 1, 3, 0)
    db.session.commit()

    resp = auth_client.post(
        "/stats/record",
        headers=headers,
        json={"game_id": game_id, "final_score": 20, "won": True},
    )
    assert resp.status_code == 200
    stats = resp.get_json()["stats"]
    assert stats["night_owl"] is False
    assert stats["early_bird"] is False
    assert stats["new_year"] is False


def test_stats_record_multiplayer_fallback_blocks_offset_spoofing(app, client):
    add_profile(app, 42, "Alice")
    headers = auth_headers("legacy-42")
    seats = [SeatConfig("Alice", True, "tok-alice", user_id=42)] + [
        SeatConfig(f"Bot {i}", False) for i in range(1, 4)
    ]
    runner = MultiplayerRunner.new_game(seats, difficulty="easy")
    assert runner.seats[0].utc_offset_minutes is None
    runner._state = replace(
        runner.state, game_over=True, scores=(15, 45, 65, 100), winner_index=0
    )
    mp._save_to_db("mp-no-offset", runner)
    row = ActiveGame.query.filter_by(game_id="mp-no-offset").one()
    row.created_at = datetime(2026, 1, 1, 3, 0)
    db.session.commit()

    # Caller tries to inject utc_offset_minutes=0 to forge night_owl/new_year.
    resp = client.post(
        "/stats/record",
        headers=headers,
        json={
            "game_id": "mp-no-offset",
            "final_score": 15,
            "won": True,
            "difficulty": "multiplayer",
            "utc_offset_minutes": 0,
        },
    )
    assert resp.status_code == 200
    stats = resp.get_json()["stats"]
    assert stats["night_owl"] is False
    assert stats["new_year"] is False


# ── Bug 5: Input validation & non-ASCII secrets.compare_digest safety ─────


@pytest.mark.parametrize("bad_diff", ["bogus", ["easy"], {"a": 1}, 123, "x" * 30])
def test_stats_record_rejects_invalid_difficulty(auth_client, bad_diff):
    _, token = _create_user_and_token(auth_client)
    resp = auth_client.post(
        "/stats/record",
        headers=auth_headers(token),
        json={"game_id": "bad-diff-1", "final_score": 25, "difficulty": bad_diff},
    )
    assert resp.status_code == 400
    assert GameResult.query.count() == 0
    assert ActiveGame.query.filter_by(game_id="bad-diff-1").first() is None


def test_rest_routes_reject_non_dict_json_and_bad_field_types(auth_client):
    _, token = _create_user_and_token(auth_client)
    headers = auth_headers(token)

    # Non-dict JSON bodies -> 400 across routes
    for path, method in [
        ("/games/start", "post"),
        ("/games/saved-guest", "post"),
        ("/lobbies/create", "post"),
        ("/lobbies/game/nope/concede", "post"),
        ("/stats/record", "post"),
        ("/stats/unlock", "post"),
        ("/preferences", "patch"),
    ]:
        for payload in ([1, 2, 3], "hello", 42):
            resp = getattr(auth_client, method)(path, json=payload, headers=headers)
            assert resp.status_code == 400, f"{method.upper()} {path} with {payload!r}"

    # Invalid field types -> 400 (never 500)
    assert auth_client.post(
        "/lobbies/create", json={"num_ai": "bad"}
    ).status_code == 400
    assert auth_client.post(
        "/lobbies/create", json={"num_ai": True}
    ).status_code == 400
    assert auth_client.post(
        "/lobbies/create", json={"host_name": 123}
    ).status_code == 400
    assert auth_client.post(
        "/lobbies/create", json={"host_icon": ["user"]}
    ).status_code == 400
    assert auth_client.post(
        "/lobbies/game/g1/concede", json={"player_token": 123}
    ).status_code == 400
    assert auth_client.post(
        "/games/start", json={"player_name": 123}
    ).status_code == 400
    assert auth_client.patch(
        "/preferences", json={"card_style": ["standard"]}, headers=headers
    ).status_code == 400
    assert auth_client.patch(
        "/preferences", json={"hard_level": {"a": 1}}, headers=headers
    ).status_code == 400
    assert auth_client.post(
        "/stats/unlock", json={"achievement": ["geezer"]}, headers=headers
    ).status_code == 400
    assert auth_client.post(
        "/stats/record",
        json={"game_id": ["g1"], "final_score": 10},
        headers=headers,
    ).status_code == 400
    assert auth_client.post(
        "/stats/record",
        json={"game_id": "g1", "final_score": 10, "won": ["yes"]},
        headers=headers,
    ).status_code == 400


def test_non_ascii_tokens_do_not_crash_compare_digest(app, client, monkeypatch):
    # Private delete-user endpoint
    resp = client.post(
        "/_internal/games/v1/hearts/delete-user",
        json={"user_id": 42, "request_id": uuid4().hex},
        headers={
            "X-Cards-Service": "accounts",
            "Authorization": "Bearer é-non-ascii",
        },
    )
    assert resp.status_code == 401

    # Admin reset-month endpoint
    monkeypatch.setenv("ADMIN_KEY", "secret-admin-key")
    resp = client.post(
        "/leaderboard/reset-month",
        headers={"X-Admin-Key": "é-non-ascii"},
    )
    assert resp.status_code == 403


# ── Bug 7: _on_game_complete rollback & UnboundLocalError resilience ─────


def test_on_game_complete_restores_lobby_when_stats_recording_fails_before_and_after_active(
    app, monkeypatch
):
    lobby.reset_store()
    add_profile(app, 42, "Alice")

    # Case 1: Exception raised BEFORE `active` would be assigned inside try:
    lob1 = lobby.create_lobby("Alice", num_ai=3)
    lob1.status = "playing"
    lob1.game_id = "mp-err-early"
    seats1 = [SeatConfig("Alice", True, lob1.host_token, user_id=42)] + [
        SeatConfig(f"Bot {i}", False) for i in range(1, 4)
    ]
    runner1 = MultiplayerRunner.new_game(seats1, difficulty="easy")
    runner1._state = replace(runner1.state, game_over=True, scores=())  # min(()) raises ValueError
    mp._runners["mp-err-early"] = runner1
    mp._game_auth["mp-err-early"] = {0: 42}
    mp._save_to_db("mp-err-early", runner1, lobby_code=lob1.code)

    mp._on_game_complete("mp-err-early", runner1, app.extensions["socketio"])
    assert lob1.status == "waiting"
    assert lob1.previous_game_id == "mp-err-early"
    assert lob1.game_id is None
    assert "mp-err-early" not in mp._game_auth

    # Case 2: Exception raised AFTER `active` is loaded (commit fails -> rollback expires ORM objects)
    lob2 = lobby.create_lobby("Alice", num_ai=3)
    lob2.status = "playing"
    lob2.game_id = "mp-err-commit"
    seats2 = [SeatConfig("Alice", True, lob2.host_token, user_id=42)] + [
        SeatConfig(f"Bot {i}", False) for i in range(1, 4)
    ]
    runner2 = MultiplayerRunner.new_game(seats2, difficulty="easy")
    runner2._state = replace(
        runner2.state, game_over=True, scores=(10, 30, 50, 100), winner_index=0
    )
    mp._runners["mp-err-commit"] = runner2
    mp._game_auth["mp-err-commit"] = {0: 42}
    mp._save_to_db("mp-err-commit", runner2, lobby_code=lob2.code)

    orig_commit = db.session.commit
    failed_once = {"done": False}

    def fail_first_commit():
        if not failed_once["done"]:
            failed_once["done"] = True
            raise RuntimeError("simulated commit failure")
        return orig_commit()

    monkeypatch.setattr(db.session, "commit", fail_first_commit)
    try:
        mp._on_game_complete("mp-err-commit", runner2, app.extensions["socketio"])
    finally:
        monkeypatch.setattr(db.session, "commit", orig_commit)
        lobby.reset_store()

    assert lob2.status == "waiting"
    assert lob2.previous_game_id == "mp-err-commit"
    assert lob2.game_id is None
    assert "mp-err-commit" not in mp._game_auth
