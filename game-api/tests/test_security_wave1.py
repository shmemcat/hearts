"""Regression tests for Wave 1 security, privacy, readiness caching, and HTTP client resilience."""

from dataclasses import replace
import http.client
import io
import json
from unittest.mock import Mock
import urllib.error

import pytest
from sqlalchemy import text

from hearts_server import (
    account_remote,
    create_app,
    game_accounts,
    game_routes,
    lobby_socket,
    multiplayer_socket as mp,
    schema,
)
from hearts_server.account_contracts import AccountsUnavailable
from hearts_server.extensions import db
from hearts_server.lobby import create_lobby, join_lobby, reset_store as reset_lobbies
from hearts_server.models import ActiveGame
from hearts_server.multiplayer_runner import MultiplayerRunner, SeatConfig
from tests.conftest import CALLBACK_KEY, CSRF, ORIGIN, add_profile, auth_headers


def _make_multiplayer_game(
    game_id: str = "mp-game-1",
    *,
    seats: list[SeatConfig] | None = None,
    lobby_code: str = "ABC234",
) -> MultiplayerRunner:
    if seats is None:
        seats = [
            SeatConfig("Alice", is_human=True, player_token="tok-alice", user_id=42),
            SeatConfig("Bob", is_human=True, player_token="tok-bob", user_id=43),
            SeatConfig("Carol", is_human=True, player_token="tok-carol"),
            SeatConfig("Bot 4", is_human=False),
        ]
    runner = MultiplayerRunner.new_game(seats, difficulty="easy")
    mp._runners[game_id] = runner
    mp._game_auth[game_id] = {
        idx: seat.user_id for idx, seat in enumerate(runner.seats) if seat.user_id
    }
    mp._save_to_db(game_id, runner, lobby_code=lobby_code)
    return runner


@pytest.fixture(autouse=True)
def clean_runtime_stores():
    game_routes.reset_store()
    reset_lobbies()
    mp._runners.clear()
    mp._game_auth.clear()
    mp._sid_to_game.clear()
    mp._token_to_sid.clear()
    mp._spectator_sids.clear()
    lobby_socket._sid_to_lobby.clear()
    yield
    game_routes.reset_store()
    reset_lobbies()
    mp._runners.clear()
    mp._game_auth.clear()
    mp._sid_to_game.clear()
    mp._token_to_sid.clear()
    mp._spectator_sids.clear()
    lobby_socket._sid_to_lobby.clear()


# ── C1: Solo endpoints and /game socket must never access multiplayer games ──


def test_c1_solo_rest_endpoints_reject_multiplayer_game_and_preserve_readiness(app, client):
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")
    runner = _make_multiplayer_game("mp-secret")
    before_json = ActiveGame.query.filter_by(game_id="mp-secret").one().state_json
    seat0_cards = [c.to_code() for c in runner.state.hands[0]]

    # Every solo REST endpoint must return 404 for a multiplayer game ID.
    assert client.get("/games/mp-secret").status_code == 404
    assert (
        client.post("/games/mp-secret/pass", json={"cards": seat0_cards[:3]}).status_code
        == 404
    )
    assert client.post("/games/mp-secret/play", json={"card": seat0_cards[0]}).status_code == 404
    assert client.post("/games/mp-secret/advance").status_code == 404
    assert client.post("/games/mp-secret/concede").status_code == 404

    # DB snapshot must remain completely untouched with account_links_version intact.
    after_row = ActiveGame.query.filter_by(game_id="mp-secret").one()
    assert after_row.state_json == before_json
    assert json.loads(after_row.state_json)["account_links_version"] == 1
    assert schema.schema_ready(refresh=True) is True
    assert client.get("/ready").status_code == 200


def test_c1_solo_socket_refuses_multiplayer_game_without_leaking_seat0_hand(app):
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")
    _make_multiplayer_game("mp-socket-secret")
    socketio = app.extensions["socketio"]

    sock = socketio.test_client(
        app, namespace="/game", query_string="game_id=mp-socket-secret"
    )
    assert not sock.is_connected("/game")
    assert not any(ev.get("name") == "state" for ev in sock.queue)


