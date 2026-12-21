"""
Tests for stats routes: GET /stats, POST /stats/record.
"""

import pytest
from tests.conftest import auth_headers


@pytest.fixture(autouse=True)
def _reset_dedup():
    """Clear the in-memory dedup set between tests."""
    from hearts_server.stats_routes import reset_recorded_games

    reset_recorded_games()
    yield
    reset_recorded_games()


def _create_user_and_token(auth_client):
    from tests.conftest import add_profile

    add_profile(auth_client.application, 42, "statsuser")
    return (42, "legacy-42")


class TestGetStats:

    def test_returns_defaults_for_new_user(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        r = auth_client.get("/stats", headers=auth_headers(token))
        assert r.status_code == 200
        stats = r.get_json()["stats"]
        assert stats["games_played"] == 0
        assert stats["games_won"] == 0
        assert stats["moon_shots"] == 0
        assert stats["best_score"] is None
        assert stats["worst_score"] is None
        assert stats["average_score"] is None
        assert stats["biggest_loser"] is False

    def test_401_without_jwt(self, auth_client):
        r = auth_client.get("/stats")
        assert r.status_code == 401


class TestRecordGame:

    def test_record_updates_stats(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        r = auth_client.post(
            "/stats/record",
            json={"game_id": "game-1", "final_score": 45, "won": True, "moon_shots": 1},
            headers=headers,
        )
        assert r.status_code == 200
        stats = r.get_json()["stats"]
        assert stats["games_played"] == 1
        assert stats["games_won"] == 1
        assert stats["moon_shots"] == 1
        assert stats["best_score"] == 45
        assert stats["worst_score"] == 45
        assert stats["average_score"] == 45.0

    def test_record_multiple_games(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        auth_client.post(
            "/stats/record",
            json={"game_id": "game-1", "final_score": 40, "won": True},
            headers=headers,
        )
        r = auth_client.post(
            "/stats/record",
            json={"game_id": "game-2", "final_score": 60, "won": False},
            headers=headers,
        )
        assert r.status_code == 200
        stats = r.get_json()["stats"]
        assert stats["games_played"] == 2
        assert stats["games_won"] == 1
        assert stats["best_score"] == 40
        assert stats["worst_score"] == 60
        assert stats["average_score"] == 50.0

    def test_deduplication(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        auth_client.post(
            "/stats/record",
            json={"game_id": "game-dup", "final_score": 30, "won": True},
            headers=headers,
        )
        r = auth_client.post(
            "/stats/record",
            json={"game_id": "game-dup", "final_score": 30, "won": True},
            headers=headers,
        )
        assert r.status_code == 200
        stats = r.get_json()["stats"]
        assert stats["games_played"] == 1

    def test_missing_game_id_returns_400(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        r = auth_client.post(
            "/stats/record", json={"final_score": 30}, headers=auth_headers(token)
        )
        assert r.status_code == 400

    def test_missing_final_score_returns_400(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        r = auth_client.post(
            "/stats/record", json={"game_id": "game-x"}, headers=auth_headers(token)
        )
        assert r.status_code == 400

    def test_401_without_jwt(self, auth_client):
        r = auth_client.post(
            "/stats/record", json={"game_id": "game-x", "final_score": 30}
        )
        assert r.status_code == 401

    def test_moon_shots_accumulate(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        auth_client.post(
            "/stats/record",
            json={"game_id": "game-1", "final_score": 20, "moon_shots": 2},
            headers=headers,
        )
        r = auth_client.post(
            "/stats/record",
            json={"game_id": "game-2", "final_score": 10, "moon_shots": 1},
            headers=headers,
        )
        stats = r.get_json()["stats"]
        assert stats["moon_shots"] == 3

    def test_average_score_calculation(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        auth_client.post(
            "/stats/record",
            json={"game_id": "game-1", "final_score": 10},
            headers=headers,
        )
        auth_client.post(
            "/stats/record",
            json={"game_id": "game-2", "final_score": 20},
            headers=headers,
        )
        r = auth_client.post(
            "/stats/record",
            json={"game_id": "game-3", "final_score": 30},
            headers=headers,
        )
        stats = r.get_json()["stats"]
        assert stats["average_score"] == 20.0

    def test_biggest_loser_unlocks_at_125_points(self, auth_client):
        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        r = auth_client.post(
            "/stats/record",
            json={"game_id": "game-125", "final_score": 125, "won": False},
            headers=headers,
        )
        assert r.status_code == 200
        payload = r.get_json()
        assert payload["stats"]["biggest_loser"] is True
        assert "biggest_loser" in payload["newly_unlocked"]

    def test_replay_with_varying_utc_offset_cannot_farm_calendar_badges(
        self, auth_client
    ):
        import json
        from dataclasses import replace
        from datetime import datetime
        from hearts_server import game_routes
        from hearts_server.extensions import db
        from hearts_server.models import ActiveGame

        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        # Start solo game without utc_offset_minutes (runner.utc_offset_minutes is None).
        game_id = auth_client.post("/games/start", json={}, headers=headers).json[
            "game_id"
        ]
        runner = game_routes._get_runner(game_id)
        runner._state = replace(
            runner.state, game_over=True, scores=(20, 40, 60, 100), winner_index=0
        )
        game_routes._save_to_db(game_id, runner)
        row = ActiveGame.query.filter_by(game_id=game_id).one()
        # 2025-12-31 19:00 UTC:
        #   offset=420 (UTC-7) -> 2025-12-31 12:00 (no badges)
        #   offset=-360 (UTC+6) -> 2026-01-01 01:00 (new_year + night_owl)
        #   offset=-660 (UTC+11) -> 2026-01-01 06:00 (new_year + early_bird)
        row.created_at = datetime(2025, 12, 31, 19, 0)
        db.session.commit()

        first = auth_client.post(
            "/stats/record",
            headers=headers,
            json={"game_id": game_id, "final_score": 20, "won": True, "utc_offset_minutes": 420},
        )
        assert first.status_code == 200
        first_json = first.get_json()
        assert not (
            {"night_owl", "early_bird", "new_year"}
            & set(first_json["newly_unlocked"])
        )
        assert first_json["stats"]["night_owl"] is False
        assert first_json["stats"]["early_bird"] is False
        assert first_json["stats"]["new_year"] is False
        # Resolved offset is persisted in the completion receipt.
        saved_receipt = json.loads(
            ActiveGame.query.filter_by(game_id=game_id).one().state_json
        )
        assert saved_receipt["utc_offset_minutes"] == 420

        # Replaying with offsets across [-840, 720] must never unlock additional calendar badges.
        for spoof_offset in (-840, -660, -360, 0, 720):
            replay = auth_client.post(
                "/stats/record",
                headers=headers,
                json={
                    "game_id": game_id,
                    "final_score": 20,
                    "won": True,
                    "utc_offset_minutes": spoof_offset,
                },
            )
            assert replay.status_code == 200
            replay_json = replay.get_json()
            assert replay_json["newly_unlocked"] == []
            assert replay_json["stats"]["night_owl"] is False
            assert replay_json["stats"]["early_bird"] is False
            assert replay_json["stats"]["new_year"] is False

    def test_replay_after_initial_record_without_offset_cannot_farm_calendar_badges(
        self, auth_client
    ):
        from dataclasses import replace
        from datetime import datetime
        from hearts_server import game_routes
        from hearts_server.extensions import db
        from hearts_server.models import ActiveGame

        _, token = _create_user_and_token(auth_client)
        headers = auth_headers(token)
        game_id = auth_client.post("/games/start", json={}, headers=headers).json[
            "game_id"
        ]
        runner = game_routes._get_runner(game_id)
        runner._state = replace(
            runner.state, game_over=True, scores=(20, 40, 60, 100), winner_index=0
        )
        game_routes._save_to_db(game_id, runner)
        row = ActiveGame.query.filter_by(game_id=game_id).one()
        row.created_at = datetime(2026, 1, 1, 3, 0)
        db.session.commit()

        # First record has no utc_offset_minutes -> locks receipt to None (no calendar badges).
        first = auth_client.post(
            "/stats/record",
            headers=headers,
            json={"game_id": game_id, "final_score": 20, "won": True},
        )
        assert first.status_code == 200
        assert first.get_json()["stats"]["night_owl"] is False
        assert first.get_json()["stats"]["new_year"] is False

        # Replaying with utc_offset_minutes=0 or -180 must not retroactively unlock badges.
        for spoof_offset in (0, -180, -360):
            replay = auth_client.post(
                "/stats/record",
                headers=headers,
                json={
                    "game_id": game_id,
                    "final_score": 20,
                    "won": True,
                    "utc_offset_minutes": spoof_offset,
                },
            )
            assert replay.status_code == 200
            replay_json = replay.get_json()
            assert replay_json["newly_unlocked"] == []
            assert replay_json["stats"]["night_owl"] is False
            assert replay_json["stats"]["early_bird"] is False
            assert replay_json["stats"]["new_year"] is False
