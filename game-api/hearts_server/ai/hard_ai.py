"""
Hard AI: determinized Monte Carlo with fair play (no peeking at opponent hands).

Uses Information Set Monte Carlo sampling: for each decision, generates possible
worlds consistent with known information, simulates with medium strategy, and
picks the move with the lowest expected score.
"""

import random
from collections import defaultdict
from itertools import combinations
from typing import Dict, List, Optional, Set, Tuple

from hearts_server.game.card import Card, Suit, QUEEN_OF_SPADES_RANK, deck_52
from hearts_server.game.state import GameState, PassDirection
from hearts_server.game.rules import get_legal_plays
from hearts_server.game.transitions import (
    apply_play,
    _is_first_lead,
    _is_first_trick_of_round,
)

from hearts_server.ai.base import PassStrategy, PlayStrategy
from hearts_server.ai.medium_ai import MediumPlayStrategy

_QS = Card(Suit.SPADES, QUEEN_OF_SPADES_RANK)
_ALL_CARDS = set(deck_52())

NUM_DETERMINIZATIONS = 50


# ---------------------------------------------------------------------------
# Round tracker: observes voids from trick play
# ---------------------------------------------------------------------------


class RoundTracker:
    """Lightweight tracker for void information, reset each round.

    Called at every ``choose_play`` invocation (shared strategy sees all AI
    turns).  Detects when a player fails to follow suit and records the void.
    """

    def __init__(self) -> None:
        self._round: int = -1
        self._known_voids: Dict[int, Set[Suit]] = {}

    def observe(self, state: GameState) -> None:
        if state.round != self._round:
            self._round = state.round
            self._known_voids = {i: set() for i in range(4)}

        for trick in (*state.completed_tricks, state.current_trick):
            if len(trick) >= 2:
                lead_suit = trick[0][1].suit
                for pi, card in trick[1:]:
                    if card.suit != lead_suit:
                        self._known_voids.setdefault(pi, set()).add(lead_suit)

    @property
    def known_voids(self) -> Dict[int, Set[Suit]]:
        return {k: set(v) for k, v in self._known_voids.items()}


# ---------------------------------------------------------------------------
# Determinization: deal unknown cards to opponents
# ---------------------------------------------------------------------------


def _determinize(
    state: GameState,
    player_index: int,
    voids: Dict[int, Set[Suit]],
    rng: random.Random,
) -> GameState:
    """Build a plausible state by randomly assigning unknown cards to opponents.

    Respects known void constraints (best-effort).  The AI's own hand and the
    current trick remain unchanged.
    """
    my_hand = set(state.hands[player_index])
    trick_cards = {card for _, card in state.current_trick}
    completed_cards = {
        card for trick in state.completed_tricks for _, card in trick
    }
    unknown = list(_ALL_CARDS - my_hand - trick_cards - completed_cards)
    rng.shuffle(unknown)

    my_hand_size = len(state.hands[player_index])
    trick_players = {pi for pi, _ in state.current_trick}
    opponents = [j for j in range(4) if j != player_index]

    sizes: Dict[int, int] = {}
    for j in opponents:
        sizes[j] = my_hand_size - 1 if j in trick_players else my_hand_size

    # Deal to most-constrained opponents first
    opp_order = sorted(
        opponents,
        key=lambda j: len(voids.get(j, set())),
        reverse=True,
    )

    dealt: Dict[int, List[Card]] = {}
    used: Set[Card] = set()

    for j in opp_order:
        void_suits = voids.get(j, set())
        eligible = [c for c in unknown if c not in used and c.suit not in void_suits]
        need = sizes[j]
        if len(eligible) < need:
            # Relax constraint if not satisfiable (very rare)
            eligible = [c for c in unknown if c not in used]
        dealt[j] = eligible[:need]
        used.update(dealt[j])

    new_hands: List[List[Card]] = [[] for _ in range(4)]
    new_hands[player_index] = list(state.hands[player_index])
    for j in opponents:
        new_hands[j] = dealt[j]

    return GameState(
        round=state.round,
        phase=state.phase,
        pass_direction=state.pass_direction,
        hands=tuple(tuple(h) for h in new_hands),
        current_trick=state.current_trick,
        whose_turn=state.whose_turn,
        scores=state.scores,
        round_scores=state.round_scores,
        hearts_broken=state.hearts_broken,
        game_over=state.game_over,
        winner_index=state.winner_index,
        completed_tricks=state.completed_tricks,
    )


# ---------------------------------------------------------------------------
# Moon-seeking play strategy (used in rollout to test moon viability)
# ---------------------------------------------------------------------------