def test_c1_solo_save_to_db_refuses_to_overwrite_multiplayer_row(app):
    from hearts_server.ai.factory import create_strategies
    from hearts_server.game.runner import GameRunner

    add_profile(app, 42, "Alice")
    _make_multiplayer_game("mp-guard")
    pass_s, play_s = create_strategies("easy")
    solo_runner = GameRunner.new_game(pass_s, play_s)
    with pytest.raises(ValueError, match="multiplayer"):
        game_routes._save_to_db("mp-guard", solo_runner)


# ── C2: Strip host_token & other players' player_tokens; enforce account auth ──


def test_c2_host_token_never_exposed_in_to_dict_rest_or_lobby_update(app, client):
    resp = client.post("/lobbies/create", json={"host_name": "Alice"})
    assert resp.status_code == 201
    created = resp.get_json()
    code = created["code"]
    host_token = created["player_token"]
    assert host_token

    # GET /lobbies/<code> must NOT contain host_token anywhere.
    get_resp = client.get(f"/lobbies/{code}")
    assert get_resp.status_code == 200
    body = get_resp.get_json()
    assert "host_token" not in body
    assert host_token not in json.dumps(body)
    assert body["seats"][0]["host"] is True

    # lobby_update broadcast must NOT contain host_token.
    socketio = app.extensions["socketio"]
    visitor = socketio.test_client(
        app, namespace="/lobby", query_string=f"lobby_code={code}"
    )
    updates = [
        ev["args"][0]
        for ev in visitor.get_received("/lobby")
        if ev["name"] == "lobby_update"
    ]
    assert updates
    assert all("host_token" not in u and host_token not in json.dumps(u) for u in updates)
    visitor.disconnect(namespace="/lobby")


def test_c2_game_started_delivers_only_each_players_own_token(app, monkeypatch):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    lobby = create_lobby("Host")
    _, bob_token = join_lobby(lobby.code, "Bob")
    socketio = app.extensions["socketio"]

    host_sock = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}&player_token={lobby.host_token}",
    )
    bob_sock = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}&player_token={bob_token}",
    )
    spectator_sock = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}",
    )
    host_sock.get_received("/lobby")
    bob_sock.get_received("/lobby")
    spectator_sock.get_received("/lobby")

    host_sock.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")

    host_started = [
        ev["args"][0]
        for ev in host_sock.get_received("/lobby")
        if ev["name"] == "game_started"
    ]
    bob_started = [
        ev["args"][0]
        for ev in bob_sock.get_received("/lobby")
        if ev["name"] == "game_started"
    ]
    spec_started = [
        ev["args"][0]
        for ev in spectator_sock.get_received("/lobby")
        if ev["name"] == "game_started"
    ]

    assert len(host_started) == 1
    assert host_started[0]["seat_index"] == 0
    assert host_started[0]["player_token"] == lobby.host_token
    assert host_started[0]["seat_assignments"] == [
        {"seat_index": 0, "player_token": lobby.host_token}
    ]
    assert bob_token not in json.dumps(host_started[0])

    assert len(bob_started) == 1
    assert bob_started[0]["seat_index"] == 1
    assert bob_started[0]["player_token"] == bob_token
    assert bob_started[0]["seat_assignments"] == [
        {"seat_index": 1, "player_token": bob_token}
    ]
    assert lobby.host_token not in json.dumps(bob_started[0])

    assert len(spec_started) == 1
    assert spec_started[0]["seat_index"] is None
    assert spec_started[0]["player_token"] is None
    assert spec_started[0]["seat_assignments"] == []
    assert lobby.host_token not in json.dumps(spec_started[0])
    assert bob_token not in json.dumps(spec_started[0])

    host_sock.disconnect(namespace="/lobby")
    bob_sock.disconnect(namespace="/lobby")
    spectator_sock.disconnect(namespace="/lobby")


