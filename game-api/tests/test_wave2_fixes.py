"""Regression tests for Wave 2 AI, gameplay, API validation, and multiplayer fixes."""

from dataclasses import replace
import random

import pytest

from hearts_server import (
    game_routes,
    lobby_socket,
    multiplayer_socket as mp,
)
from hearts_server.ai import hard_ai
from hearts_server.ai.factory import create_strategies
from hearts_server.ai.hard_ai import (
    HardPassStrategy,
    HardPlayStrategy,
    _evaluate_outcome,
    _prune_equivalent_plays,
)
from hearts_server.ai.medium_ai import MediumPlayStrategy
from hearts_server.extensions import db
from hearts_server.game.card import Card, Suit, QUEEN_OF_SPADES_RANK
from hearts_server.game.runner import GameRunner
from hearts_server.game.state import GameState, PassDirection, Phase
from hearts_server.lobby import create_lobby, join_lobby, reset_store as reset_lobbies
from hearts_server.models import ActiveGame, UserStats
from hearts_server.multiplayer_runner import MultiplayerRunner, SeatConfig
from hearts_server.stats_routes import reset_recorded_games
from tests.conftest import add_profile, auth_headers

_QS = Card(Suit.SPADES, QUEEN_OF_SPADES_RANK)


@pytest.fixture(autouse=True)
def clean_stores():
    game_routes.reset_store()
    reset_lobbies()
    reset_recorded_games()
    mp._runners.clear()
    mp._game_auth.clear()
    mp._sid_to_game.clear()
    mp._token_to_sid.clear()
    mp._spectator_sids.clear()
    lobby_socket._sid_to_lobby.clear()
    yield
    game_routes.reset_store()
    reset_lobbies()
    reset_recorded_games()
    mp._runners.clear()
    mp._game_auth.clear()
    mp._sid_to_game.clear()
    mp._token_to_sid.clear()
    mp._spectator_sids.clear()
    lobby_socket._sid_to_lobby.clear()


def _playing_state(
    hands,
    whose_turn=0,
    current_trick=(),
    scores=(0, 0, 0, 0),
    round_scores=(0, 0, 0, 0),
    hearts_broken=False,
    completed_tricks=(),
):
    return GameState(
        round=1,
        phase=Phase.PLAYING,
        pass_direction=PassDirection.LEFT,
        hands=tuple(tuple(h) for h in hands),
        current_trick=tuple(current_trick),
        whose_turn=whose_turn,
        scores=tuple(scores),
        round_scores=tuple(round_scores),
        hearts_broken=hearts_broken,
        game_over=False,
        winner_index=None,
        completed_tricks=tuple(tuple(t) for t in completed_tricks),
    )


# ── H4 & M16: HardPlayStrategy optimization, yields, moon defense, match score ──


def test_h4_hard_play_yields_cooperatively_and_uses_common_random_numbers(monkeypatch):
    yield_calls = 0
    det_calls = 0
    real_det = hard_ai._determinize_hands

    def counted_yield():
        nonlocal yield_calls
        yield_calls += 1

    def counted_det(*args, **kwargs):
        nonlocal det_calls
        det_calls += 1
        return real_det(*args, **kwargs)

    monkeypatch.setattr(hard_ai, "_cooperative_yield", counted_yield)
    monkeypatch.setattr(hard_ai, "_determinize_hands", counted_det)

    legal = [
        Card(Suit.CLUBS, 3),
        Card(Suit.CLUBS, 9),
        Card(Suit.DIAMONDS, 4),
        Card(Suit.DIAMONDS, 14),
    ]
    state = _playing_state(
        [
            legal,
            [Card(Suit.CLUBS, 5), Card(Suit.DIAMONDS, 6), Card(Suit.SPADES, 7), Card(Suit.HEARTS, 2)],
            [Card(Suit.CLUBS, 8), Card(Suit.DIAMONDS, 10), Card(Suit.SPADES, 9), Card(Suit.HEARTS, 3)],
            [Card(Suit.CLUBS, 12), Card(Suit.DIAMONDS, 13), Card(Suit.SPADES, 11), Card(Suit.HEARTS, 4)],
        ],
        whose_turn=0,
    )
    strat = HardPlayStrategy(rng=random.Random(7), num_worlds=30)
    choice = strat.choose_play(state, 0, legal)
    assert choice in legal
    # Common Random Numbers: worlds sampled once (30), not 30 * 4 = 120.
    assert det_calls == 30
    assert yield_calls >= 2


