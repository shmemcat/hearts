"""Threading runtime, GameGate, cancelable timers, and session cleanup tests."""

import importlib.util
from pathlib import Path
import threading

from hearts_server import create_app, lobby, lobby_socket
from hearts_server.extensions import db
from hearts_server.game_accounts import GameGate, resume_cleaned_games
from hearts_server.schema import upgrade_schema
from sqlalchemy import text
from tests.conftest import AccountPeer, CALLBACK_KEY, ORIGIN


def test_gunicorn_conf_and_socketio_use_gthread_and_threading(app, monkeypatch):
    conf_path = Path(__file__).resolve().parents[1] / "gunicorn_conf.py"
    monkeypatch.delenv("GUNICORN_THREADS", raising=False)
    spec = importlib.util.spec_from_file_location("hearts_gunicorn_conf", conf_path)
    conf = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(conf)

    assert conf.worker_class == "gthread"
    assert conf.workers == 1
    assert conf.threads == 128
    assert app.config["MAX_SOCKET_CONNECTIONS"] == 96
    assert conf.threads - app.config["MAX_SOCKET_CONNECTIONS"] >= 32
    assert app.extensions["socketio"].async_mode == "threading"

    monkeypatch.setenv("GUNICORN_THREADS", "160")
    spec_override = importlib.util.spec_from_file_location(
        "hearts_gunicorn_conf_override", conf_path
    )
    conf_override = importlib.util.module_from_spec(spec_override)
    spec_override.loader.exec_module(conf_override)
    assert conf_override.threads == 160


def test_game_gate_reentrancy_mutual_exclusion_and_outside_gate():
    gate = GameGate()
    assert gate.owner is None
    assert gate.outside_gate() is True

    entered_outer = threading.Event()
    other_thread_saw_outside = []
    other_thread_acquired = threading.Event()

    def worker():
        entered_outer.wait(timeout=2)
        # Another thread does not hold the gate even while main thread holds it.
        other_thread_saw_outside.append((gate.outside_gate(), gate.owner is None))
        with gate:
            assert gate.owner == threading.get_ident()
            assert gate.outside_gate() is False
            other_thread_acquired.set()

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()

    with gate:
        assert gate.owner == threading.get_ident()
        assert gate.depth == 1
        assert gate.outside_gate() is False
        with gate:
            assert gate.owner == threading.get_ident()
            assert gate.depth == 2
            assert gate.outside_gate() is False
            entered_outer.set()
            assert not other_thread_acquired.wait(timeout=0.05)
        # Still held after inner exit
        assert gate.owner == threading.get_ident()
        assert gate.depth == 1
        assert not other_thread_acquired.wait(timeout=0.05)

    assert other_thread_acquired.wait(timeout=2)
    thread.join(timeout=2)
    assert other_thread_saw_outside == [(True, True)]
    assert gate.owner is None
    assert gate.depth == 0
    assert gate.outside_gate() is True


def test_real_cancelable_lobby_timer_acquires_gate_and_removes_session(app, monkeypatch):
    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()
    monkeypatch.setattr(lobby_socket, "LOBBY_RECONNECT_SECONDS", 0.02)

    lob = lobby.create_lobby("Alice", num_ai=0)
    gate = app.extensions["game_account_gate"]
    socketio = app.extensions["socketio"]

    removed_threads = []
    real_remove = db.session.remove
    timer_done = threading.Event()

    def tracking_remove():
        removed_threads.append(threading.get_ident())
        real_remove()
        if threading.get_ident() != main_ident:
            timer_done.set()

    main_ident = threading.get_ident()
    monkeypatch.setattr(db.session, "remove", tracking_remove)

    try:
        # Hold GameGate briefly so the timer thread must wait for the gate before mutating.
        with gate:
            lobby_socket.schedule_lobby_disconnect(lob, lob.host_token, socketio, app)
            assert not timer_done.wait(timeout=0.05)
            # Lobby must still be intact while we hold the gate.
            assert lobby.get_lobby(lob.code) is lob

        assert timer_done.wait(timeout=2)
        assert lobby.get_lobby(lob.code) is None
        assert any(tid != main_ident for tid in removed_threads)
    finally:
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_cancelled_timer_race_cleans_up_session_and_is_noop(app, monkeypatch):
    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    lob = lobby.create_lobby("Alice", num_ai=0)
    socketio = app.extensions["socketio"]

    removed = []
    real_remove = db.session.remove
    monkeypatch.setattr(
        db.session, "remove", lambda: (removed.append(True), real_remove())
    )

    try:
        lobby_socket.schedule_lobby_disconnect(lob, lob.host_token, socketio, app)
        timer = lobby_socket._lobby_departures[(lob.code, lob.host_token)]
        lobby_socket.cancel_lobby_departure(lob.code, lob.host_token)
        assert timer.cancelled is True

        # Simulate a TOCTOU race where the timer callback had already started running.
        timer.callback(timer)
        assert lobby.get_lobby(lob.code) is lob
        assert len(removed) >= 1
    finally:
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_storage_cleanup_daemon_thread_cleans_session_and_stops(
    monkeypatch, tmp_path
):
    from hearts_server import storage_cleanup

    ran = threading.Event()
    removed = threading.Event()
    real_remove = db.session.remove

    def fake_cleanup(now=None, *, limit=200, multiplayer_only=False):
        ran.set()
        return {"games_compacted": 0}

    def tracking_remove():
        real_remove()
        if ran.is_set():
            removed.set()

    monkeypatch.setattr(storage_cleanup, "cleanup_closed_games", fake_cleanup)
    monkeypatch.setattr(storage_cleanup, "CLEANUP_INTERVAL_SECONDS", 0.02)
    monkeypatch.setattr(db.session, "remove", tracking_remove)

    bg_app = create_app(
        {
            "TESTING": True,
            "START_STORAGE_CLEANUP": True,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{tmp_path / 'storage_cleanup.sqlite'}",
            "CARDS_PUBLIC_URL": ORIGIN,
            "RATELIMIT_ENABLED": False,
            "GAME_ACCOUNT_TOKENS": {"hearts": CALLBACK_KEY},
        },
        accounts=AccountPeer(),
    )
    thread = bg_app.extensions["storage_cleanup_thread"]
    try:
        with bg_app.app_context():
            db.session.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
            db.session.commit()
            upgrade_schema()

        assert thread.daemon is True
        assert ran.wait(timeout=2)
        assert removed.wait(timeout=2)

        bg_app.extensions["storage_cleanup_stop"].set()
        thread.join(timeout=2)
        assert not thread.is_alive()
    finally:
        bg_app.extensions["storage_cleanup_stop"].set()
        thread.join(timeout=2)
        with bg_app.app_context():
            db.session.remove()
            db.engine.dispose()