def test_c2_play_again_started_delivers_only_each_players_own_token(app, monkeypatch):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    lobby = create_lobby("Host")
    _, bob_token = join_lobby(lobby.code, "Bob")
    socketio = app.extensions["socketio"]

    host_lobby = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}&player_token={lobby.host_token}",
    )
    host_lobby.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")
    first_game_id = lobby.game_id
    runner = mp._get_runner(first_game_id)

    host_multi = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={first_game_id}&player_token={lobby.host_token}",
    )
    bob_multi = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={first_game_id}&player_token={bob_token}",
    )
    spec_multi = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={first_game_id}",
    )

    # Complete the first game so lobby returns to waiting with previous_game_id set.
    runner._state = replace(
        runner.state, game_over=True, scores=(10, 20, 40, 100), winner_index=0
    )
    mp._on_game_complete(first_game_id, runner, socketio)
    assert lobby.previous_game_id == first_game_id

    bob_multi.get_received("/multi")
    spec_multi.get_received("/multi")
    host_multi.get_received("/multi")

    # Host starts a rematch from /lobby.
    host_lobby.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")

    bob_again = [
        ev["args"][0]
        for ev in bob_multi.get_received("/multi")
        if ev["name"] == "play_again_started"
    ]
    spec_again = [
        ev["args"][0]
        for ev in spec_multi.get_received("/multi")
        if ev["name"] == "play_again_started"
    ]

    assert len(bob_again) == 1
    assert bob_again[0]["seat_index"] == 1
    assert bob_again[0]["player_token"] == bob_token
    assert bob_again[0]["seat_assignments"] == [
        {"seat_index": 1, "player_token": bob_token}
    ]
    assert lobby.host_token not in json.dumps(bob_again[0])

    assert len(spec_again) == 1
    assert spec_again[0]["seat_index"] is None
    assert spec_again[0]["player_token"] is None
    assert spec_again[0]["seat_assignments"] == []
    assert lobby.host_token not in json.dumps(spec_again[0])
    assert bob_token not in json.dumps(spec_again[0])

    host_lobby.disconnect(namespace="/lobby")
    host_multi.disconnect(namespace="/multi")
    bob_multi.disconnect(namespace="/multi")
    spec_multi.disconnect(namespace="/multi")


def test_c2_rest_concede_requires_matching_account_session_for_signed_in_seat(app, client):
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")
    runner = _make_multiplayer_game("mp-concede-auth")

    # Unauthenticated caller with Alice's token -> 401.
    resp_anon = client.post(
        "/lobbies/game/mp-concede-auth/concede",
        json={"player_token": "tok-alice"},
    )
    assert resp_anon.status_code == 401
    assert not runner.seats[0].conceded

    # Different signed-in user (Bob, 43) with Alice's token -> 403.
    resp_wrong = client.post(
        "/lobbies/game/mp-concede-auth/concede",
        json={"player_token": "tok-alice"},
        headers=auth_headers("legacy-43"),
    )
    assert resp_wrong.status_code == 403
    assert not runner.seats[0].conceded

    # Guest seat (Carol, user_id=None) can still concede with her private token.
    resp_guest = client.post(
        "/lobbies/game/mp-concede-auth/concede",
        json={"player_token": "tok-carol"},
    )
    assert resp_guest.status_code == 200
    assert resp_guest.get_json()["status"] == "conceded"
    assert runner.seats[2].conceded is True

    # Matching signed-in owner (Alice, 42) can concede her own seat.
    resp_owner = client.post(
        "/lobbies/game/mp-concede-auth/concede",
        json={"player_token": "tok-alice"},
        headers=auth_headers("legacy-42"),
    )
    assert resp_owner.status_code == 200
    assert resp_owner.get_json()["status"] == "terminated"
    assert runner.seats[0].conceded is True


def test_c2_signed_in_user_cannot_hijack_or_rebind_guest_seat_on_lobby_or_multi(app):
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Attacker")
    socketio = app.extensions["socketio"]

    # /lobby: signed-in attacker cannot connect to a guest seat (via cookie or auth_token) or another user's seat.
    lobby = create_lobby("GuestHost")
    _, alice_token = join_lobby(lobby.code, "Alice")
    lobby.seats[1].user_id = 42

    attacker_cookie_client = app.test_client()
    app.extensions["accounts"].tokens["attacker-session"] = 43
    attacker_cookie_client.set_cookie("cards_session", "attacker-session")

    attacker_cookie_on_guest = socketio.test_client(
        app,
        namespace="/lobby",
        flask_test_client=attacker_cookie_client,
        query_string=f"lobby_code={lobby.code}&player_token={lobby.host_token}",
    )
    assert not attacker_cookie_on_guest.is_connected("/lobby")
    assert lobby.seats[0].user_id is None

    attacker_on_guest = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}&player_token={lobby.host_token}&auth_token=legacy-43",
    )
    assert not attacker_on_guest.is_connected("/lobby")
    assert lobby.seats[0].user_id is None

    attacker_on_alice = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}&player_token={alice_token}&auth_token=legacy-43",
    )
    assert not attacker_on_alice.is_connected("/lobby")
    assert lobby.seats[1].user_id == 42

    # /multi: signed-in attacker cannot connect to or rebind Carol's guest seat.
    runner = _make_multiplayer_game("mp-rebind")
    attacker_multi = socketio.test_client(
        app,
        namespace="/multi",
        query_string="game_id=mp-rebind&player_token=tok-carol&auth_token=legacy-43",
    )
    assert not attacker_multi.is_connected("/multi")
    assert runner.seats[2].user_id is None
    assert 2 not in mp._game_auth.get("mp-rebind", {})

    # /multi: guest cannot connect to Alice's signed-in seat using only her token.
    guest_on_alice = socketio.test_client(
        app,
        namespace="/multi",
        query_string="game_id=mp-rebind&player_token=tok-alice",
    )
    assert not guest_on_alice.is_connected("/multi")