def test_h4_equivalent_sequential_card_pruning():
    legal = [
        Card(Suit.CLUBS, 3),
        Card(Suit.CLUBS, 4),
        Card(Suit.CLUBS, 5),
        Card(Suit.SPADES, 11),
        _QS,
        Card(Suit.SPADES, 13),
    ]
    state = _playing_state([legal, [], [], []], whose_turn=0)
    pruned = _prune_equivalent_plays(legal, state, 0)
    # 3c, 4c, 5c collapse to 3c; Js, Qs, Ks stay separate because Qs is special.
    assert Card(Suit.CLUBS, 3) in pruned
    assert Card(Suit.CLUBS, 4) not in pruned
    assert Card(Suit.CLUBS, 5) not in pruned
    assert {Card(Suit.SPADES, 11), _QS, Card(Suit.SPADES, 13)}.issubset(set(pruned))


def test_h4_equivalent_pruning_never_collapses_across_current_trick_card():
    # 5c in current_trick splits 4c (loses) and 6c (wins) -> must keep BOTH.
    clubs = [Card(Suit.CLUBS, 4), Card(Suit.CLUBS, 6)]
    state_clubs = _playing_state(
        [clubs, [], [], []],
        whose_turn=0,
        current_trick=[(1, Card(Suit.CLUBS, 5))],
    )
    assert set(_prune_equivalent_plays(clubs, state_clubs, 0)) == set(clubs)

    # Kh in current_trick splits Qh (ducks) and Ah (overtakes) -> must keep BOTH.
    hearts = [Card(Suit.HEARTS, 12), Card(Suit.HEARTS, 14)]
    state_hearts = _playing_state(
        [hearts, [], [], []],
        whose_turn=0,
        current_trick=[(1, Card(Suit.HEARTS, 13))],
        hearts_broken=True,
    )
    assert set(_prune_equivalent_plays(hearts, state_hearts, 0)) == set(hearts)


def test_m16_hard_ai_defends_against_opponent_moon_shot():
    # Opponent 1 already has 22 points (all remaining points are hearts) and led Kh.
    # Player 0 holds 2h and Ah; ducking with 2h lets opponent 1 shoot the moon (+26 to us),
    # whereas winning with Ah takes 2 pts and stops the moon!
    trick = [(1, Card(Suit.HEARTS, 13))]
    legal = [Card(Suit.HEARTS, 2), Card(Suit.HEARTS, 14)]
    state = _playing_state(
        [
            legal + [Card(Suit.CLUBS, 3)],
            [Card(Suit.HEARTS, 12), Card(Suit.SPADES, 14)],
            [Card(Suit.HEARTS, 3), Card(Suit.CLUBS, 4), Card(Suit.DIAMONDS, 4)],
            [Card(Suit.HEARTS, 4), Card(Suit.CLUBS, 5), Card(Suit.DIAMONDS, 5)],
        ],
        whose_turn=0,
        current_trick=trick,
        round_scores=(0, 22, 0, 0),
        hearts_broken=True,
    )
    strat = HardPlayStrategy(rng=random.Random(11), num_worlds=20)
    assert strat.choose_play(state, 0, legal) == Card(Suit.HEARTS, 14)


def test_m16_evaluate_outcome_accounts_for_cumulative_scores():
    # Ending the game in 1st place (90 + 5 = 95 vs opponent 95 + 10 = 105) is much better
    # than crossing 100 in 2nd place (90 + 12 = 102 vs opponent 95 + 2 = 97).
    win_cost = _evaluate_outcome((5, 10, 6, 5), (90, 95, 92, 92), 0)
    lose_cost = _evaluate_outcome((12, 2, 6, 6), (90, 95, 92, 92), 0)
    assert win_cost < 0
    assert lose_cost > 30


# ── H5: HardPassStrategy passes high minors, respects direction & moon hands ──


def test_h5_hard_pass_dumps_high_diamonds_over_low_clubs():
    hand = [
        Card(Suit.CLUBS, 2),
        Card(Suit.CLUBS, 3),
        Card(Suit.CLUBS, 4),
        Card(Suit.DIAMONDS, 14),
        Card(Suit.DIAMONDS, 13),
        Card(Suit.DIAMONDS, 12),
        Card(Suit.DIAMONDS, 11),
        Card(Suit.HEARTS, 2),
        Card(Suit.HEARTS, 3),
        Card(Suit.HEARTS, 4),
        Card(Suit.SPADES, 2),
        Card(Suit.SPADES, 3),
        Card(Suit.SPADES, 4),
    ]
    passed = HardPassStrategy().choose_cards_to_pass(hand, PassDirection.LEFT)
    assert set(passed) == {
        Card(Suit.DIAMONDS, 14),
        Card(Suit.DIAMONDS, 13),
        Card(Suit.DIAMONDS, 12),
    }


