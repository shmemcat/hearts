"""Tests for live multiplayer spectator tracking, broadcasts, and privacy."""

from uuid import uuid4

from hearts_server import multiplayer_socket as mp
from hearts_server.multiplayer_runner import MultiplayerRunner, SeatConfig
from tests.conftest import CALLBACK_KEY, add_profile


def _make_game(game_id: str, seats: list[SeatConfig]) -> MultiplayerRunner:
    runner = MultiplayerRunner.new_game(seats, difficulty="easy")
    mp._runners[game_id] = runner
    mp._game_auth[game_id] = {
        i: seat.user_id for i, seat in enumerate(runner.seats) if seat.user_id
    }
    mp._save_to_db(game_id, runner)
    return runner


def _events(client, name: str):
    return [
        ev["args"][0]
        for ev in client.get_received("/multi")
        if ev["name"] == name
    ]


def _assert_no_user_id(payload):
    for user in payload["users"]:
        assert set(user.keys()) == {"name", "icon", "you"}
        assert "user_id" not in user


def test_signed_in_and_guest_spectators_dedupe_sorting_and_disconnect(
    app, monkeypatch
):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    add_profile(app, 101, "Alice", icon="cat")
    add_profile(app, 102, "Bob", icon="dragon")
    add_profile(app, 201, "Zoe", icon="owl")
    add_profile(app, 202, "maya", icon="star")

    game_id = f"spec-{uuid4().hex[:8]}"
    _make_game(
        game_id,
        [
            SeatConfig("Alice", is_human=True, player_token="tok-alice", icon="cat", user_id=101),
            SeatConfig("Bob", is_human=True, player_token="tok-bob", icon="dragon", user_id=102),
            SeatConfig("Bot 1", is_human=False, icon="robot"),
            SeatConfig("Bot 2", is_human=False, icon="robot"),
        ],
    )
    socketio = app.extensions["socketio"]

    alice = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-alice&auth_token=legacy-101",
    )
    alice_state = _events(alice, "state")[-1]
    assert alice_state["spectators"] == {"users": [], "guestCount": 0}

    # Signed-in spectator Zoe connects -> Zoe sees you=True, Alice sees you=False.
    zoe_tab1 = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&auth_token=legacy-201",
    )
    zoe_state = _events(zoe_tab1, "state")[-1]
    assert zoe_state["spectators"] == {
        "users": [{"name": "Zoe", "icon": "owl", "you": True}],
        "guestCount": 0,
    }
    _assert_no_user_id(zoe_state["spectators"])

    alice_update = _events(alice, "spectators_updated")[-1]["spectators"]
    assert alice_update == {
        "users": [{"name": "Zoe", "icon": "owl", "you": False}],
        "guestCount": 0,
    }
    _assert_no_user_id(alice_update)

    # Zoe opens a second tab -> deduplicated to a single entry.
    zoe_tab2 = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&auth_token=legacy-201",
    )
    assert _events(alice, "spectators_updated")[-1]["spectators"] == {
        "users": [{"name": "Zoe", "icon": "owl", "you": False}],
        "guestCount": 0,
    }

    # Seated player Alice opens a spectator tab -> excluded because Alice holds an active seat.
    alice_extra = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&auth_token=legacy-101",
    )
    assert _events(alice, "spectators_updated")[-1]["spectators"] == {
        "users": [{"name": "Zoe", "icon": "owl", "you": False}],
        "guestCount": 0,
    }

    # Second signed-in spectator maya + two guest spectators connect.
    maya = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&auth_token=legacy-202",
    )
    guest1 = socketio.test_client(
        app, namespace="/multi", query_string=f"game_id={game_id}"
    )
    guest2 = socketio.test_client(
        app, namespace="/multi", query_string=f"game_id={game_id}"
    )

    # Sorting: `you` first, then case-insensitive name.
    assert _events(zoe_tab1, "spectators_updated")[-1]["spectators"] == {
        "users": [
            {"name": "Zoe", "icon": "owl", "you": True},
            {"name": "maya", "icon": "star", "you": False},
        ],
        "guestCount": 2,
    }
    assert _events(maya, "spectators_updated")[-1]["spectators"] == {
        "users": [
            {"name": "maya", "icon": "star", "you": True},
            {"name": "Zoe", "icon": "owl", "you": False},
        ],
        "guestCount": 2,
    }
    alice_latest = _events(alice, "spectators_updated")[-1]["spectators"]
    assert alice_latest == {
        "users": [
            {"name": "maya", "icon": "star", "you": False},
            {"name": "Zoe", "icon": "owl", "you": False},
        ],
        "guestCount": 2,
    }
    _assert_no_user_id(alice_latest)

    # request_state also includes personalized spectators.
    zoe_tab1.emit("request_state", namespace="/multi")
    zoe_req_state = _events(zoe_tab1, "state")[-1]
    assert zoe_req_state["spectators"]["users"][0] == {
        "name": "Zoe",
        "icon": "owl",
        "you": True,
    }
    assert zoe_req_state["spectators"]["guestCount"] == 2

    # Disconnecting one of Zoe's two tabs keeps Zoe watching.
    zoe_tab2.disconnect(namespace="/multi")
    assert [
        u["name"]
        for u in _events(alice, "spectators_updated")[-1]["spectators"]["users"]
    ] == ["maya", "Zoe"]

    # Disconnecting Zoe's remaining tab and a guest broadcasts updated counts.
    zoe_tab1.disconnect(namespace="/multi")
    guest1.disconnect(namespace="/multi")
    assert _events(alice, "spectators_updated")[-1]["spectators"] == {
        "users": [{"name": "maya", "icon": "star", "you": False}],
        "guestCount": 1,
    }

    for client in (alice, alice_extra, maya, guest2):
        client.disconnect(namespace="/multi")