# ── H8: Conceded seats never read replacement bot's hand ──


def test_h8_conceded_player_cannot_reconnect_to_read_bot_hand(app, monkeypatch):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")
    runner = _make_multiplayer_game("mp-h8")
    socketio = app.extensions["socketio"]

    # Carol (guest seat 2) connects and concedes via /multi socket.
    carol = socketio.test_client(
        app,
        namespace="/multi",
        query_string="game_id=mp-h8&player_token=tok-carol",
    )
    assert carol.is_connected("/multi")
    carol.get_received("/multi")
    res = carol.emit("concede", namespace="/multi", callback=True)
    assert res == {"status": "conceded"}
    assert runner.seats[2].conceded is True
    assert runner.seats[2].player_token is None
    assert "tok-carol" not in mp._token_to_sid
    carol.disconnect(namespace="/multi")

    # Direct runner view for a conceded or bot seat must never return cards.
    assert runner.get_state_for_player(2)["my_hand"] == []
    assert runner.get_state_for_player(2)["legal_plays"] == []
    assert runner.get_state_for_player(3)["my_hand"] == []

    # Reconnecting with the old token must route to spectator with empty hand.
    reconnecting = socketio.test_client(
        app,
        namespace="/multi",
        query_string="game_id=mp-h8&player_token=tok-carol",
    )
    assert reconnecting.is_connected("/multi")
    states = [
        ev["args"][0]
        for ev in reconnecting.get_received("/multi")
        if ev["name"] == "state"
    ]
    assert len(states) == 1
    assert states[0]["my_seat"] is None
    assert states[0]["my_hand"] == []
    reconnecting.disconnect(namespace="/multi")


def test_h8_legacy_conceded_seat_with_retained_token_still_routes_to_spectator(app):
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")
    runner = _make_multiplayer_game("mp-h8-legacy")
    # Simulate a pre-fix DB snapshot where conceded=True kept its player_token.
    runner.seats[2].conceded = True
    mp._save_to_db("mp-h8-legacy", runner)
    mp._runners.clear()

    assert mp._get_runner("mp-h8-legacy").get_state_for_player(2)["my_hand"] == []

    socketio = app.extensions["socketio"]
    reconnecting = socketio.test_client(
        app,
        namespace="/multi",
        query_string="game_id=mp-h8-legacy&player_token=tok-carol",
    )
    assert reconnecting.is_connected("/multi")
    states = [
        ev["args"][0]
        for ev in reconnecting.get_received("/multi")
        if ev["name"] == "state"
    ]
    assert states[0]["my_seat"] is None
    assert states[0]["my_hand"] == []
    reconnecting.disconnect(namespace="/multi")


# ── H3: schema_ready() caching without cross-app leakage ──