def test_h5_hard_pass_preserves_strong_moon_hand():
    moon_hand = [
        Card(Suit.SPADES, 14),
        Card(Suit.SPADES, 13),
        _QS,
        Card(Suit.HEARTS, 14),
        Card(Suit.HEARTS, 13),
        Card(Suit.HEARTS, 12),
        Card(Suit.HEARTS, 11),
        Card(Suit.HEARTS, 10),
        Card(Suit.CLUBS, 14),
        Card(Suit.CLUBS, 13),
        Card(Suit.DIAMONDS, 14),
        Card(Suit.DIAMONDS, 2),
        Card(Suit.CLUBS, 3),
    ]
    passed = HardPassStrategy().choose_cards_to_pass(moon_hand, PassDirection.LEFT)
    assert _QS not in passed
    assert Card(Suit.SPADES, 14) not in passed
    assert Card(Suit.HEARTS, 14) not in passed
    assert Card(Suit.DIAMONDS, 2) in passed
    assert Card(Suit.CLUBS, 3) in passed


# ── H6: MediumPlayStrategy follow & lead bugs ──


def test_h6_medium_follow_never_plays_qs_onto_own_winning_trick():
    trick = [(1, Card(Suit.SPADES, 5))]
    in_suit = [Card(Suit.SPADES, 10), _QS]
    state = _playing_state(
        [[], [Card(Suit.CLUBS, 2)], in_suit, [Card(Suit.CLUBS, 3)]],
        whose_turn=2,
        current_trick=trick,
    )
    assert MediumPlayStrategy().choose_play(state, 2, in_suit) == Card(Suit.SPADES, 10)

    # Still dumps QS when ducking under Ks/As!
    trick_king = [(1, Card(Suit.SPADES, 13))]
    state_king = _playing_state(
        [[], [Card(Suit.CLUBS, 2)], in_suit, [Card(Suit.CLUBS, 3)]],
        whose_turn=2,
        current_trick=trick_king,
    )
    assert MediumPlayStrategy().choose_play(state_king, 2, in_suit) == _QS


def test_h6_medium_lead_prefers_safe_minor_over_longer_hearts_or_risky_spades():
    hand = [
        Card(Suit.CLUBS, 4),
        Card(Suit.CLUBS, 8),
        Card(Suit.SPADES, 3),
        Card(Suit.SPADES, 6),
        Card(Suit.SPADES, 9),
        Card(Suit.SPADES, 10),
        Card(Suit.HEARTS, 2),
        Card(Suit.HEARTS, 5),
        Card(Suit.HEARTS, 7),
        Card(Suit.HEARTS, 9),
    ]
    state = _playing_state(
        [hand, [Card(Suit.DIAMONDS, 2)], [_QS], [Card(Suit.DIAMONDS, 3)]],
        whose_turn=0,
        hearts_broken=True,
    )
    lead = MediumPlayStrategy().choose_play(state, 0, hand)
    assert lead == Card(Suit.CLUBS, 4)


# ── H7 backend & M9: host metadata after migration + biggest_loser in multiplayer ──


