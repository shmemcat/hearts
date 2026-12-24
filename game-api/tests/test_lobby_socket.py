"""Lobby reconnects must restore ownership and safely retire old connections."""

from urllib.parse import urlencode

import pytest

from hearts_server.lobby import create_lobby, get_lobby, join_lobby, reset_store


class DisconnectTimer:
    def __init__(self, delay, callback):
        self.delay = delay
        self.callback = callback
        self.cancelled = False
        self.started = False

    def start(self):
        self.started = True
        return self

    def cancel(self):
        self.cancelled = True

    def fire(self):
        if not self.cancelled:
            self.callback(self)


@pytest.fixture
def lobby_sockets(monkeypatch, default_test_app):
    from hearts_server import lobby_socket

    app = default_test_app
    socketio = app.extensions["socketio"]
    clients = []
    timers = []
    monkeypatch.setitem(app.config, "TESTING", True)

    def create_timer(seconds, callback):
        timer = DisconnectTimer(seconds, callback)
        timers.append(timer)
        return timer

    monkeypatch.setattr(lobby_socket, "_create_timer", create_timer)

    def connect(lobby, token=None, *, use_auth=False, query=None):
        identity = {"lobby_code": lobby.code}
        if token:
            identity["player_token"] = token
        client = socketio.test_client(
            app,
            namespace="/lobby",
            query_string=urlencode(query or ({} if use_auth else identity)),
            auth=identity if use_auth else None,
        )
        clients.append(client)
        return client

    # Direct lobby helpers must use the same application as socket requests.
    with app.app_context():
        reset_store()
        lobby_socket.cancel_all_lobby_timers()
        lobby_socket._sid_to_lobby.clear()
        yield connect, timers

        for client in clients:
            if client.is_connected("/lobby"):
                client.disconnect(namespace="/lobby")
        lobby_socket.cancel_all_lobby_timers()
        reset_store()
        lobby_socket._sid_to_lobby.clear()


def received(client, name):
    return [
        event["args"][0]
        for event in client.get_received("/lobby")
        if event["name"] == name
    ]


@pytest.mark.parametrize("use_auth", [False, True])
def test_returning_host_is_confirmed_and_can_close(lobby_sockets, use_auth):
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    first = connect(lobby, lobby.host_token, use_auth=use_auth)
    first.disconnect(namespace="/lobby")
    assert len(timers) == 1 and timers[0].delay == 120 and not timers[0].cancelled

    returning = connect(lobby, lobby.host_token, use_auth=use_auth)
    assert timers[0].cancelled
    assert received(returning, "lobby_session") == [
        {"player_token": lobby.host_token, "seat_index": 0}
    ]
    returning.emit("close_lobby", namespace="/lobby")
    assert received(returning, "lobby_closed") == [{}]
    assert get_lobby(lobby.code) is None


def test_namespace_auth_overrides_stale_transport_query(lobby_sockets):
    connect, _ = lobby_sockets
    old_lobby = create_lobby("Previous host")
    lobby = create_lobby("Returning host")
    returning = connect(
        lobby,
        lobby.host_token,
        use_auth=True,
        query={"lobby_code": old_lobby.code, "player_token": old_lobby.host_token},
    )
    assert received(returning, "lobby_session") == [
        {"player_token": lobby.host_token, "seat_index": 0}
    ]
    returning.emit("close_lobby", namespace="/lobby")
    assert received(returning, "lobby_closed") == [{}]
    assert get_lobby(lobby.code) is None
    assert get_lobby(old_lobby.code) is old_lobby


def test_returning_guest_is_confirmed_but_cannot_close(lobby_sockets):
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    seat, token = join_lobby(lobby.code, "Guest")
    guest = connect(lobby, token)
    assert received(guest, "lobby_session") == [
        {"player_token": token, "seat_index": seat}
    ]
    guest.emit("close_lobby", namespace="/lobby")
    assert received(guest, "error") == [
        {"message": "Only the host can close the lobby"}
    ]
    assert get_lobby(lobby.code) is lobby


