"""Wave 3 hardening, query optimization, and timestamp hygiene tests."""

import json
import warnings

from sqlalchemy import event, text

from hearts_server import create_app
from hearts_server.account_access import accounts
from hearts_server.extensions import db
from hearts_server.game_accounts import deleted_user_ids, receipts
from hearts_server.game_limits import open_games
from hearts_server.models import ActiveGame, GameResult, UserStats
from hearts_server.schema import upgrade_schema
from hearts_server.time_utils import utcfromtimestamp, utcnow
from tests.conftest import AccountPeer, CALLBACK_KEY, CSRF, ORIGIN, add_profile, auth_headers


def _make_limited_app():
    peer = AccountPeer()
    app = create_app(
        {
            "TESTING": True,
            "SQLALCHEMY_DATABASE_URI": "sqlite://",
            "CARDS_PUBLIC_URL": ORIGIN,
            "RATELIMIT_ENABLED": True,
            "GAME_ACCOUNT_TOKENS": {"hearts": CALLBACK_KEY},
        },
        accounts=peer,
    )
    with app.app_context():
        db.session.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
        db.session.commit()
        upgrade_schema()
    return app


def test_http_and_socket_payload_caps_enforced(app, client):
    assert app.config["MAX_CONTENT_LENGTH"] == 64 * 1024
    assert app.extensions["socketio"].server.eio.max_http_buffer_size == 32 * 1024

    oversized = json.dumps({"player_name": "A" * (65 * 1024)})
    resp = client.post(
        "/games/start",
        data=oversized,
        content_type="application/json",
    )
    assert resp.status_code == 413


def test_rate_limits_bound_and_enforced(monkeypatch):
    monkeypatch.setenv("ADMIN_KEY", "wave3-admin-secret")
    limited_app = _make_limited_app()
    try:
        with limited_app.app_context():
            # Every game blueprint view function should declare rate-limit rules.
            for rule in limited_app.url_map.iter_rules():
                if rule.endpoint.startswith(
                    ("games.", "lobbies.", "prefs.", "stats.", "leaderboard.")
                ):
                    view = limited_app.view_functions[rule.endpoint]
                    assert getattr(view, "_cards_limits", ()), (
                        f"Missing @limiter.limit on {rule.endpoint}"
                    )

        client = limited_app.test_client()
        responses = [
            client.post(
                "/leaderboard/reset-month",
                headers={"X-Admin-Key": "wave3-admin-secret"},
            )
            for _ in range(11)
        ]
        statuses = [r.status_code for r in responses]
        assert statuses[:10] == [200] * 10
        assert statuses[10] == 429
        assert responses[10].is_json
        assert responses[10].json["code"] == "RATE_LIMITED"
        assert responses[10].json["error"]
    finally:
        with limited_app.app_context():
            db.session.remove()
            db.engine.dispose()


def test_valid_origin_accepts_all_local_suite_ports(app):
    for port in range(3000, 3020):
        for host in ("localhost", "127.0.0.1"):
            with app.test_request_context(
                "/games/start",
                method="POST",
                headers={"Origin": f"http://{host}:{port}"},
            ):
                assert accounts().valid_origin() is True

    for bad in (
        "http://localhost:2999",
        "http://localhost:3020",
        "http://127.0.0.1:3020",
        "https://evil.example",
        "null",
    ):
        with app.test_request_context(
            "/games/start",
            method="POST",
            headers={"Origin": bad},
        ):
            assert accounts().valid_origin() is False

    # Production HTTPS origins must never open localhost dev ports.
    original_url = app.config["CARDS_PUBLIC_URL"]
    try:
        app.config["CARDS_PUBLIC_URL"] = "https://cards.example"
        with app.test_request_context(
            "/games/start",
            method="POST",
            headers={"Origin": "https://cards.example"},
        ):
            assert accounts().valid_origin() is True
        for local in ("http://localhost:3000", "http://localhost:3006"):
            with app.test_request_context(
                "/games/start",
                method="POST",
                headers={"Origin": local},
            ):
                assert accounts().valid_origin() is False
    finally:
        app.config["CARDS_PUBLIC_URL"] = original_url


def test_guest_post_origin_validation(app, client):
    # Omitted Origin (non-browser/test client) stays allowed.
    assert client.post("/games/start", json={}).status_code == 201
    assert client.post("/lobbies/create", json={"host_name": "Alice"}).status_code == 201

    # Valid suite localhost ports (including Golf 3003 and Hand & Foot 3004) allowed.
    assert (
        client.post(
            "/games/start",
            json={},
            headers={"Origin": "http://localhost:3003"},
        ).status_code
        == 201
    )
    assert (
        client.post(
            "/lobbies/create",
            json={"host_name": "Bob"},
            headers={"Origin": "http://localhost:3004"},
        ).status_code
        == 201
    )

    # Disallowed Origin rejected on guest POSTs.
    for path, payload in (
        ("/games/start", {}),
        ("/lobbies/create", {"host_name": "Eve"}),
        ("/lobbies/game/nonexistent/concede", {"player_token": "tok"}),
    ):
        resp = client.post(
            path,
            json=payload,
            headers={"Origin": "https://evil.example"},
        )
        assert resp.status_code == 403
        assert resp.get_json()["code"] == "ORIGIN_INVALID"

    # Signed-in cookie requests with bad Origin still return CSRF_INVALID.
    add_profile(app, 42, "SignedUser")
    peer = app.extensions["accounts"]
    peer.tokens["sess-42"] = 42
    cookie_client = app.test_client()
    cookie_client.set_cookie("cards_session", "sess-42")
    resp = cookie_client.post(
        "/games/start",
        json={},
        headers={"Origin": "https://evil.example", "X-CSRF-Token": CSRF},
    )
    assert resp.status_code == 403
    assert resp.get_json()["code"] == "CSRF_INVALID"