def test_resume_cleaned_games_removes_session_in_finally(app, monkeypatch):
    from hearts_server import multiplayer_socket as mp

    removed = []
    real_remove = db.session.remove
    monkeypatch.setattr(
        db.session, "remove", lambda: (removed.append(True), real_remove())
    )
    mp._runners["bad-game"] = object()
    try:
        try:
            resume_cleaned_games(app, {"bad-game"})
        except AttributeError:
            pass
        assert len(removed) >= 1
    finally:
        mp._runners.pop("bad-game", None)


def test_socket_connection_cap_enforced_across_namespaces_and_released(app):
    from hearts_server import game_socket, multiplayer_socket as mp
    from hearts_server.multiplayer_runner import MultiplayerRunner, SeatConfig
    from socketio.exceptions import ConnectionRefusedError as SocketConnectionRefused

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()
    game_socket._sid_to_game_id.clear()
    game_socket._sid_to_icon.clear()
    mp._sid_to_game.clear()

    app.config["MAX_SOCKET_CONNECTIONS"] = 2
    socketio = app.extensions["socketio"]
    active_sids = app.extensions["active_socket_sids"]
    active_sids.clear()

    http_client = app.test_client()
    solo_id = http_client.post("/games/start", json={"difficulty": "easy"}).json[
        "game_id"
    ]
    lob = lobby.create_lobby("Alice", num_ai=0)
    runner = MultiplayerRunner.new_game(
        [
            SeatConfig("Alice", True, "seat-token"),
            SeatConfig("Bot 1", False),
            SeatConfig("Bot 2", False),
            SeatConfig("Bot 3", False),
        ]
    )
    mp._runners["cap-multi"] = runner
    mp._save_to_db("cap-multi", runner)

    c1 = c2 = c3 = c4 = None
    try:
        # Rejected connects must never leak active slots.
        bad_game = socketio.test_client(app, namespace="/game")
        assert not bad_game.is_connected("/game")
        assert len(active_sids) == 0

        try:
            bad_lobby = socketio.test_client(
                app, namespace="/lobby", query_string="lobby_code=NOPE99"
            )
            assert not bad_lobby.is_connected("/lobby")
        except SocketConnectionRefused:
            pass
        assert len(active_sids) == 0

        c1 = socketio.test_client(
            app, namespace="/game", query_string=f"game_id={solo_id}"
        )
        assert c1.is_connected("/game")
        assert len(active_sids) == 1

        c2 = socketio.test_client(
            app, namespace="/lobby", query_string=f"lobby_code={lob.code}"
        )
        assert c2.is_connected("/lobby")
        assert len(active_sids) == 2

        # 3rd connect across /multi must be rejected with "Server busy, please retry".
        refused_reason = None
        try:
            c3 = socketio.test_client(
                app, namespace="/multi", query_string="game_id=cap-multi"
            )
            assert not c3.is_connected("/multi")
        except SocketConnectionRefused as exc:
            refused_reason = str(exc)
        if refused_reason is not None:
            assert "Server busy, please retry" in refused_reason
        assert len(active_sids) == 2

        # Disconnecting frees a slot immediately.
        c1.disconnect(namespace="/game")
        c1 = None
        assert len(active_sids) == 1

        c4 = socketio.test_client(
            app, namespace="/multi", query_string="game_id=cap-multi"
        )
        assert c4.is_connected("/multi")
        assert len(active_sids) == 2
    finally:
        for client_obj, ns in ((c1, "/game"), (c2, "/lobby"), (c3, "/multi"), (c4, "/multi")):
            if client_obj is not None and client_obj.is_connected(ns):
                client_obj.disconnect(namespace=ns)
        assert len(active_sids) == 0
        mp._runners.pop("cap-multi", None)
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_game_and_multi_connect_run_once_without_double_cookie_lookup(app, monkeypatch):
    from hearts_server import multiplayer_socket as mp
    from hearts_server.multiplayer_runner import MultiplayerRunner, SeatConfig
    from tests.conftest import CSRF, add_profile

    add_profile(app, 42, "Alice", icon="cat")
    peer = app.extensions["accounts"]
    peer.tokens["signed-session"] = 42

    http_client = app.test_client()
    http_client.set_cookie("cards_session", "signed-session")
    solo_id = http_client.post(
        "/games/start",
        json={"difficulty": "easy"},
        headers={"Origin": ORIGIN, "X-CSRF-Token": CSRF},
    ).json["game_id"]

    runner = MultiplayerRunner.new_game(
        [
            SeatConfig("Alice", True, "seat-token-42", user_id=42),
            SeatConfig("Bot 1", False),
            SeatConfig("Bot 2", False),
            SeatConfig("Bot 3", False),
        ]
    )
    mp._runners["once-multi"] = runner
    mp._game_auth["once-multi"] = {0: 42}
    mp._save_to_db("once-multi", runner)

    cookie_calls = []
    session_rpcs = []
    real_cookie_user = peer.cookie_user
    real_call = peer._call

    def tracked_cookie_user():
        cookie_calls.append(True)
        return real_cookie_user()

    def tracked_call(path, data, browser=False):
        if path == "session":
            session_rpcs.append(True)
        return real_call(path, data, browser=browser)

    from hearts_server import game_accounts

    prime_calls = []
    real_prime = game_accounts._prime_identity

    def tracked_prime(auth=None):
        prime_calls.append(True)
        return real_prime(auth=auth)

    monkeypatch.setattr(game_accounts, "_prime_identity", tracked_prime)
    monkeypatch.setattr(peer, "cookie_user", tracked_cookie_user)
    monkeypatch.setattr(peer, "_call", tracked_call)

    socketio = app.extensions["socketio"]
    game_client = multi_client = None
    try:
        game_client = socketio.test_client(
            app,
            namespace="/game",
            query_string=f"game_id={solo_id}",
            flask_test_client=http_client,
        )
        assert game_client.is_connected("/game")
        assert len(prime_calls) == 1
        assert len(cookie_calls) == 1
        assert len(session_rpcs) == 1

        prime_calls.clear()
        cookie_calls.clear()
        session_rpcs.clear()

        multi_client = socketio.test_client(
            app,
            namespace="/multi",
            query_string="game_id=once-multi&player_token=seat-token-42",
            flask_test_client=http_client,
        )
        assert multi_client.is_connected("/multi")
        assert len(prime_calls) == 1
        assert len(session_rpcs) == 1
    finally:
        if game_client is not None and game_client.is_connected("/game"):
            game_client.disconnect(namespace="/game")
        if multi_client is not None and multi_client.is_connected("/multi"):
            multi_client.disconnect(namespace="/multi")
        mp._runners.pop("once-multi", None)
        mp._game_auth.pop("once-multi", None)