def test_invalid_saved_token_is_confirmed_as_visitor(lobby_sockets):
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    visitor = connect(lobby, "expired-token")
    assert received(visitor, "lobby_session") == [
        {"player_token": None, "seat_index": None}
    ]
    visitor.emit("close_lobby", namespace="/lobby")
    assert received(visitor, "error") == [{"message": "You are not in this lobby"}]
    assert get_lobby(lobby.code) is lobby


def test_disconnected_host_stays_in_lobby_for_an_unlimited_wait(lobby_sockets):
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    _, guest_token = join_lobby(lobby.code, "Guest")
    host = connect(lobby, lobby.host_token)
    guest = connect(lobby, guest_token)
    host.disconnect(namespace="/lobby")
    lobby.last_activity -= 30 * 86400
    assert get_lobby(lobby.code) is lobby
    assert lobby.seats[0] is not None and not lobby._disconnect_timers
    returning = connect(lobby, lobby.host_token)
    assert timers[0].cancelled
    returning.emit("leave", namespace="/lobby")
    assert lobby.host_token == guest_token
    guest.emit("close_lobby", namespace="/lobby")
    assert received(guest, "lobby_closed") == [{}]


@pytest.mark.parametrize("departure", ["leave", "disconnect"])
def test_next_arrival_receives_host_controls_after_departure(lobby_sockets, departure):
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    _, first_token = join_lobby(lobby.code, "First", seat_preference=3)
    _, later_token = join_lobby(lobby.code, "Later", seat_preference=1)
    host = connect(lobby, lobby.host_token)
    first = connect(lobby, first_token)
    later = connect(lobby, later_token)
    first.get_received("/lobby")
    later.get_received("/lobby")

    if departure == "leave":
        host.emit("leave", namespace="/lobby")
    else:
        host.disconnect(namespace="/lobby")
        assert lobby.host_token != first_token
        host = connect(lobby, lobby.host_token)
        host.emit("leave", namespace="/lobby")

    first_update = received(first, "lobby_update")[-1]
    later_update = received(later, "lobby_update")[-1]
    assert "host_token" not in first_update
    assert "host_token" not in later_update
    assert [s["index"] for s in first_update["seats"] if s.get("host")] == [3]
    assert [s["index"] for s in later_update["seats"] if s.get("host")] == [3]
    later.emit("close_lobby", namespace="/lobby")
    assert received(later, "error") == [
        {"message": "Only the host can close the lobby"}
    ]
    first.emit("close_lobby", namespace="/lobby")
    assert received(first, "lobby_closed") == [{}]


def test_disconnection_does_not_remove_reconnected_host(lobby_sockets):
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    host = connect(lobby, lobby.host_token)
    host.disconnect(namespace="/lobby")
    returning = connect(lobby, lobby.host_token)

    # Even if a cancelled timer callback invokes concurrently, it belongs to the previous connection.
    assert len(timers) == 1 and timers[0].cancelled
    timers[0].callback(timers[0])

    assert lobby.seats[0] is not None
    assert lobby.host_token in lobby.player_tokens
    returning.emit("close_lobby", namespace="/lobby")
    assert received(returning, "lobby_closed") == [{}]


def test_superseded_connection_does_not_start_disconnect_timer(lobby_sockets):
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    old = connect(lobby, lobby.host_token)
    current = connect(lobby, lobby.host_token)

    old.disconnect(namespace="/lobby")

    assert not timers
    current.emit("close_lobby", namespace="/lobby")
    assert received(current, "lobby_closed") == [{}]


def test_last_host_can_lock_their_phone_and_return_to_the_same_lobby(lobby_sockets):
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    host = connect(lobby, lobby.host_token)
    host.disconnect(namespace="/lobby")
    assert len(timers) == 1 and not timers[0].cancelled
    returning = connect(lobby, lobby.host_token)
    assert timers[0].cancelled
    assert received(returning, "lobby_session") == [
        dict(player_token=lobby.host_token, seat_index=0)
    ]
    assert lobby.status == "waiting"