def test_h7_and_m9_host_metadata_after_migration_and_biggest_loser_once(app, monkeypatch):
    monkeypatch.setattr(mp, "advance_if_bot_turn", lambda *args: None)
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")
    add_profile(app, 44, "Carol")
    socketio = app.extensions["socketio"]

    lobby = create_lobby("Alice")
    lobby.seats[0].user_id = 42
    _, bob_tok = join_lobby(lobby.code, "Bob")
    lobby.seats[1].user_id = 43
    _, carol_tok = join_lobby(lobby.code, "Carol")
    lobby.seats[2].user_id = 44

    # Host (seat 0) starts game
    host_lobby = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}&player_token={lobby.host_token}&auth_token=legacy-42",
    )
    host_lobby.emit("start_game", {"difficulty": "easy"}, namespace="/lobby")
    game_id = lobby.game_id
    runner = mp._get_runner(game_id)

    alice_sock = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token={lobby.host_token}&auth_token=legacy-42",
    )
    bob_sock = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token={bob_tok}&auth_token=legacy-43",
    )
    carol_sock = socketio.test_client(
        app,
        namespace="/multi",
        query_string=f"game_id={game_id}&player_token={carol_tok}&auth_token=legacy-44",
    )
    alice_sock.get_received("/multi")
    bob_sock.get_received("/multi")

    # Alice concedes mid-game -> host migrates to Bob (seat 1) in emitted states!
    assert alice_sock.emit("concede", namespace="/multi", callback=True) == {
        "status": "conceded"
    }
    bob_states = [
        ev["args"][0]
        for ev in bob_sock.get_received("/multi")
        if ev["name"] == "state"
    ]
    assert bob_states[-1]["is_host"] is True
    assert bob_states[-1]["host_seat"] == 1
    assert bob_states[-1]["players"][1]["host"] is True

    # Room-wide game_over broadcast includes host_seat and players[i].host without stamping is_host=False.
    go_payload = mp._game_over_broadcast_state(game_id, runner)
    assert go_payload["host_seat"] == 1
    assert go_payload["players"][1]["host"] is True
    assert "is_host" not in go_payload

    # Game finishes with Bob scoring 125 (biggest_loser) and Carol already having biggest_loser=True.
    db.session.add(UserStats(user_id=44, biggest_loser=True))
    db.session.commit()
    bob_sock.get_received("/multi")
    carol_sock.get_received("/multi")
    runner._state = replace(
        runner.state, game_over=True, scores=(50, 125, 40, 10), winner_index=3
    )
    mp._on_game_complete(game_id, runner, socketio)

    assert UserStats.query.filter_by(user_id=43).one().biggest_loser is True
    bob_unlocks = [
        u
        for ev in bob_sock.get_received("/multi")
        if ev["name"] == "achievements_unlocked"
        for u in ev["args"][0]["newly_unlocked"]
    ]
    carol_unlocks = [
        u
        for ev in carol_sock.get_received("/multi")
        if ev["name"] == "achievements_unlocked"
        for u in ev["args"][0]["newly_unlocked"]
    ]
    assert "biggest_loser" in bob_unlocks
    assert "biggest_loser" not in carol_unlocks

    host_lobby.disconnect(namespace="/lobby")
    alice_sock.disconnect(namespace="/multi")
    bob_sock.disconnect(namespace="/multi")
    carol_sock.disconnect(namespace="/multi")


# ── M13: Validation on /stats/record, /games/start, /games/<id>/concede, /lobby start_game ──


def test_m13_stats_record_and_difficulty_and_concede_guards(app, client):
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Spectator")
    headers_alice = auth_headers("legacy-42")
    headers_spec = auth_headers("legacy-43")

    # Invalid difficulty on /games/start -> 400 (never 500)
    assert client.post("/games/start", json={"difficulty": "impossible"}).status_code == 400
    assert client.post("/games/start", json={"difficulty": 123}).status_code == 400

    # Invalid difficulty on /lobby start_game -> emits error and keeps lobby waiting
    lobby = create_lobby("Alice")
    socketio = app.extensions["socketio"]
    host = socketio.test_client(
        app,
        namespace="/lobby",
        query_string=f"lobby_code={lobby.code}&player_token={lobby.host_token}",
    )
    host.get_received("/lobby")
    host.emit("start_game", {"difficulty": "invalid-level"}, namespace="/lobby")
    errors = [
        ev["args"][0]["message"]
        for ev in host.get_received("/lobby")
        if ev["name"] == "error"
    ]
    assert any("difficulty" in m.lower() for m in errors)
    assert lobby.status == "waiting"
    host.disconnect(namespace="/lobby")

    # Invalid utc_offset_minutes on /stats/record -> 400 (never 500)
    for bad_offset in ("bad", 999, -900, True):
        resp = client.post(
            "/stats/record",
            json={"game_id": "g-off", "final_score": 10, "utc_offset_minutes": bad_offset},
            headers=headers_alice,
        )
        assert resp.status_code == 400

    # Unfinished solo game -> /stats/record returns 409
    game_id = client.post(
        "/games/start", json={"difficulty": "hardest"}, headers=headers_alice
    ).json["game_id"]
    assert (
        client.post(
            "/stats/record",
            json={"game_id": game_id, "final_score": 0, "won": True},
            headers=headers_alice,
        ).status_code
        == 409
    )

    # Once finished, /games/<id>/concede returns 409 and does not credit wimp/moon_shots
    runner = game_routes._get_runner(game_id)
    runner._human_moon_shots = 2
    runner._state = replace(
        runner.state, game_over=True, scores=(40, 60, 80, 100), winner_index=0
    )
    game_routes._save_to_db(game_id, runner)
    assert (
        client.post(f"/games/{game_id}/concede", headers=headers_alice).status_code == 409
    )
    assert UserStats.query.filter_by(user_id=42).first() is None

    # Multiplayer spectator cannot record win via /stats/record -> 403
    seats = [
        SeatConfig("Alice", True, "tok-a", user_id=42),
        SeatConfig("Bot 1", False),
        SeatConfig("Bot 2", False),
        SeatConfig("Bot 3", False),
    ]
    mp_runner = MultiplayerRunner.new_game(seats, difficulty="easy")
    mp_runner._state = replace(
        mp_runner.state, game_over=True, scores=(10, 40, 60, 100), winner_index=0
    )
    mp._save_to_db("mp-finished", mp_runner)
    assert (
        client.post(
            "/stats/record",
            json={"game_id": "mp-finished", "final_score": 10, "won": True},
            headers=headers_spec,
        ).status_code
        == 403
    )