def test_h3_schema_ready_caches_per_app_engine_without_leaking(app, monkeypatch):
    inspect_calls = 0
    legacy_calls = 0
    real_inspect = schema.inspect
    real_legacy = game_accounts._legacy_games

    def counted_inspect(engine):
        nonlocal inspect_calls
        inspect_calls += 1
        return real_inspect(engine)

    def counted_legacy():
        nonlocal legacy_calls
        legacy_calls += 1
        return real_legacy()

    monkeypatch.setattr(schema, "inspect", counted_inspect)
    monkeypatch.setattr(game_accounts, "_legacy_games", counted_legacy)
    schema.reset_schema_cache()

    client = app.test_client()
    assert client.get("/ready").status_code == 200
    assert inspect_calls == 1
    assert legacy_calls == 1

    # Subsequent HTTP requests hit the cache with zero reflections or JSON scans.
    assert client.get("/ready").status_code == 200
    assert client.post("/games/start", json={}).status_code == 201
    assert client.post("/games/start", json={}).status_code == 201
    assert inspect_calls == 1
    assert legacy_calls == 1

    # Explicit refresh re-checks the database.
    assert schema.schema_ready(refresh=True) is True
    assert inspect_calls == 2
    assert legacy_calls == 2

    # A separate unmigrated app with the same sqlite:// URL must NOT inherit cached readiness.
    other = create_app(
        {
            "SQLALCHEMY_DATABASE_URI": "sqlite://",
            "CARDS_PUBLIC_URL": ORIGIN,
            "GAME_ACCOUNT_TOKENS": {"hearts": CALLBACK_KEY},
        },
        accounts=app.extensions["accounts"],
    )
    try:
        assert other.test_client().get("/ready").status_code == 503
        with other.app_context():
            assert schema.schema_ready() is False
    finally:
        with other.app_context():
            db.session.remove()
            db.engine.dispose()


def test_h3_schema_ready_does_not_cache_false_before_upgrade(app):
    other = create_app(
        {
            "SQLALCHEMY_DATABASE_URI": "sqlite://",
            "CARDS_PUBLIC_URL": ORIGIN,
            "GAME_ACCOUNT_TOKENS": {"hearts": CALLBACK_KEY},
        },
        accounts=app.extensions["accounts"],
    )
    try:
        with other.app_context():
            assert schema.schema_ready() is False
            db.session.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
            db.session.commit()
            schema.upgrade_schema()
            assert schema.schema_ready() is True
    finally:
        with other.app_context():
            db.session.remove()
            db.engine.dispose()


# ── Cross-repo: http.client.HTTPException resilience in account_remote ──


@pytest.mark.parametrize(
    "error",
    [
        http.client.IncompleteRead(b'{"version":', 100),
        http.client.RemoteDisconnected("closed before response"),
        ConnectionResetError(10054, "connection reset"),
    ],
)
def test_account_remote_retries_transient_read_only_errors(app, monkeypatch, error):
    opener = Mock()
    payload = json.dumps(
        {
            "version": 1,
            "user": {
                "id": 42,
                "username": "Alice",
                "profile_icon": "cat",
                "email_verified": True,
            },
        }
    ).encode()
    opener.open.side_effect = [error, io.BytesIO(payload)]
    monkeypatch.setattr(
        account_remote.urllib.request, "build_opener", Mock(return_value=opener)
    )
    monkeypatch.setattr(account_remote.time, "sleep", Mock())

    provider = account_remote.RemoteAccounts(
        "http://accounts.invalid", "hearts-game", "r" * 40
    )
    with app.test_request_context():
        identity = provider.legacy_user("legacy-42")
    assert identity is not None
    assert identity.id == 42
    assert opener.open.call_count == 2


@pytest.mark.parametrize(
    "error",
    [
        http.client.IncompleteRead(b'{"version":', 100),
        http.client.BadStatusLine("corrupt"),
        http.client.HTTPException("truncated"),
    ],
)
def test_account_remote_converts_http_exceptions_to_accounts_unavailable(
    app, monkeypatch, error
):
    opener = Mock()
    opener.open.side_effect = error
    monkeypatch.setattr(
        account_remote.urllib.request, "build_opener", Mock(return_value=opener)
    )
    monkeypatch.setattr(account_remote.time, "sleep", Mock())

    provider = account_remote.RemoteAccounts(
        "http://accounts.invalid", "hearts-game", "r" * 40
    )
    with app.test_request_context(), pytest.raises(AccountsUnavailable):
        provider.legacy_user("legacy-42")


def test_account_remote_does_not_retry_non_read_only_operations(monkeypatch):
    opener = Mock()
    opener.open.side_effect = http.client.IncompleteRead(b"", 10)
    monkeypatch.setattr(
        account_remote.urllib.request, "build_opener", Mock(return_value=opener)
    )
    monkeypatch.setattr(account_remote.time, "sleep", Mock())

    provider = account_remote.RemoteAccounts(
        "http://accounts.invalid", "hearts-game", "r" * 40
    )
    with pytest.raises(AccountsUnavailable):
        provider._call("mutate-something", {})
    assert opener.open.call_count == 1