class _MoonSeekingPlayStrategy(PlayStrategy):
    """Plays to win every trick — used during rollout when testing moon viability."""

    def __init__(self, rng: Optional[random.Random] = None) -> None:
        self._rng = rng or random.Random()

    def choose_play(
        self,
        state: GameState,
        player_index: int,
        legal_plays: List[Card],
    ) -> Card:
        if not legal_plays:
            raise ValueError("No legal plays")
        if len(legal_plays) == 1:
            return legal_plays[0]

        trick = state.trick_list()
        if not trick:
            return self._lead(legal_plays)
        lead_suit = trick[0][1].suit
        in_suit = [c for c in legal_plays if c.suit == lead_suit]
        if in_suit:
            return self._follow(in_suit, trick, lead_suit)
        return self._dump(legal_plays)

    @staticmethod
    def _lead(legal: List[Card]) -> Card:
        by_suit: Dict[Suit, List[Card]] = defaultdict(list)
        for c in legal:
            by_suit[c.suit].append(c)
        best_suit = max(
            by_suit,
            key=lambda s: (len(by_suit[s]), max(c.rank for c in by_suit[s])),
        )
        return max(by_suit[best_suit], key=lambda c: c.rank)

    @staticmethod
    def _follow(
        in_suit: List[Card],
        trick: List[Tuple[int, Card]],
        lead_suit: Suit,
    ) -> Card:
        high = max((c.rank for _, c in trick if c.suit == lead_suit), default=0)
        above = [c for c in in_suit if c.rank > high]
        if above:
            return min(above, key=lambda c: c.rank)
        return min(in_suit, key=lambda c: c.rank)

    @staticmethod
    def _dump(legal: List[Card]) -> Card:
        non_penalty = [c for c in legal if c.suit != Suit.HEARTS and c != _QS]
        if non_penalty:
            return min(non_penalty, key=lambda c: c.rank)
        hearts = [c for c in legal if c.suit == Suit.HEARTS]
        if hearts:
            return min(hearts, key=lambda c: c.rank)
        return legal[0]


class _MoonAwareRollout(PlayStrategy):
    """Routes to moon-seeking strategy for the designated player, normal for others."""

    def __init__(
        self,
        moon_player: int,
        normal: PlayStrategy,
        moon: PlayStrategy,
    ) -> None:
        self._moon_player = moon_player
        self._normal = normal
        self._moon = moon

    def choose_play(
        self,
        state: GameState,
        player_index: int,
        legal_plays: List[Card],
    ) -> Card:
        if player_index == self._moon_player:
            return self._moon.choose_play(state, player_index, legal_plays)
        return self._normal.choose_play(state, player_index, legal_plays)


# ---------------------------------------------------------------------------
# Moon potential heuristic
# ---------------------------------------------------------------------------


_MOON_THRESHOLD = 15


def _moon_score(
    hand: List[Card],
    round_scores: Tuple[int, ...],
    player_index: int,
) -> float:
    """Score how promising a shoot-the-moon attempt looks. Higher = more promising."""
    others_points = sum(round_scores) - round_scores[player_index]

    if others_points > 0:
        return 0.0

    my_points = round_scores[player_index]
    if my_points >= 10:
        return _MOON_THRESHOLD + 1

    if not hand:
        return 0.0

    score = 0.0

    for c in hand:
        if c.rank == 14:
            score += 3.0
        elif c.rank == 13:
            score += 2.0
        elif c.rank == 12:
            score += 1.0
        elif c.rank == 11:
            score += 0.5

    score += sum(0.5 for c in hand if c.suit == Suit.HEARTS)

    if _QS in hand:
        score += 2.0

    suits = {s: sum(1 for c in hand if c.suit == s) for s in Suit}
    for s in Suit:
        if suits[s] == 0:
            score += 2.0
        elif suits[s] == 1:
            score += 1.0

    return score


# ---------------------------------------------------------------------------
# Simulation: play out remaining tricks using medium strategy
# ---------------------------------------------------------------------------


def _simulate_remaining(
    state: GameState,
    rollout: PlayStrategy,
) -> Tuple[int, ...]:
    """Play out remaining tricks, return final ``round_scores``."""
    while True:
        total_cards = sum(len(state.hands[i]) for i in range(4))
        if total_cards == 0:
            break

        player = state.whose_turn
        hand = state.hand(player)
        if not hand:
            break

        trick = state.trick_list()
        first_lead = _is_first_lead(state, hand)
        legal = get_legal_plays(
            hand,
            trick,
            state.hearts_broken,
            first_lead_of_round=first_lead,
            first_trick=_is_first_trick_of_round(state),
        )
        if not legal:
            break

        card = rollout.choose_play(state, player, legal)
        state = apply_play(state, player, card)

    return state.round_scores


def _evaluate_round_scores(
    scores: Tuple[int, ...],
    player_index: int,
) -> float:
    """Convert raw round_scores into the effective score for *player_index*.

    Accounts for shoot-the-moon: a player with 26 gets 0, others get +26.
    """
    if any(s == 26 for s in scores):
        return 0.0 if scores[player_index] == 26 else 26.0
    return float(scores[player_index])