def test_lobby_connect_with_auth_dict_token_primes_outside_game_gate(app, monkeypatch):
    from tests.conftest import add_profile

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    add_profile(app, 42, "Alice", icon="cat")
    lob = lobby.create_lobby("Alice", num_ai=0)
    lob.seats[0].user_id = 42

    peer = app.extensions["accounts"]
    gate = app.extensions["game_account_gate"]
    auth_tokens = app.extensions["game_socket_auth_tokens"]
    rpc_log = []
    real_call = peer._call

    def tracking_call(path, data, browser=False):
        rpc_log.append((path, gate.owner == threading.get_ident()))
        return real_call(path, data, browser=browser)

    monkeypatch.setattr(peer, "_call", tracking_call)

    socketio = app.extensions["socketio"]
    sock = None
    try:
        sock = socketio.test_client(
            app,
            namespace="/lobby",
            auth={
                "lobby_code": lob.code,
                "player_token": lob.host_token,
                "auth_token": "legacy-42",
            },
        )
        assert sock.is_connected("/lobby")
        assert rpc_log == [("legacy", False)]
        assert all(not inside_gate for _, inside_gate in rpc_log)
        assert list(auth_tokens.values()) == ["legacy-42"]

        rpc_log.clear()
        sock.get_received("/lobby")
        ack = sock.emit(
            "start_game", {"difficulty": "easy"}, namespace="/lobby", callback=True
        )
        events = sock.get_received("/lobby")
        assert not (isinstance(ack, dict) and ack.get("ok") is False)
        assert not any(ev["name"] == "error" for ev in events)
        assert any(ev["name"] == "game_started" for ev in events)
        assert lob.status == "playing"
        assert rpc_log == [("legacy", False)]
        assert all(not inside_gate for _, inside_gate in rpc_log)

        sock.disconnect(namespace="/lobby")
        sock = None
        assert auth_tokens == {}
    finally:
        if sock is not None and sock.is_connected("/lobby"):
            sock.disconnect(namespace="/lobby")
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_lobby_auth_dict_token_join_revocation_failed_connect_and_delete_cleanup(
    app, monkeypatch
):
    from uuid import uuid4
    from socketio.exceptions import ConnectionRefusedError as SocketConnectionRefused
    from tests.conftest import add_profile

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    add_profile(app, 42, "Alice", icon="cat")
    add_profile(app, 43, "Bob", icon="dog")
    add_profile(app, 44, "Carol", icon="star")
    lob = lobby.create_lobby("Alice", num_ai=0)
    lob.seats[0].user_id = 42

    peer = app.extensions["accounts"]
    gate = app.extensions["game_account_gate"]
    auth_tokens = app.extensions["game_socket_auth_tokens"]
    identities = app.extensions["game_socket_identities"]
    rpc_log = []
    real_call = peer._call

    def tracking_call(path, data, browser=False):
        rpc_log.append((path, gate.owner == threading.get_ident()))
        return real_call(path, data, browser=browser)

    monkeypatch.setattr(peer, "_call", tracking_call)

    socketio = app.extensions["socketio"]
    bob_sock = carol_sock = None
    try:
        # Rejected connects (exception and False return) must not retain auth tokens.
        try:
            bad_missing = socketio.test_client(
                app,
                namespace="/lobby",
                auth={"lobby_code": "NOPE99", "auth_token": "legacy-43"},
            )
            assert not bad_missing.is_connected("/lobby")
        except SocketConnectionRefused:
            pass
        assert auth_tokens == {}

        bad_seat = socketio.test_client(
            app,
            namespace="/lobby",
            auth={
                "lobby_code": lob.code,
                "player_token": lob.host_token,
                "auth_token": "legacy-43",
            },
        )
        assert not bad_seat.is_connected("/lobby")
        assert auth_tokens == {}

        # Unseated connect with padded auth_token persists stripped token and supports join.
        rpc_log.clear()
        bob_sock = socketio.test_client(
            app,
            namespace="/lobby",
            auth={"lobby_code": lob.code, "auth_token": "  legacy-43  "},
        )
        assert bob_sock.is_connected("/lobby")
        assert list(auth_tokens.values()) == ["legacy-43"]
        assert rpc_log == [("legacy", False)]

        rpc_log.clear()
        bob_sock.get_received("/lobby")
        bob_sock.emit("join", {"name": "Bob", "icon": "dog"}, namespace="/lobby")
        join_events = bob_sock.get_received("/lobby")
        assert not any(ev["name"] == "error" for ev in join_events)
        assert any(ev["name"] == "join_ack" for ev in join_events)
        assert lob.seats[1] is not None
        assert lob.seats[1].user_id == 43
        assert lob.seats[1].guest_key is None
        assert rpc_log == [("legacy", False)]

        # Revoking the token makes subsequent events fail closed cleanly.
        peer.tokens.pop("legacy-43")
        rpc_log.clear()
        bob_sock.get_received("/lobby")
        revoked_ack = bob_sock.emit("leave", namespace="/lobby", callback=True)
        revoked_events = bob_sock.get_received("/lobby")
        assert revoked_ack["ok"] is False
        assert "Your account changed" in revoked_ack["error"]
        assert any(
            ev["name"] == "error"
            and "Your account changed" in ev["args"][0]["message"]
            for ev in revoked_events
        )
        assert lob.seats[1] is not None and lob.seats[1].user_id == 43
        assert rpc_log == [("legacy", False)]

        # Connect an unseated user 44 with auth_token, then delete both user 43 and user 44.
        carol_sock = socketio.test_client(
            app,
            namespace="/lobby",
            auth={"lobby_code": lob.code, "auth_token": "legacy-44"},
        )
        assert carol_sock.is_connected("/lobby")
        assert set(auth_tokens.values()) == {"legacy-43", "legacy-44"}

        http_client = app.test_client()
        for uid in (43, 44):
            resp = http_client.post(
                "/_internal/games/v1/hearts/delete-user",
                json={"user_id": uid, "request_id": uuid4().hex},
                headers={
                    "X-Cards-Service": "accounts",
                    "Authorization": f"Bearer {CALLBACK_KEY}",
                },
            )
            assert resp.status_code == 200

        assert auth_tokens == {}
        assert 43 not in identities.values()
        assert 44 not in identities.values()
    finally:
        for sock in (bob_sock, carol_sock):
            if sock is not None and sock.is_connected("/lobby"):
                sock.disconnect(namespace="/lobby")
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_concurrent_socket_events_on_same_sid_isolate_primed_cache(
    monkeypatch, tmp_path
):
    from hearts_server.account_access import accounts
    from tests.conftest import add_profile

    peer = AccountPeer()
    concurrent_app = create_app(
        {
            "TESTING": True,
            "SQLALCHEMY_DATABASE_URI": f"sqlite:///{tmp_path / 'concurrent_events.sqlite'}",
            "CARDS_PUBLIC_URL": ORIGIN,
            "RATELIMIT_ENABLED": False,
            "GAME_ACCOUNT_TOKENS": {"hearts": CALLBACK_KEY},
        },
        accounts=peer,
    )
    try:
        with concurrent_app.app_context():
            db.session.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
            db.session.commit()
            upgrade_schema()
            add_profile(concurrent_app, 42, "Alice", icon="cat")

        peer.tokens["signed-session"] = 42
        socketio = concurrent_app.extensions["socketio"]
        gate = concurrent_app.extensions["game_account_gate"]

        primed_a = threading.Event()
        finished_b = threading.Event()
        inside_gate_rpcs = []
        observed_users = []
        errors = []

        real_call = peer._call

        def tracking_call(path, data, browser=False):
            if gate.owner == threading.get_ident():
                inside_gate_rpcs.append(path)
            return real_call(path, data, browser=browser)

        monkeypatch.setattr(peer, "_call", tracking_call)

        from hearts_server import game_accounts

        real_prime = game_accounts._prime_identity
        thread_a_id = None

        def coordinated_prime(auth=None):
            user = real_prime(auth=auth)
            if threading.get_ident() == thread_a_id:
                primed_a.set()
                assert finished_b.wait(timeout=2), "Thread B did not finish before timeout"
            return user

        monkeypatch.setattr(game_accounts, "_prime_identity", coordinated_prime)

        @socketio.on("race_probe", namespace="/lobby")
        def on_race_probe(data):
            user = accounts().cookie_user()
            observed_users.append((data["worker"], user.id if user else None))
            return {"ok": True}

        sid = "shared-sid-race"
        # Build one shared WSGI environ dict, matching Flask-SocketIO's per-sid handshake environ.
        with concurrent_app.test_request_context(
            "/socket.io/", headers={"Cookie": "cards_session=signed-session"}
        ) as ctx:
            shared_environ = dict(ctx.request.environ)
        shared_environ["flask.app"] = concurrent_app
        concurrent_app.extensions["game_socket_identities"][("/lobby", sid)] = 42
        monkeypatch.setattr(
            socketio.server, "get_environ", lambda s, namespace=None: shared_environ
        )

        wrapped_handler = socketio.server.handlers["/lobby"]["race_probe"]

        def run_a():
            nonlocal thread_a_id
            thread_a_id = threading.get_ident()
            try:
                res = wrapped_handler(sid, {"worker": "A"})
                assert res == {"ok": True}
            except BaseException as exc:
                errors.append(("A", exc))

        def run_b():
            try:
                assert primed_a.wait(timeout=2), "Thread A did not prime before timeout"
                res = wrapped_handler(sid, {"worker": "B"})
                assert res == {"ok": True}
            except BaseException as exc:
                errors.append(("B", exc))
            finally:
                finished_b.set()

        t_a = threading.Thread(target=run_a)
        t_b = threading.Thread(target=run_b)
        t_a.start()
        t_b.start()
        t_a.join(timeout=5)
        t_b.join(timeout=5)

        assert not errors, f"Worker errors: {errors}"
        assert inside_gate_rpcs == []
        assert sorted(observed_users) == [("A", 42), ("B", 42)]
    finally:
        with concurrent_app.app_context():
            db.session.remove()
            db.engine.dispose()