def test_offline_guest_becomes_host_until_their_own_explicit_departure(lobby_sockets):
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    _, guest_token = join_lobby(lobby.code, "Guest")
    host = connect(lobby, lobby.host_token)
    guest = connect(lobby, guest_token)
    observer = connect(lobby)
    guest.disconnect(namespace="/lobby")
    host.emit("leave", namespace="/lobby")
    assert lobby.host_token == guest_token and lobby.status == "waiting"
    assert not lobby._disconnect_timers
    guest = connect(lobby, guest_token)
    assert timers[0].cancelled
    guest.emit("leave", namespace="/lobby")
    assert lobby.status == "finished"
    assert received(observer, "lobby_closed") == [{}]


def test_returning_host_can_start_with_the_same_saved_membership(
    lobby_sockets, monkeypatch
):
    from hearts_server import lobby_socket

    games = []
    monkeypatch.setattr(
        lobby_socket, "create_multiplayer_game", lambda *args: games.append(args)
    )
    connect, timers = lobby_sockets
    lobby = create_lobby("Host")
    host = connect(lobby, lobby.host_token)
    host.disconnect(namespace="/lobby")
    returning = connect(lobby, lobby.host_token)

    returning.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")

    assert lobby.status == "playing"
    assert lobby.seats[0].player_token == lobby.host_token
    assert len(games) == 1
    assert received(returning, "game_started")[0]["seat_assignments"] == [
        {"seat_index": 0, "player_token": lobby.host_token}
    ]


def test_returning_member_receives_game_start_missed_while_asleep(
    lobby_sockets, monkeypatch
):
    from hearts_server import lobby_socket

    monkeypatch.setattr(lobby_socket, "create_multiplayer_game", lambda *args: None)
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    _, token = join_lobby(lobby.code, "Sleeping friend")
    host = connect(lobby, lobby.host_token)
    friend = connect(lobby, token)
    friend.disconnect(namespace="/lobby")
    host.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")
    friend = connect(lobby, token)
    event = received(friend, "game_started")[0]
    assert event["game_id"] == lobby.game_id
    assert event["seat_assignments"] == [dict(seat_index=1, player_token=token)]


def test_started_invite_opens_spectator_without_assigning_a_seat(lobby_sockets, monkeypatch):
    from hearts_server import lobby_socket

    monkeypatch.setattr(lobby_socket, "create_multiplayer_game", lambda *args: None)
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    host = connect(lobby, lobby.host_token)
    host.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")
    tokens = dict(lobby.player_tokens)
    spectator = connect(lobby)
    events = spectator.get_received("/lobby")
    start = next(e["args"][0] for e in events if e["name"] == "game_started")
    assert start["game_id"] == lobby.game_id
    assert start["seat_assignments"] == []
    assert next(e["args"][0] for e in events if e["name"] == "lobby_session")["player_token"] is None
    assert lobby.player_tokens == tokens
    assert lobby.host_token not in str(start)


def test_join_rejects_already_seated_socket_without_orphaning_first_seat(lobby_sockets):
    from hearts_server import lobby_socket

    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    host = connect(lobby, lobby.host_token)
    visitor = connect(lobby)
    host.get_received("/lobby")
    visitor.get_received("/lobby")

    # Host cannot allocate a second seat on its already-seated socket.
    host.emit(
        "join",
        {"name": "HostClone", "seat_preference": 2},
        namespace="/lobby",
    )
    assert received(host, "error") == [{"message": "Already seated in this lobby"}]
    assert lobby.seats[2] is None
    assert len(lobby.player_tokens) == 1

    # Visitor claims seat 1, then rapidly tries to claim seat 2 on the same socket.
    visitor.emit("join", {"name": "Alice", "seat_preference": 1}, namespace="/lobby")
    acks = received(visitor, "join_ack")
    assert len(acks) == 1
    assert acks[0]["seat_index"] == 1
    first_token = acks[0]["player_token"]
    assert lobby.seats[1] is not None and lobby.seats[1].player_token == first_token
    assert len(lobby.player_tokens) == 2

    visitor.emit("join", {"name": "Alice", "seat_preference": 2}, namespace="/lobby")
    assert received(visitor, "error") == [{"message": "Already seated in this lobby"}]
    assert lobby.seats[2] is None
    assert lobby.seats[1] is not None and lobby.seats[1].player_token == first_token
    assert len(lobby.player_tokens) == 2
    assert any(
        code == lobby.code and token == first_token
        for code, token in lobby_socket._sid_to_lobby.values()
    )

    # Leaving frees seat 1 cleanly with zero orphaned seats.
    visitor.emit("leave", namespace="/lobby")
    assert lobby.seats[1] is None
    assert first_token not in lobby.player_tokens
    assert list(lobby.player_tokens.keys()) == [lobby.host_token]


