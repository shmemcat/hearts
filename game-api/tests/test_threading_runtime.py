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


def test_gunicorn_conf_and_socketio_use_gthread_and_threading(app):
    conf_path = Path(__file__).resolve().parents[1] / "gunicorn_conf.py"
    spec = importlib.util.spec_from_file_location("hearts_gunicorn_conf", conf_path)
    conf = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(conf)

    assert conf.worker_class == "gthread"
    assert conf.workers == 1
    assert conf.threads == 20
    assert app.extensions["socketio"].async_mode == "threading"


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


def test_storage_cleanup_daemon_thread_cleans_session_and_stops(monkeypatch):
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
            "SQLALCHEMY_DATABASE_URI": "sqlite://",
            "CARDS_PUBLIC_URL": ORIGIN,
            "RATELIMIT_ENABLED": False,
            "GAME_ACCOUNT_TOKENS": {"hearts": CALLBACK_KEY},
        },
        accounts=AccountPeer(),
    )
    try:
        with bg_app.app_context():
            db.session.execute(text("CREATE TABLE users (id INTEGER PRIMARY KEY)"))
            db.session.commit()
            upgrade_schema()

        thread = bg_app.extensions["storage_cleanup_thread"]
        assert thread.daemon is True
        assert ran.wait(timeout=2)
        assert removed.wait(timeout=2)

        bg_app.extensions["storage_cleanup_stop"].set()
        thread.join(timeout=2)
        assert not thread.is_alive()
    finally:
        bg_app.extensions["storage_cleanup_stop"].set()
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