def test_concede_to_spectator_preserves_original_name_and_icon(app, client, monkeypatch):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    add_profile(app, 301, "Alice", icon="cat")
    add_profile(app, 302, "Bob", icon="dragon")
    add_profile(app, 303, "Carol", icon="fox")

    game_id = f"spec-concede-{uuid4().hex[:8]}"
    _make_game(
        game_id,
        [
            SeatConfig("Alice", is_human=True, player_token="tok-a", icon="cat", user_id=301),
            SeatConfig("Bob", is_human=True, player_token="tok-b", icon="dragon", user_id=302),
            SeatConfig("Carol", is_human=True, player_token="tok-c", icon="fox", user_id=303),
            SeatConfig("GuestPlayer", is_human=True, player_token="tok-g", icon="user", user_id=None),
        ],
    )
    socketio = app.extensions["socketio"]

    alice = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-a&auth_token=legacy-301",
    )
    bob = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-b&auth_token=legacy-302",
    )
    carol = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-c&auth_token=legacy-303",
    )
    guest_player = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-g",
    )
    for sock in (alice, bob, carol, guest_player):
        sock.get_received("/multi")

    # 1. Socket concede: Carol becomes spectator with original name ("Carol", not "Carol (Bot)") and icon ("fox").
    res = carol.emit("concede", namespace="/multi", callback=True)
    assert res["status"] == "conceded"

    carol_spec = _events(carol, "spectators_updated")[-1]["spectators"]
    assert carol_spec == {
        "users": [{"name": "Carol", "icon": "fox", "you": True}],
        "guestCount": 0,
    }
    _assert_no_user_id(carol_spec)

    alice_spec = _events(alice, "spectators_updated")[-1]["spectators"]
    assert alice_spec == {
        "users": [{"name": "Carol", "icon": "fox", "you": False}],
        "guestCount": 0,
    }

    # 2. REST concede: Bob becomes spectator with original name ("Bob") and icon ("dragon").
    bob.get_received("/multi")
    alice.get_received("/multi")
    resp = client.post(
        f"/lobbies/game/{game_id}/concede",
        json={"player_token": "tok-b"},
        headers={"Authorization": "Bearer legacy-302"},
    )
    assert resp.status_code == 200
    assert resp.get_json()["status"] == "conceded"

    bob_spec = _events(bob, "spectators_updated")[-1]["spectators"]
    assert bob_spec == {
        "users": [
            {"name": "Bob", "icon": "dragon", "you": True},
            {"name": "Carol", "icon": "fox", "you": False},
        ],
        "guestCount": 0,
    }
    alice_after_rest = _events(alice, "spectators_updated")[-1]["spectators"]
    assert alice_after_rest == {
        "users": [
            {"name": "Bob", "icon": "dragon", "you": False},
            {"name": "Carol", "icon": "fox", "you": False},
        ],
        "guestCount": 0,
    }

    for sock in (alice, bob, carol, guest_player):
        sock.disconnect(namespace="/multi")