@pytest.mark.parametrize(
    "payload,expected_error",
    [
        ("not-a-dict", "Name is required"),
        ({"name": 123}, "Name is required"),
        ({"name": ["Alice"]}, "Name is required"),
        ({"name": "   "}, "Name is required"),
        ({"name": "Alice", "icon": 123}, "Invalid icon"),
        ({"name": "Alice", "icon": {"kind": "star"}}, "Invalid icon"),
        ({"name": "Alice", "seat_preference": True}, "Invalid seat number"),
        ({"name": "Alice", "seat_preference": False}, "Invalid seat number"),
        ({"name": "Alice", "seat_preference": "2"}, "Invalid seat number"),
        ({"name": "Alice", "seat_preference": 1.5}, "Invalid seat number"),
        ({"name": "Alice", "seat_preference": -1}, "Invalid seat number"),
        ({"name": "Alice", "seat_preference": 4}, "Invalid seat number"),
        ({"name": "Alice", "seat_preference": 0}, "Seat is already taken"),
    ],
)
def test_join_validates_name_icon_and_seat_preference_types(
    lobby_sockets, payload, expected_error
):
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    visitor = connect(lobby)
    visitor.get_received("/lobby")

    visitor.emit("join", payload, namespace="/lobby")
    assert received(visitor, "error") == [{"message": expected_error}]
    assert len(lobby.player_tokens) == 1

    # Valid join with icon=None and strict int seat_preference still works.
    visitor.emit(
        "join",
        {"name": "Alice", "icon": None, "seat_preference": 2},
        namespace="/lobby",
    )
    acks = received(visitor, "join_ack")
    assert len(acks) == 1
    assert acks[0]["seat_index"] == 2
    assert lobby.seats[2].icon == "user"


def test_connecting_to_closed_or_missing_lobby_refuses_with_lobby_not_found_code(
    lobby_sockets, default_test_app, monkeypatch
):
    from socketio import packet as sio_packet

    connect, _ = lobby_sockets
    socketio = default_test_app.extensions["socketio"]
    lobby = create_lobby("Host")
    _, guest_token = join_lobby(lobby.code, "Guest")
    host = connect(lobby, lobby.host_token)
    host.emit("close_lobby", namespace="/lobby")
    assert get_lobby(lobby.code) is None

    sent_packets = []
    original_packet_class = socketio.server.packet_class

    def capture_packet(*args, **kwargs):
        pkt = original_packet_class(*args, **kwargs)
        sent_packets.append(pkt)
        return pkt

    monkeypatch.setattr(socketio.server, "packet_class", capture_packet)

    guest = connect(lobby, guest_token, use_auth=True)
    assert not guest.is_connected("/lobby")
    connect_errors = [
        pkt
        for pkt in sent_packets
        if pkt.packet_type == sio_packet.CONNECT_ERROR and pkt.namespace == "/lobby"
    ]
    assert len(connect_errors) == 1
    assert connect_errors[0].data == {
        "message": "Lobby not found",
        "data": {"code": "LOBBY_NOT_FOUND"},
    }


def test_visitor_can_join_empty_seat_zero_after_host_migration(lobby_sockets):
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    _, alice_token = join_lobby(lobby.code, "Alice", seat_preference=1)
    host = connect(lobby, lobby.host_token)
    alice = connect(lobby, alice_token)
    visitor = connect(lobby)
    alice.get_received("/lobby")
    visitor.get_received("/lobby")

    # Original host leaves -> seat 0 becomes empty and Alice becomes host.
    host.emit("leave", namespace="/lobby")
    assert lobby.seats[0] is None
    assert lobby.host_token == alice_token

    # Visitor explicitly selects empty seat 0.
    visitor.emit("join", {"name": "Bob", "seat_preference": 0}, namespace="/lobby")
    acks = received(visitor, "join_ack")
    assert len(acks) == 1
    assert acks[0]["seat_index"] == 0
    assert lobby.seats[0] is not None
    assert lobby.seats[0].name == "Bob"
    assert lobby.host_token == alice_token