# ── M15: Saved-games your_turn during Phase.PASSING in multiplayer ──


def test_m15_saved_games_your_turn_tracks_passing_phase_per_seat(app, client):
    add_profile(app, 42, "Alice")
    add_profile(app, 43, "Bob")
    seats = [
        SeatConfig("Alice", True, "tok-alice", user_id=42),
        SeatConfig("Bob", True, "tok-bob", user_id=43),
        SeatConfig("Guest", True, "tok-guest"),
        SeatConfig("Bot", False),
    ]
    runner = MultiplayerRunner.new_game(seats, difficulty="easy", rng=random.Random(1))
    assert runner.state.phase == Phase.PASSING
    mp._save_to_db("mp-pass-turn", runner)

    # Initially all 3 humans still need to pass.
    alice_games = client.get("/games/saved", headers=auth_headers("legacy-42")).json["games"]
    bob_games = client.get("/games/saved", headers=auth_headers("legacy-43")).json["games"]
    guest_games = client.post(
        "/games/saved-guest",
        json={"memberships": [{"id": "mp-pass-turn", "token": "tok-guest"}]},
    ).json["games"]
    assert alice_games[0]["your_turn"] is True
    assert bob_games[0]["your_turn"] is True
    assert guest_games[0]["your_turn"] is True

    # After Alice (seat 0) submits her pass, Alice's your_turn becomes False while Bob & Guest stay True.
    assert runner.submit_pass(0, runner.state.hand(0)[:3]) == "waiting"
    mp._save_to_db("mp-pass-turn", runner)

    alice_games = client.get("/games/saved", headers=auth_headers("legacy-42")).json["games"]
    bob_games = client.get("/games/saved", headers=auth_headers("legacy-43")).json["games"]
    guest_games = client.post(
        "/games/saved-guest",
        json={"memberships": [{"id": "mp-pass-turn", "token": "tok-guest"}]},
    ).json["games"]
    assert alice_games[0]["your_turn"] is False
    assert bob_games[0]["your_turn"] is True
    assert guest_games[0]["your_turn"] is True


# ── Low runner fixes: restored RNG passed to strategies & _last_round_ended ──


def test_deserialized_runners_pass_restored_rng_to_strategies():
    rng = random.Random(1234)
    ps, pl = create_strategies("hard", rng=rng)
    solo = GameRunner.new_game(ps, pl, rng=rng, difficulty="hard")
    restored_solo = GameRunner.from_dict(solo.to_dict())
    assert restored_solo._play_strategy._rng is restored_solo._rng
    assert restored_solo._pass_strategy._rng is restored_solo._rng

    seats = [
        SeatConfig("A", True, "t1"),
        SeatConfig("B", False),
        SeatConfig("C", False),
        SeatConfig("D", False),
    ]
    multi = MultiplayerRunner.new_game(seats, difficulty="hard", rng=random.Random(5678))
    restored_multi = MultiplayerRunner.from_dict(multi.to_dict())
    assert restored_multi._play_strategy._rng is restored_multi._rng
    assert restored_multi._pass_strategy._rng is restored_multi._rng