# ---------------------------------------------------------------------------
# Hard pass strategy
# ---------------------------------------------------------------------------


def _hand_danger(hand: List[Card]) -> float:
    """Evaluate how dangerous a hand is.  Lower = safer."""
    score = 0.0

    # QS danger (mitigated by having many low spades to cover)
    if _QS in hand:
        low_spades = sum(
            1 for c in hand if c.suit == Suit.SPADES and c.rank < QUEEN_OF_SPADES_RANK
        )
        score += max(15.0 - low_spades * 2.0, 5.0)

    # King / Ace of spades sit above QS
    for c in hand:
        if c.suit == Suit.SPADES and c.rank > QUEEN_OF_SPADES_RANK:
            score += 10.0

    # High hearts are direct point liabilities
    for c in hand:
        if c.suit == Suit.HEARTS and c.rank > 6:
            score += (c.rank - 6) * 0.8

    # Void potential: fewer suits present = more dumping opportunities
    suits_present = len({c.suit for c in hand})
    score -= (4 - suits_present) * 5.0

    # Short-suit bonus (close to creating a void)
    for suit in Suit:
        count = sum(1 for c in hand if c.suit == suit)
        if count == 1:
            score -= 3.0
        elif count == 2:
            score -= 1.0

    return score


class HardPassStrategy(PassStrategy):
    """Evaluate all C(13,3) = 286 pass combos; keep the safest hand."""

    def __init__(self, rng: Optional[random.Random] = None) -> None:
        self._rng = rng or random.Random()

    def choose_cards_to_pass(
        self,
        hand: List[Card],
        direction: PassDirection,
    ) -> List[Card]:
        if len(hand) < 3:
            raise ValueError("Hand must have at least 3 cards to pass")

        best_score = float("inf")
        best_pass: Optional[List[Card]] = None

        for combo in combinations(hand, 3):
            remaining = [c for c in hand if c not in combo]
            danger = _hand_danger(remaining)
            if danger < best_score:
                best_score = danger
                best_pass = list(combo)

        assert best_pass is not None
        return best_pass


# ---------------------------------------------------------------------------
# Hard play strategy
# ---------------------------------------------------------------------------


class HardPlayStrategy(PlayStrategy):
    """Determinized Monte Carlo: sample possible worlds, simulate, pick best.

    When the hand or round state suggests moon potential, a parallel set of
    simulations uses a moon-seeking rollout.  The move with the lowest expected
    score across *either* strategy wins, so the bot naturally pivots to (or
    away from) a moon attempt based on what the simulations show.
    """

    def __init__(
        self,
        rng: Optional[random.Random] = None,
        num_worlds: int = NUM_DETERMINIZATIONS,
    ) -> None:
        self._rng = rng or random.Random()
        self._num_worlds = num_worlds
        self._tracker = RoundTracker()
        # Separate RNG for rollout so it doesn't perturb the main RNG
        self._rollout = MediumPlayStrategy(rng=random.Random(42))
        self._moon_strategy = _MoonSeekingPlayStrategy(rng=random.Random(43))

    def choose_play(
        self,
        state: GameState,
        player_index: int,
        legal_plays: List[Card],
    ) -> Card:
        if not legal_plays:
            raise ValueError("No legal plays")

        self._tracker.observe(state)
        if len(legal_plays) == 1:
            return legal_plays[0]

        voids = self._tracker.known_voids

        hand = state.hand(player_index)
        try_moon = (
            _moon_score(hand, state.round_scores, player_index) >= _MOON_THRESHOLD
        )
        moon_rollout: Optional[_MoonAwareRollout] = None
        if try_moon:
            moon_rollout = _MoonAwareRollout(
                player_index,
                self._rollout,
                self._moon_strategy,
            )

        best_card = legal_plays[0]
        best_avg = float("inf")

        for card in legal_plays:
            total_score = 0.0

            for _ in range(self._num_worlds):
                sim_state = _determinize(state, player_index, voids, self._rng)
                sim_state = apply_play(sim_state, player_index, card)
                final_scores = _simulate_remaining(sim_state, self._rollout)
                total_score += _evaluate_round_scores(final_scores, player_index)

            avg = total_score / self._num_worlds

            if moon_rollout is not None:
                total_moon = 0.0
                for _ in range(self._num_worlds):
                    sim_state = _determinize(state, player_index, voids, self._rng)
                    sim_state = apply_play(sim_state, player_index, card)
                    final_scores = _simulate_remaining(sim_state, moon_rollout)
                    total_moon += _evaluate_round_scores(final_scores, player_index)
                avg = min(avg, total_moon / self._num_worlds)

            if avg < best_avg:
                best_avg = avg
                best_card = card

        return best_card