def test_socket_auto_assign_fills_empty_seat_zero_when_seats_1_to_3_full(lobby_sockets):
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    join_lobby(lobby.code, "A", seat_preference=1)
    join_lobby(lobby.code, "B", seat_preference=2)
    join_lobby(lobby.code, "C", seat_preference=3)
    host = connect(lobby, lobby.host_token)
    visitor = connect(lobby)
    visitor.get_received("/lobby")

    host.emit("leave", namespace="/lobby")
    assert lobby.seats[0] is None

    visitor.emit("join", {"name": "D"}, namespace="/lobby")
    acks = received(visitor, "join_ack")
    assert len(acks) == 1
    assert acks[0]["seat_index"] == 0
    assert lobby.seats[0] is not None
    assert lobby.seats[0].name == "D"


def test_leave_while_playing_emits_error_and_preserves_lobby_state(
    lobby_sockets, monkeypatch
):
    from hearts_server import lobby_socket

    monkeypatch.setattr(lobby_socket, "create_multiplayer_game", lambda *args: None)
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    _, guest_token = join_lobby(lobby.code, "Guest")
    host_token = lobby.host_token
    host = connect(lobby, host_token)
    guest = connect(lobby, guest_token)
    host.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")
    assert lobby.status == "playing"
    host.get_received("/lobby")
    guest.get_received("/lobby")

    ack = guest.emit("leave", namespace="/lobby", callback=True)
    assert ack == {"ok": False, "error": "Game has already started"}
    assert received(guest, "error") == [{"message": "Game has already started"}]

    host_ack = host.emit("leave", namespace="/lobby", callback=True)
    assert host_ack == {"ok": False, "error": "Game has already started"}
    host_events = host.get_received("/lobby")
    assert [e["args"][0] for e in host_events if e["name"] == "error"] == [
        {"message": "Game has already started"}
    ]
    assert not any(
        e["name"] in ("lobby_update", "lobby_closed") for e in host_events
    )

    assert lobby.status == "playing"
    assert lobby.host_token == host_token
    assert lobby.player_tokens == {host_token: 0, guest_token: 1}
    assert lobby.seats[0] is not None and lobby.seats[0].player_token == host_token
    assert lobby.seats[1] is not None and lobby.seats[1].player_token == guest_token


def test_start_game_from_second_socket_after_sole_host_leaves_post_game_lobby_emits_error(
    lobby_sockets, monkeypatch
):
    from hearts_server import lobby_socket

    games = []
    monkeypatch.setattr(
        lobby_socket, "create_multiplayer_game", lambda *args: games.append(args)
    )
    connect, _ = lobby_sockets
    lobby = create_lobby("Host")
    lobby.previous_game_id = "prev-game-123"
    host_token = lobby.host_token

    host1 = connect(lobby, host_token)
    host2 = connect(lobby, host_token)
    host1.get_received("/lobby")
    host2.get_received("/lobby")

    # Sole host leaves on socket 1 -> lobby finishes, player_tokens is emptied, host_token remains set.
    host1.emit("leave", namespace="/lobby")
    assert lobby.status == "finished"
    assert host_token not in lobby.player_tokens
    assert received(host2, "lobby_closed") == [{}]

    # Socket 2 still mapped to (code, host_token) emits start_game -> emits error cleanly instead of KeyError.
    host2.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")
    assert received(host2, "error") == [{"message": "Lobby is no longer waiting"}]
    assert lobby.status == "finished"
    assert not games

    # Also guard if lobby is waiting while host_token is no longer seated in player_tokens.
    lobby.status = "waiting"
    host2.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")
    assert received(host2, "error") == [{"message": "Not seated in this lobby"}]
    assert not games