def test_guest_concede_increments_guest_spectator_count(app, monkeypatch):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    add_profile(app, 311, "Alice", icon="cat")
    add_profile(app, 312, "Bob", icon="dragon")

    game_id = f"spec-guest-concede-{uuid4().hex[:8]}"
    _make_game(
        game_id,
        [
            SeatConfig("Alice", is_human=True, player_token="tok-a", icon="cat", user_id=311),
            SeatConfig("Bob", is_human=True, player_token="tok-b", icon="dragon", user_id=312),
            SeatConfig("GuestPlayer", is_human=True, player_token="tok-g", icon="user", user_id=None),
            SeatConfig("Bot 1", is_human=False, icon="robot"),
        ],
    )
    socketio = app.extensions["socketio"]

    alice = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-a&auth_token=legacy-311",
    )
    bob = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-b&auth_token=legacy-312",
    )
    guest_player = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-g",
    )
    for sock in (alice, bob, guest_player):
        sock.get_received("/multi")

    res = guest_player.emit("concede", namespace="/multi", callback=True)
    assert res["status"] == "conceded"
    assert _events(alice, "spectators_updated")[-1]["spectators"] == {
        "users": [],
        "guestCount": 1,
    }
    assert _events(guest_player, "spectators_updated")[-1]["spectators"] == {
        "users": [],
        "guestCount": 1,
    }

    for sock in (alice, bob, guest_player):
        sock.disconnect(namespace="/multi")


def test_account_deletion_removes_spectator_and_broadcasts_update(
    app, client, monkeypatch
):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    add_profile(app, 401, "Alice", icon="cat")
    add_profile(app, 402, "Bob", icon="dragon")
    add_profile(app, 403, "Watcher", icon="owl")

    game_id = f"spec-del-{uuid4().hex[:8]}"
    _make_game(
        game_id,
        [
            SeatConfig("Alice", is_human=True, player_token="tok-a", icon="cat", user_id=401),
            SeatConfig("Bob", is_human=True, player_token="tok-b", icon="dragon", user_id=402),
            SeatConfig("Bot 1", is_human=False, icon="robot"),
            SeatConfig("Bot 2", is_human=False, icon="robot"),
        ],
    )
    socketio = app.extensions["socketio"]

    alice = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token=tok-a&auth_token=legacy-401",
    )
    watcher = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&auth_token=legacy-403",
    )
    assert _events(alice, "spectators_updated")[-1]["spectators"] == {
        "users": [{"name": "Watcher", "icon": "owl", "you": False}],
        "guestCount": 0,
    }
    alice.get_received("/multi")

    resp = client.post(
        "/_internal/games/v1/hearts/delete-user",
        json={"user_id": 403, "request_id": uuid4().hex},
        headers={
            "Authorization": f"Bearer {CALLBACK_KEY}",
            "X-Cards-Service": "accounts",
        },
    )
    assert resp.status_code == 200
    assert resp.get_json()["deleted"] is True

    updates = _events(alice, "spectators_updated")
    assert updates
    assert updates[-1]["spectators"] == {"users": [], "guestCount": 0}

    alice.disconnect(namespace="/multi")
    if watcher.is_connected("/multi"):
        watcher.disconnect(namespace="/multi")