def test_open_games_and_saved_games_filter_closed_rows_in_sql(app, client, monkeypatch):
    add_profile(app, 42, "Alice")
    add_profile(app, 99, "Bob")
    headers = auth_headers("legacy-42")

    # One active solo game for Alice.
    active_solo_id = client.post("/games/start", json={}, headers=headers).json["game_id"]

    # Insert closed, finished, compacted, and other-user solo rows directly in DB.
    db.session.add_all(
        [
            ActiveGame(
                game_id="compacted-solo",
                user_id=42,
                difficulty="easy",
                is_multiplayer=False,
                state_json=json.dumps(
                    {
                        "_storage_pruned": True,
                        "_closed": "completed",
                        "state": {"game_over": True, "scores": [10, 20, 30, 100]},
                    }
                ),
            ),
            ActiveGame(
                game_id="finished-solo",
                user_id=42,
                difficulty="easy",
                is_multiplayer=False,
                state_json=json.dumps({"state": {"game_over": True}}),
            ),
            ActiveGame(
                game_id="closed-mp",
                user_id=None,
                difficulty="easy",
                is_multiplayer=True,
                state_json=json.dumps(
                    {
                        "_closed": "conceded",
                        "account_links_version": 1,
                        "state": {"game_over": True},
                        "seats": [{"user_id": 42, "is_human": True, "conceded": False}],
                    }
                ),
            ),
            ActiveGame(
                game_id="other-user-solo",
                user_id=99,
                difficulty="easy",
                is_multiplayer=False,
                state_json=json.dumps({"state": {"game_over": False, "round": 1}}),
            ),
        ]
    )
    db.session.commit()

    # Spy on json.loads to prove closed/compacted/other-user rows are never loaded or parsed.
    real_loads = json.loads
    parsed_payloads = []

    def tracking_loads(raw, *args, **kwargs):
        parsed = real_loads(raw, *args, **kwargs)
        parsed_payloads.append(parsed)
        return parsed

    monkeypatch.setattr(json, "loads", tracking_loads)

    assert open_games("account:42") == 1
    assert len(parsed_payloads) == 1

    parsed_payloads.clear()
    saved_resp = client.get("/games/saved", headers=headers)
    assert saved_resp.status_code == 200
    assert len(parsed_payloads) == 1
    assert [g["id"] for g in saved_resp.json["games"]] == [active_solo_id]

    active_resp = client.get("/games/active", headers=headers)
    assert active_resp.status_code == 200
    assert active_resp.json["game_id"] == active_solo_id


def test_leaderboard_batches_deleted_account_checks(app, client, monkeypatch):
    monkeypatch.setenv("ADMIN_KEY", "wave3-admin-secret")
    for uid in range(1, 16):
        add_profile(app, uid, f"Player{uid}")
        db.session.add(
            UserStats(
                user_id=uid,
                games_played=20,
                games_won=uid,
                night_owl=True,
                early_bird=(uid % 2 == 0),
            )
        )
        db.session.add(GameResult(user_id=uid, difficulty="easy", won=True))

    deleted_ids = {2, 4, 6, 8, 10}
    for uid in deleted_ids:
        db.session.execute(
            receipts["hearts"]
            .insert()
            .values(user_id=uid, request_id=f"{uid:032x}", deleted_at=utcnow())
        )
    db.session.commit()

    assert deleted_user_ids(range(1, 16)) == deleted_ids

    deletion_queries = []

    def count_queries(conn, cursor, statement, parameters, context, executemany):
        if (
            statement.lstrip().upper().startswith("SELECT")
            and "hearts_account_deletions" in statement
        ):
            deletion_queries.append(statement)

    event.listen(db.engine, "before_cursor_execute", count_queries)
    try:
        resp = client.get("/leaderboard?category=achievements")
        assert resp.status_code == 200
        names = [entry["username"] for entry in resp.json["all_time"]]
        for uid in deleted_ids:
            assert f"Player{uid}" not in names
        assert len(names) == 10
        assert len(deletion_queries) == 1

        deletion_queries.clear()
        reset_resp = client.post(
            "/leaderboard/reset-month",
            headers={"X-Admin-Key": "wave3-admin-secret"},
        )
        assert reset_resp.status_code == 200
        assert len(deletion_queries) == 1
        for uid in deleted_ids:
            assert UserStats.query.filter_by(user_id=uid).one().monthly_star is False
    finally:
        event.remove(db.engine, "before_cursor_execute", count_queries)


def test_time_utils_are_naive_utc_without_deprecation_warnings():
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", DeprecationWarning)
        now = utcnow()
        epoch = utcfromtimestamp(0)

    assert now.tzinfo is None
    assert epoch.tzinfo is None
    assert (epoch.year, epoch.month, epoch.day, epoch.hour) == (1970, 1, 1, 0)
    assert [w for w in caught if issubclass(w.category, DeprecationWarning)] == []