def test_engineio_connection_cap_and_default_namespace_rejection(app):
    import json

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    app.config["MAX_SOCKET_CONNECTIONS"] = 1
    socketio = app.extensions["socketio"]
    eio = socketio.server.eio
    active_sids = app.extensions["active_socket_sids"]
    active_sids.clear()
    http_client = app.test_client()

    def open_eio_session():
        resp = http_client.get("/socket.io/?EIO=4&transport=polling")
        return resp

    def parse_eio_sid(resp):
        body = resp.get_data(as_text=True)
        assert body.startswith("0")
        return json.loads(body[1:])["sid"]

    lob = lobby.create_lobby("Alice", num_ai=0)
    live_eio_sids = []
    try:
        # 1. Real Engine.IO handshakes are capped at MAX_SOCKET_CONNECTIONS (HTTP 503),
        #    and default `/` namespace connect rejects and closes the Engine.IO session.
        r1 = open_eio_session()
        assert r1.status_code == 200
        sid1 = parse_eio_sid(r1)
        assert sid1 in eio.sockets
        assert len(eio.sockets) == 1

        r_over = open_eio_session()
        assert r_over.status_code == 503
        assert len(eio.sockets) == 1

        p1 = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid1}",
            data="40",
        )
        assert p1.status_code == 200
        g1 = http_client.get(
            f"/socket.io/?EIO=4&transport=polling&sid={sid1}",
        )
        assert g1.status_code == 200
        g1_packets = g1.get_data(as_text=True).split("\x1e")
        assert any(pkt.startswith("44") for pkt in g1_packets)
        assert g1_packets[-1] == "1"
        assert sid1 not in eio.sockets
        assert len(eio.sockets) == 0
        assert len(active_sids) == 0

        # 2. Rejected `/game` connect drains CONNECT_ERROR + CLOSE on GET and frees the cap.
        r2 = open_eio_session()
        assert r2.status_code == 200
        sid2 = parse_eio_sid(r2)
        assert len(eio.sockets) == 1

        p2 = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid2}",
            data="40/game,",
        )
        assert p2.status_code == 200
        g2 = http_client.get(
            f"/socket.io/?EIO=4&transport=polling&sid={sid2}",
        )
        assert g2.status_code == 200
        g2_packets = g2.get_data(as_text=True).split("\x1e")
        assert any(pkt.startswith("44/game,") for pkt in g2_packets)
        assert g2_packets[-1] == "1"
        assert sid2 not in eio.sockets
        assert len(eio.sockets) == 0
        assert len(active_sids) == 0

        # 3. Valid `/lobby` connect keeps the Engine.IO session open, and a rejected
        #    secondary namespace connect on that same eio_sid does NOT tear down `/lobby`.
        r3 = open_eio_session()
        assert r3.status_code == 200
        sid3 = parse_eio_sid(r3)
        live_eio_sids.append(sid3)
        assert len(eio.sockets) == 1

        p3 = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid3}",
            data=f'40/lobby,{{"lobby_code":"{lob.code}"}}',
        )
        assert p3.status_code == 200
        assert sid3 in eio.sockets
        lobby_sid = socketio.server.manager.sid_from_eio_sid(sid3, "/lobby")
        assert lobby_sid is not None
        assert socketio.server.manager.is_connected(lobby_sid, "/lobby")

        # Secondary rejected connect on `/game` keeps `/lobby` and `sid3` alive.
        p3_bad = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid3}",
            data="40/game,",
        )
        assert p3_bad.status_code == 200
        assert sid3 in eio.sockets
        assert socketio.server.manager.is_connected(lobby_sid, "/lobby")

        # Cap still blocks new Engine.IO handshakes while `sid3` is open.
        r_capped = open_eio_session()
        assert r_capped.status_code == 503
        assert len(eio.sockets) == 1

        # 4. SocketIO test_client on default `/` is also cleanly rejected.
        default_test_client = socketio.test_client(app, namespace="/")
        assert not default_test_client.is_connected("/")
    finally:
        for sid in live_eio_sids:
            sock = eio.sockets.get(sid)
            if sock is not None:
                sock.close(
                    wait=False,
                    abort=True,
                    reason=eio.reason.SERVER_DISCONNECT,
                )
                eio.sockets.pop(sid, None)
        if eio.service_task_event is not None:
            eio.shutdown()
        active_sids.clear()
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_batched_polling_post_after_rejected_connect_has_no_keyerror_or_zombie_sid(
    app, monkeypatch
):
    import json
    from engineio import packet as eio_packet

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    socketio = app.extensions["socketio"]
    server = socketio.server
    eio = server.eio
    active_sids = app.extensions["active_socket_sids"]
    active_sids.clear()
    http_client = app.test_client()

    logged_exceptions = []
    real_logger_exception = eio.logger.exception

    def tracking_exception(msg, *args, **kwargs):
        logged_exceptions.append((msg, args))
        return real_logger_exception(msg, *args, **kwargs)

    monkeypatch.setattr(eio.logger, "exception", tracking_exception)

    lob = lobby.create_lobby("Alice", num_ai=0)
    try:
        # 1. Batched polling POST: rejected default `/` followed by `/lobby` in one POST.
        r1 = http_client.get("/socket.io/?EIO=4&transport=polling")
        assert r1.status_code == 200
        sid1 = json.loads(r1.get_data(as_text=True)[1:])["sid"]

        p1 = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid1}",
            data=f'40\x1e40/lobby,{{"lobby_code":"{lob.code}"}}',
        )
        assert p1.status_code == 200
        assert logged_exceptions == []
        assert server.manager.sid_from_eio_sid(sid1, "/lobby") is None
        assert sid1 not in server.environ

        g1 = http_client.get(f"/socket.io/?EIO=4&transport=polling&sid={sid1}")
        assert g1.status_code == 200
        g1_packets = g1.get_data(as_text=True).split("\x1e")
        assert any(pkt.startswith("44") for pkt in g1_packets)
        assert g1_packets[-1] == "1"
        assert sid1 not in eio.sockets
        assert server.manager.sid_from_eio_sid(sid1, "/lobby") is None
        assert len(active_sids) == 0

        # 2. Batched polling POST with bare `40\x1e40/lobby,` also produces zero exceptions
        #    and leaves no zombie `/lobby` sid.
        r2 = http_client.get("/socket.io/?EIO=4&transport=polling")
        assert r2.status_code == 200
        sid2 = json.loads(r2.get_data(as_text=True)[1:])["sid"]

        p2 = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid2}",
            data="40\x1e40/lobby,",
        )
        assert p2.status_code == 200
        assert logged_exceptions == []
        assert server.manager.sid_from_eio_sid(sid2, "/lobby") is None

        g2 = http_client.get(f"/socket.io/?EIO=4&transport=polling&sid={sid2}")
        assert g2.status_code == 200
        assert sid2 not in eio.sockets
        assert server.manager.sid_from_eio_sid(sid2, "/lobby") is None

        # 3. WebSocket (`sock.upgraded = True`) rejects and closes immediately while
        #    preventing any follow-up namespace connect from raising KeyError or leaking.
        r3 = http_client.get("/socket.io/?EIO=4&transport=polling")
        assert r3.status_code == 200
        sid3 = json.loads(r3.get_data(as_text=True)[1:])["sid"]
        sock3 = eio.sockets[sid3]
        sock3.upgraded = True

        sock3.receive(eio_packet.Packet(eio_packet.MESSAGE, "0"))
        assert sock3.closed is True
        assert sid3 not in eio.sockets
        assert sid3 not in server.environ

        sock3.receive(eio_packet.Packet(eio_packet.MESSAGE, "0/lobby,"))
        assert logged_exceptions == []
        assert server.manager.sid_from_eio_sid(sid3, "/lobby") is None
        drained = [pkt.encode() for pkt in sock3.poll()]
        assert any(pkt.startswith("44") for pkt in drained)
        assert drained[-1] == "1"
        assert sock3.poll() == []
    finally:
        for sid in list(eio.sockets):
            sock = eio.sockets.pop(sid, None)
            if sock is not None:
                sock.close(
                    wait=False,
                    abort=True,
                    reason=eio.reason.SERVER_DISCONNECT,
                )
        if eio.service_task_event is not None:
            eio.shutdown()
        active_sids.clear()
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_polling_connect_error_delivers_structured_payload_and_cleans_up(
    app, monkeypatch
):
    import json
    import time
    from engineio import packet as eio_packet
    from hearts_server import game_accounts

    assert game_accounts.POLLING_CLOSE_DRAIN_SECONDS == 1.5

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    app.config["MAX_SOCKET_CONNECTIONS"] = 1
    socketio = app.extensions["socketio"]
    server = socketio.server
    eio = server.eio
    active_sids = app.extensions["active_socket_sids"]
    active_sids.clear()
    http_client = app.test_client()

    logged_exceptions = []
    real_logger_exception = eio.logger.exception

    def tracking_exception(msg, *args, **kwargs):
        logged_exceptions.append((msg, args))
        return real_logger_exception(msg, *args, **kwargs)

    monkeypatch.setattr(eio.logger, "exception", tracking_exception)

    lob = lobby.create_lobby("Alice", num_ai=0)
    try:
        # 1. Real polling flow: GET handshake -> POST 40/lobby,{"lobby_code":"NOPE"} -> GET poll
        #    must return HTTP 200 with full structured LOBBY_NOT_FOUND payload + CLOSE,
        #    and remove eio_sid immediately after that single draining GET poll.
        r1 = http_client.get("/socket.io/?EIO=4&transport=polling")
        assert r1.status_code == 200
        sid1 = json.loads(r1.get_data(as_text=True)[1:])["sid"]
        assert sid1 in eio.sockets

        p1 = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid1}",
            data='40/lobby,{"lobby_code":"NOPE"}',
        )
        assert p1.status_code == 200
        assert sid1 in eio.sockets
        assert sid1 not in server.environ

        # Any further namespace connect on the closing eio_sid is blocked cleanly.
        p1_followup = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid1}",
            data=f'40/lobby,{{"lobby_code":"{lob.code}"}}',
        )
        assert p1_followup.status_code == 200
        assert logged_exceptions == []
        assert server.manager.sid_from_eio_sid(sid1, "/lobby") is None

        # Draining GET poll receives HTTP 200 with structured CONNECT_ERROR + CLOSE.
        g1 = http_client.get(f"/socket.io/?EIO=4&transport=polling&sid={sid1}")
        assert g1.status_code == 200
        packets = g1.get_data(as_text=True).split("\x1e")
        assert len(packets) == 2
        assert packets[0].startswith("44/lobby,")
        payload = json.loads(packets[0][len("44/lobby,") :])
        assert payload == {
            "message": "Lobby not found",
            "data": {"code": "LOBBY_NOT_FOUND"},
        }
        assert packets[1] == "1"

        # Immediately cleaned up after the single draining GET poll.
        assert sid1 not in eio.sockets
        assert len(eio.sockets) == 0
        assert len(active_sids) == 0

        # A second GET poll on the drained session is rejected as invalid session.
        g1_again = http_client.get(f"/socket.io/?EIO=4&transport=polling&sid={sid1}")
        assert g1_again.status_code == 400

        # 2. Fallback timer cleanup when the client never sends a draining GET poll.
        monkeypatch.setattr(game_accounts, "POLLING_CLOSE_DRAIN_SECONDS", 0.05)

        r2 = http_client.get("/socket.io/?EIO=4&transport=polling")
        assert r2.status_code == 200
        sid2 = json.loads(r2.get_data(as_text=True)[1:])["sid"]
        assert sid2 in eio.sockets

        p2 = http_client.post(
            f"/socket.io/?EIO=4&transport=polling&sid={sid2}",
            data='40/lobby,{"lobby_code":"NOPE"}',
        )
        assert p2.status_code == 200
        assert sid2 in eio.sockets

        deadline = time.monotonic() + 1.5
        while sid2 in eio.sockets and time.monotonic() < deadline:
            time.sleep(0.01)

        assert sid2 not in eio.sockets
        assert sid2 not in server.environ
        assert len(eio.sockets) == 0
        assert len(active_sids) == 0

        # Capacity is freed once the fallback timer prunes the closing session.
        r3 = http_client.get("/socket.io/?EIO=4&transport=polling")
        assert r3.status_code == 200
        sid3 = json.loads(r3.get_data(as_text=True)[1:])["sid"]

        # 3. WebSocket (sock.upgraded) closes immediately while keeping CONNECT_ERROR + CLOSE queued.
        sock3 = eio.sockets[sid3]
        sock3.upgraded = True
        sock3.receive(
            eio_packet.Packet(
                eio_packet.MESSAGE, '0/lobby,{"lobby_code":"NOPE"}'
            )
        )
        assert sock3.closed is True
        assert sid3 not in eio.sockets
        assert sid3 not in server.environ
        ws_packets = [pkt.encode() for pkt in sock3.poll()]
        assert len(ws_packets) == 2
        assert ws_packets[0].startswith("44/lobby,")
        assert json.loads(ws_packets[0][len("44/lobby,") :]) == {
            "message": "Lobby not found",
            "data": {"code": "LOBBY_NOT_FOUND"},
        }
        assert ws_packets[1] == "1"
        assert sock3.poll() == []
        assert logged_exceptions == []
    finally:
        for sid in list(eio.sockets):
            sock = eio.sockets.pop(sid, None)
            if sock is not None:
                sock.close(
                    wait=False,
                    abort=True,
                    reason=eio.reason.SERVER_DISCONNECT,
                )
        if eio.service_task_event is not None:
            eio.shutdown()
        active_sids.clear()
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_malformed_websocket_upgrade_returns_400_and_never_leaks_eio_sessions(app):
    import http.client
    import time
    import simple_websocket
    from werkzeug.serving import make_server

    def raw_http_get(port, path, headers):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("GET", path, headers=headers)
            resp = conn.getresponse()
            body = resp.read()
            return resp.status, body
        finally:
            conn.close()

    def wait_for(predicate, timeout=2.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.01)
        return predicate()

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    app.config["MAX_SOCKET_CONNECTIONS"] = 2
    sio = app.extensions["socketio"].server
    eio = sio.eio
    active_sids = app.extensions["active_socket_sids"]
    active_sids.clear()

    server = make_server("127.0.0.1", 0, app, threaded=True)
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    ws_path = "/socket.io/?EIO=4&transport=websocket"
    polling_path = "/socket.io/?EIO=4&transport=polling"
    ws_url = f"ws://127.0.0.1:{port}{ws_path}"

    try:
        # 1. WSGI check: Upgrade: websocket without Connection: Upgrade returns 400 with no leak.
        wsgi_resp = app.test_client().get(ws_path, headers={"Upgrade": "websocket"})
        assert wsgi_resp.status_code == 400
        assert len(eio.sockets) == 0
        assert len(sio.environ) == 0

        # 2. Live server: malformed WebSocket GETs missing Connection: Upgrade return 400 and do not leak.
        for headers in (
            {"Upgrade": "websocket"},
            {"Upgrade": "websocket", "Connection": "keep-alive"},
        ):
            status, _body = raw_http_get(port, ws_path, headers)
            assert status == 400
            assert len(eio.sockets) == 0
            assert len(sio.environ) == 0
            assert len(active_sids) == 0

        # 3. Live server: Upgrade: websocket + Connection: Upgrade without valid Sec-WebSocket-* headers
        #    return 400 (not 500) and close any newly created EIO session immediately.
        for headers in (
            {"Upgrade": "websocket", "Connection": "Upgrade"},
            {
                "Upgrade": "websocket",
                "Connection": "keep-alive, Upgrade",
                "Sec-WebSocket-Version": "13",
            },
            {
                "Upgrade": "websocket",
                "Connection": "Upgrade",
                "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
            {
                "Upgrade": "websocket",
                "Connection": "Upgrade",
                "Sec-WebSocket-Version": "99",
                "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
        ):
            status, _body = raw_http_get(port, ws_path, headers)
            assert status == 400
            assert len(eio.sockets) == 0
            assert len(sio.environ) == 0
            assert len(active_sids) == 0

        # 4. Under MAX_SOCKET_CONNECTIONS=2, subsequent legitimate polling + WebSocket connects both succeed.
        poll_status, poll_body = raw_http_get(port, polling_path, {})
        assert poll_status == 200
        assert poll_body.startswith(b"0")
        assert len(eio.sockets) == 1

        ws_client = simple_websocket.Client.connect(ws_url)
        try:
            open_pkt = ws_client.receive(timeout=2)
            assert open_pkt.startswith("0")
            assert len(eio.sockets) == 2
        finally:
            if ws_client.connected:
                ws_client.close()
        assert wait_for(lambda: len(eio.sockets) == 1)
    finally:
        for sid in list(eio.sockets):
            sock = eio.sockets.pop(sid, None)
            if sock is not None:
                sock.close(
                    wait=False,
                    abort=True,
                    reason=eio.reason.SERVER_DISCONNECT,
                )
        if eio.service_task_event is not None:
            eio.shutdown()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        active_sids.clear()
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()


def test_existing_sid_malformed_and_duplicate_websocket_upgrades_return_400(
    app, monkeypatch
):
    import http.client
    import json
    import time
    import simple_websocket
    from werkzeug.serving import make_server
    from wsproto.utilities import RemoteProtocolError

    def raw_http_get_with_headers(port, path, headers, timeout=5):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            conn.request("GET", path, headers=headers)
            resp = conn.getresponse()
            body = resp.read()
            return resp.status, dict(resp.getheaders()), body
        finally:
            conn.close()

    def wait_for(predicate, timeout=2.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return True
            time.sleep(0.01)
        return predicate()

    lobby.reset_store()
    lobby_socket.cancel_all_lobby_timers()
    lobby_socket._sid_to_lobby.clear()

    app.config["MAX_SOCKET_CONNECTIONS"] = 4
    sio = app.extensions["socketio"].server
    eio = sio.eio
    active_sids = app.extensions["active_socket_sids"]
    active_sids.clear()

    server = make_server("127.0.0.1", 0, app, threaded=True)
    port = server.server_port
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        # Open an Engine.IO polling session.
        poll_status, _poll_headers, poll_body = raw_http_get_with_headers(
            port,
            "/socket.io/?EIO=4&transport=polling",
            {},
        )
        assert poll_status == 200
        assert poll_body.startswith(b"0")
        poll_sid = json.loads(poll_body[1:].decode("utf-8"))["sid"]
        assert poll_sid in eio.sockets
        assert not eio.sockets[poll_sid].upgraded
        assert not eio.sockets[poll_sid].upgrading

        ws_sid_path = f"/socket.io/?EIO=4&transport=websocket&sid={poll_sid}"
        poll_sid_path = f"/socket.io/?EIO=4&transport=polling&sid={poll_sid}"

        # (b) Existing polling sid upgraded with Upgrade: websocket only (no Connection: Upgrade),
        #     Connection: keep-alive, or no headers returns 400 immediately without blocking in poll().
        for headers in (
            {"Upgrade": "websocket"},
            {"Upgrade": "websocket", "Connection": "keep-alive"},
            {},
        ):
            started = time.monotonic()
            status, resp_headers, _body = raw_http_get_with_headers(
                port, ws_sid_path, headers, timeout=2
            )
            elapsed = time.monotonic() - started
            assert status == 400
            assert elapsed < 1.0
            assert resp_headers.get("Cache-Control") == "no-store"
            assert resp_headers.get("X-Content-Type-Options") == "nosniff"
            assert poll_sid in eio.sockets
            assert not eio.sockets[poll_sid].closed
            assert not eio.sockets[poll_sid].upgraded
            assert not eio.sockets[poll_sid].upgrading

        # (a) & (c) Existing polling sid upgraded with Upgrade: websocket + Connection: Upgrade
        #     missing Sec-WebSocket-Version/Sec-WebSocket-Key or with invalid Sec-WebSocket-Version: 99
        #     returns 400 (never 500) on both transport=websocket and transport=polling.
        malformed_upgrade_headers = (
            {"Upgrade": "websocket", "Connection": "Upgrade"},
            {
                "Upgrade": "websocket",
                "Connection": "keep-alive, Upgrade",
                "Sec-WebSocket-Version": "13",
            },
            {
                "Upgrade": "websocket",
                "Connection": "Upgrade",
                "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
            {
                "Upgrade": "websocket",
                "Connection": "Upgrade",
                "Sec-WebSocket-Version": "99",
                "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
            },
        )
        for path in (ws_sid_path, poll_sid_path):
            for headers in malformed_upgrade_headers:
                status, resp_headers, _body = raw_http_get_with_headers(
                    port, path, headers, timeout=2
                )
                assert status == 400
                assert resp_headers.get("Cache-Control") == "no-store"
                assert resp_headers.get("X-Content-Type-Options") == "nosniff"
                assert poll_sid in eio.sockets
                assert not eio.sockets[poll_sid].closed
                assert not eio.sockets[poll_sid].upgraded
                assert not eio.sockets[poll_sid].upgrading

        # WebSocketProtocolError (including wsproto RemoteProtocolError) raised mid-upgrade
        # returns 400 and clears sock.upgrading so the session can still upgrade afterward.
        poll_sock = eio.sockets[poll_sid]
        real_upgrade = poll_sock._upgrade_websocket

        def failing_upgrade(_environ, _start_response):
            poll_sock.upgrading = True
            raise RemoteProtocolError("Simulated malformed WebSocket upgrade")

        valid_upgrade_headers = {
            "Upgrade": "websocket",
            "Connection": "Upgrade",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        }
        monkeypatch.setattr(poll_sock, "_upgrade_websocket", failing_upgrade)
        status, resp_headers, _body = raw_http_get_with_headers(
            port, ws_sid_path, valid_upgrade_headers, timeout=2
        )
        monkeypatch.setattr(poll_sock, "_upgrade_websocket", real_upgrade)
        assert status == 400
        assert resp_headers.get("Cache-Control") == "no-store"
        assert resp_headers.get("X-Content-Type-Options") == "nosniff"
        assert poll_sid in eio.sockets
        assert not poll_sock.closed
        assert not poll_sock.upgraded
        assert not poll_sock.upgrading

        # Normal polling-to-WebSocket upgrade on the same sid still succeeds cleanly.
        upgrade_url = f"ws://127.0.0.1:{port}{ws_sid_path}"
        ws_upgraded = simple_websocket.Client.connect(upgrade_url)
        try:
            ws_upgraded.send("2probe")
            assert ws_upgraded.receive(timeout=2) == "3probe"
            ws_upgraded.send("5")
            assert wait_for(
                lambda: poll_sid in eio.sockets
                and eio.sockets[poll_sid].upgraded
                and not eio.sockets[poll_sid].upgrading
            )

            # Duplicate WebSocket upgrade on the already-upgraded sid returns 400 and
            # leaves the live WebSocket session intact.
            for dup_path in (ws_sid_path, poll_sid_path):
                status, resp_headers, _body = raw_http_get_with_headers(
                    port, dup_path, valid_upgrade_headers, timeout=2
                )
                assert status == 400
                assert resp_headers.get("Cache-Control") == "no-store"
                assert resp_headers.get("X-Content-Type-Options") == "nosniff"

            assert poll_sid in eio.sockets
            assert eio.sockets[poll_sid].upgraded
        finally:
            if ws_upgraded.connected:
                ws_upgraded.close()
    finally:
        for sid in list(eio.sockets):
            sock = eio.sockets.pop(sid, None)
            if sock is not None:
                sock.close(
                    wait=False,
                    abort=True,
                    reason=eio.reason.SERVER_DISCONNECT,
                )
        if eio.service_task_event is not None:
            eio.shutdown()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        active_sids.clear()
        lobby_socket.cancel_all_lobby_timers()
        lobby.reset_store()
