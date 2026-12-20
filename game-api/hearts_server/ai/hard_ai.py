"""
Hard AI: determinized Monte Carlo with fair play (no peeking at opponent hands).

Uses Information Set Monte Carlo sampling with Common Random Numbers across
candidate moves, equivalent-card pruning, fast mutable rollouts, cooperative
eventlet yields, opponent moon defense, and cumulative match-score awareness.
"""

import random
from collections import defaultdict
from itertools import combinations
from typing import Dict, List, Optional, Sequence, Set, Tuple

from hearts_server.game.card import (
    Card,
    Suit,
    QUEEN_OF_SPADES_RANK,
    deck_52,
    two_of_clubs,
)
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
_TWO_CLUBS = two_of_clubs()
_ALL_CARDS = set(deck_52())

NUM_DETERMINIZATIONS = 50
_YIELD_INTERVAL = 12


def _cooperative_yield() -> None:
    """Yield to the eventlet hub so long AI searches do not block other requests."""
    try:
        import eventlet

        eventlet.sleep(0)
    except Exception:
        pass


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


def _determinize_hands(
    state: GameState,
    player_index: int,
    voids: Dict[int, Set[Suit]],
    rng: random.Random,
    *,
    unknown_base: Optional[List[Card]] = None,
) -> List[List[Card]]:
    """Build plausible hands by randomly assigning unknown cards to opponents."""
    if unknown_base is None:
        my_hand = set(state.hands[player_index])
        trick_cards = {card for _, card in state.current_trick}
        completed_cards = {
            card for trick in state.completed_tricks for _, card in trick
        }
        unknown = list(_ALL_CARDS - my_hand - trick_cards - completed_cards)
    else:
        unknown = list(unknown_base)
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
    return new_hands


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
    new_hands = _determinize_hands(state, player_index, voids, rng)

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
# Equivalent sequential-card pruning
# ---------------------------------------------------------------------------


def _prune_equivalent_plays(
    legal_plays: List[Card],
    state: GameState,
    player_index: int,
) -> List[Card]:
    """Keep one representative per run of strategically equivalent same-suit cards.

    Two legal cards of the same suit are equivalent if neither is QS and every
    rank strictly between them is already played or held by this player.
    """
    if len(legal_plays) <= 1:
        return list(legal_plays)

    known_ranks: Dict[Suit, Set[int]] = {s: set() for s in Suit}
    for c in state.hands[player_index]:
        known_ranks[c.suit].add(c.rank)
    for trick in state.completed_tricks:
        for _, c in trick:
            known_ranks[c.suit].add(c.rank)

    by_suit: Dict[Suit, List[Card]] = defaultdict(list)
    for c in legal_plays:
        by_suit[c.suit].append(c)

    pruned: List[Card] = []
    for suit, cards in by_suit.items():
        cards.sort(key=lambda c: c.rank)
        seen = known_ranks[suit]
        prev: Optional[Card] = None
        for card in cards:
            if prev is None or card == _QS or prev == _QS:
                pruned.append(card)
                prev = card
                continue
            # If every rank strictly between prev and card is accounted for,
            # no opponent can play between them so they are equivalent.
            if all(r in seen for r in range(prev.rank + 1, card.rank)):
                continue
            pruned.append(card)
            prev = card
    return pruned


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
# Moon potential & threat heuristics
# ---------------------------------------------------------------------------


_MOON_THRESHOLD = 15
_PASS_MOON_THRESHOLD = 18.0


def _moon_score(
    hand: List[Card],
    round_scores: Sequence[int],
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


def _find_moon_threat(round_scores: Sequence[int]) -> Optional[int]:
    """Return the seat index of a player currently threatening a moon shot, if any."""
    total = sum(round_scores)
    if total < 10:
        return None
    for i, pts in enumerate(round_scores):
        if pts == total:
            return i
    return None


# ---------------------------------------------------------------------------
# Fast mutable rollout simulation
# ---------------------------------------------------------------------------


def _fast_choose_play(
    hand: List[Card],
    trick: List[Tuple[int, Card]],
    hearts_broken: bool,
    first_trick: bool,
    qs_played: bool,
    player: int,
    moon_player: Optional[int],
    moon_threat: Optional[int],
) -> Card:
    """Fast Hearts rollout policy with moon-seeking and moon-defense awareness."""
    if len(hand) == 1:
        return hand[0]

    # Compute legal plays without intermediate GameState allocations.
    if not trick:
        if first_trick and _TWO_CLUBS in hand:
            return _TWO_CLUBS
        if not hearts_broken:
            legal = [c for c in hand if c.suit != Suit.HEARTS] or hand
        else:
            legal = hand
        if len(legal) == 1:
            return legal[0]

        if player == moon_player or player == moon_threat:
            return _MoonSeekingPlayStrategy._lead(legal)

        # Tiered safe lead matching MediumPlayStrategy
        by_suit: Dict[Suit, List[Card]] = defaultdict(list)
        for c in legal:
            by_suit[c.suit].append(c)
        qs_out = not qs_played and _QS not in legal
        safe_tier = [s for s in (Suit.CLUBS, Suit.DIAMONDS) if s in by_suit]
        if (
            Suit.SPADES in by_suit
            and not qs_out
            and _QS not in by_suit[Suit.SPADES]
        ):
            safe_tier.append(Suit.SPADES)
        hearts_tier = [Suit.HEARTS] if hearts_broken and Suit.HEARTS in by_suit else []
        fallback_tier = [s for s in (Suit.SPADES, Suit.HEARTS) if s in by_suit]
        tier = safe_tier or hearts_tier or fallback_tier
        best = max(tier, key=lambda s: len(by_suit[s]))
        candidates = [c for c in by_suit[best] if c != _QS] or by_suit[best]
        return min(candidates, key=lambda c: c.rank)

    lead_suit = trick[0][1].suit
    in_suit = [c for c in hand if c.suit == lead_suit]

    if in_suit:
        if len(in_suit) == 1:
            return in_suit[0]
        if player == moon_player or player == moon_threat:
            return _MoonSeekingPlayStrategy._follow(in_suit, trick, lead_suit)

        # Opponent moon defense: if the moon-threat player is currently winning a
        # trick that contains points (or hearts are led), try to overtake and break
        # their moon instead of ducking!
        if moon_threat is not None and moon_threat != player:
            win_idx = trick[0][0]
            win_rank = trick[0][1].rank
            trick_has_points = False
            for pi, c in trick:
                if c.suit == Suit.HEARTS or c == _QS:
                    trick_has_points = True
                if c.suit == lead_suit and c.rank > win_rank:
                    win_rank = c.rank
                    win_idx = pi
            if win_idx == moon_threat and (trick_has_points or lead_suit == Suit.HEARTS):
                above = [c for c in in_suit if c.rank > win_rank and c != _QS]
                if above:
                    return max(above, key=lambda c: c.rank)

        return MediumPlayStrategy._follow(in_suit, trick, lead_suit)

    # Void in lead suit
    if first_trick:
        legal = [c for c in hand if c.suit != Suit.HEARTS and c != _QS] or hand
    else:
        legal = hand
    if len(legal) == 1:
        return legal[0]

    if player == moon_player or player == moon_threat:
        return _MoonSeekingPlayStrategy._dump(legal)

    # Opponent moon defense: do not feed penalty points to a moon-threatening winner!
    if moon_threat is not None and moon_threat != player:
        win_idx = trick[0][0]
        win_rank = trick[0][1].rank
        for pi, c in trick[1:]:
            if c.suit == lead_suit and c.rank > win_rank:
                win_rank = c.rank
                win_idx = pi
        if win_idx == moon_threat:
            non_penalty = [c for c in legal if c.suit != Suit.HEARTS and c != _QS]
            if non_penalty:
                return max(non_penalty, key=lambda c: c.rank)

    return MediumPlayStrategy._dump(legal)


def _simulate_world(
    base_hands: List[List[Card]],
    base_trick: List[Tuple[int, Card]],
    base_round_scores: Tuple[int, ...],
    base_hearts_broken: bool,
    base_qs_played: bool,
    player_index: int,
    first_card: Card,
    *,
    moon_player: Optional[int] = None,
) -> Tuple[int, ...]:
    """Apply *first_card* by *player_index* and play out the rest of the round."""
    hands = [list(h) for h in base_hands]
    trick = list(base_trick)
    round_scores = list(base_round_scores)
    hearts_broken = base_hearts_broken
    qs_played = base_qs_played

    # Apply candidate move
    hands[player_index].remove(first_card)
    trick.append((player_index, first_card))
    if first_card.suit == Suit.HEARTS:
        hearts_broken = True
    elif first_card == _QS:
        qs_played = True

    if len(trick) == 4:
        lead_suit = trick[0][1].suit
        win_idx = trick[0][0]
        win_rank = trick[0][1].rank
        pts = 0
        for pi, c in trick:
            if c.suit == Suit.HEARTS:
                pts += 1
            elif c == _QS:
                pts += 13
            if c.suit == lead_suit and c.rank > win_rank:
                win_rank = c.rank
                win_idx = pi
        round_scores[win_idx] += pts
        trick.clear()
        whose_turn = win_idx
    else:
        whose_turn = (player_index + 1) % 4

    total_cards = len(hands[0]) + len(hands[1]) + len(hands[2]) + len(hands[3])

    while total_cards > 0:
        hand = hands[whose_turn]
        if not hand:
            break
        first_trick = (total_cards + len(trick)) == 52
        moon_threat = _find_moon_threat(round_scores)
        card = _fast_choose_play(
            hand,
            trick,
            hearts_broken,
            first_trick,
            qs_played,
            whose_turn,
            moon_player,
            moon_threat,
        )
        hand.remove(card)
        total_cards -= 1
        trick.append((whose_turn, card))
        if card.suit == Suit.HEARTS:
            hearts_broken = True
        elif card == _QS:
            qs_played = True

        if len(trick) == 4:
            lead_suit = trick[0][1].suit
            win_idx = trick[0][0]
            win_rank = trick[0][1].rank
            pts = 0
            for pi, c in trick:
                if c.suit == Suit.HEARTS:
                    pts += 1
                elif c == _QS:
                    pts += 13
                if c.suit == lead_suit and c.rank > win_rank:
                    win_rank = c.rank
                    win_idx = pi
            round_scores[win_idx] += pts
            trick.clear()
            whose_turn = win_idx
        else:
            whose_turn = (whose_turn + 1) % 4

    return tuple(round_scores)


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


def _evaluate_outcome(
    round_scores: Tuple[int, ...],
    cumulative_scores: Tuple[int, ...],
    player_index: int,
) -> float:
    """Evaluate a simulated round outcome with match-score awareness. Lower = better."""
    if any(s == 26 for s in round_scores):
        deltas = tuple(0 if s == 26 else 26 for s in round_scores)
    else:
        deltas = round_scores

    cost = float(deltas[player_index])
    projected = [cumulative_scores[i] + deltas[i] for i in range(4)]

    if any(s >= 100 for s in projected):
        min_score = min(projected)
        my_proj = projected[player_index]
        if my_proj == min_score:
            if projected.count(min_score) == 1:
                cost -= 30.0
            else:
                cost -= 10.0
        else:
            cost += 25.0 + (my_proj - min_score) * 0.25
    elif max(cumulative_scores) >= 75:
        min_score = min(projected)
        cost += (projected[player_index] - min_score) * 0.08

    return cost


# ---------------------------------------------------------------------------
# Hard pass strategy
# ---------------------------------------------------------------------------


def _hand_danger(hand: List[Card]) -> float:
    """Evaluate how dangerous a hand is.  Lower = safer."""
    score = 0.0

    low_spades = sum(
        1 for c in hand if c.suit == Suit.SPADES and c.rank < QUEEN_OF_SPADES_RANK
    )

    # QS danger (mitigated by having low spades to cover)
    if _QS in hand:
        score += max(15.0 - low_spades * 2.5, 4.0)

    # King / Ace of spades sit above QS
    for c in hand:
        if c.suit == Suit.SPADES and c.rank > QUEEN_OF_SPADES_RANK:
            score += max(10.0 - max(0, low_spades - 3) * 1.5, 5.5)

    # Hearts: high hearts are direct point liabilities
    for c in hand:
        if c.suit == Suit.HEARTS:
            if c.rank > 6:
                score += (c.rank - 6) * 1.1
            else:
                score += c.rank * 0.03

    # High Clubs & Diamonds are dangerous lead/trick catchers; low cards get a tiny
    # monotonic tie-breaker so low safe cards are never preferred over honors.
    for c in hand:
        if c.suit in (Suit.CLUBS, Suit.DIAMONDS):
            if c.rank >= 10:
                score += (c.rank - 8) * 0.9
            elif c.rank >= 7:
                score += (c.rank - 6) * 0.25
            else:
                score += c.rank * 0.02
        elif c.suit == Suit.SPADES and c.rank < QUEEN_OF_SPADES_RANK:
            score += c.rank * 0.03

    # Void & short-suit bonuses (weighted so voiding low rags never outweighs dumping honors)
    suit_counts = {s: 0 for s in Suit}
    for c in hand:
        suit_counts[c.suit] += 1

    for suit, count in suit_counts.items():
        if count == 0:
            if suit in (Suit.CLUBS, Suit.DIAMONDS):
                score -= 4.5
            elif suit == Suit.SPADES:
                score -= 3.5
            else:
                score -= 2.0
        elif count == 1:
            if suit in (Suit.CLUBS, Suit.DIAMONDS):
                score -= 2.5
            elif suit == Suit.SPADES and _QS not in hand:
                score -= 1.5
        elif count == 2 and suit in (Suit.CLUBS, Suit.DIAMONDS):
            score -= 0.8

    return score


def _direction_adjustment(
    passed: Tuple[Card, ...],
    direction: PassDirection,
) -> float:
    """Small pass-direction refinement on the chosen 3 passed cards. Lower = better."""
    if direction == PassDirection.NONE:
        return 0.0
    adj = 0.0
    if direction == PassDirection.LEFT:
        # Left opponent plays after us when we lead; prefer keeping 2c and be
        # slightly more cautious passing high spades/hearts directly to them.
        for c in passed:
            if c == _TWO_CLUBS:
                adj += 0.35
            elif c.suit == Suit.HEARTS and c.rank >= 12:
                adj += 0.15
    elif direction == PassDirection.RIGHT:
        # Right opponent plays before us on our leads; passing high honors right is favorable.
        for c in passed:
            if c.rank >= 12:
                adj -= 0.15
    return adj


class HardPassStrategy(PassStrategy):
    """Evaluate all C(13,3) = 286 pass combos; keep the safest (or best moon) hand."""

    def __init__(self, rng: Optional[random.Random] = None) -> None:
        self._rng = rng or random.Random()

    def choose_cards_to_pass(
        self,
        hand: List[Card],
        direction: PassDirection,
    ) -> List[Card]:
        if len(hand) < 3:
            raise ValueError("Hand must have at least 3 cards to pass")

        # Preserve strong moon-shooting hands instead of breaking them apart.
        if _moon_score(hand, (0, 0, 0, 0), 0) >= _PASS_MOON_THRESHOLD:
            best_moon = -1.0
            best_moon_pass: Optional[List[Card]] = None
            for combo in combinations(hand, 3):
                combo_set = set(combo)
                remaining = [c for c in hand if c not in combo_set]
                # Reward keeping high-control moon cards and dumping low rags.
                moon_val = _moon_score(remaining, (0, 0, 0, 0), 0) - sum(
                    c.rank for c in combo
                ) * 0.05
                if moon_val > best_moon:
                    best_moon = moon_val
                    best_moon_pass = list(combo)
            assert best_moon_pass is not None
            return best_moon_pass

        best_score = float("inf")
        best_pass: Optional[List[Card]] = None

        for combo in combinations(hand, 3):
            combo_set = set(combo)
            remaining = [c for c in hand if c not in combo_set]
            danger = _hand_danger(remaining) + _direction_adjustment(combo, direction)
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

    Uses Common Random Numbers across equivalent-pruned legal plays, lightweight
    mutable rollouts with opponent moon defense, cumulative score evaluation,
    and cooperative eventlet yields.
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

        candidates = _prune_equivalent_plays(legal_plays, state, player_index)
        if len(candidates) == 1:
            return candidates[0]

        voids = self._tracker.known_voids
        hand = state.hand(player_index)
        try_moon = (
            _moon_score(hand, state.round_scores, player_index) >= _MOON_THRESHOLD
        )

        # Precompute shared world invariants once across all determinizations.
        my_hand_set = set(state.hands[player_index])
        trick_list = state.trick_list()
        trick_cards = {card for _, card in trick_list}
        completed_cards = {
            card for trick in state.completed_tricks for _, card in trick
        }
        unknown_base = list(_ALL_CARDS - my_hand_set - trick_cards - completed_cards)
        qs_played = (
            _QS in trick_cards
            or _QS in completed_cards
            or (
                not state.completed_tricks
                and any(s >= 13 for s in state.round_scores)
            )
        )

        # Sample worlds ONCE (Common Random Numbers) so every candidate move is
        # evaluated on identical opponent hands.
        worlds: List[List[List[Card]]] = [
            _determinize_hands(
                state,
                player_index,
                voids,
                self._rng,
                unknown_base=unknown_base,
            )
            for _ in range(self._num_worlds)
        ]

        normal_totals = [0.0] * len(candidates)
        moon_totals = [0.0] * len(candidates) if try_moon else None
        cum_scores = state.scores

        for w_idx, world_hands in enumerate(worlds):
            if w_idx and w_idx % _YIELD_INTERVAL == 0:
                _cooperative_yield()
            for c_idx, card in enumerate(candidates):
                final_scores = _simulate_world(
                    world_hands,
                    trick_list,
                    state.round_scores,
                    state.hearts_broken,
                    qs_played,
                    player_index,
                    card,
                )
                normal_totals[c_idx] += _evaluate_outcome(
                    final_scores, cum_scores, player_index
                )
                if moon_totals is not None:
                    moon_scores = _simulate_world(
                        world_hands,
                        trick_list,
                        state.round_scores,
                        state.hearts_broken,
                        qs_played,
                        player_index,
                        card,
                        moon_player=player_index,
                    )
                    moon_totals[c_idx] += _evaluate_outcome(
                        moon_scores, cum_scores, player_index
                    )

        best_card = candidates[0]
        best_avg = float("inf")
        n = float(self._num_worlds)

        for c_idx, card in enumerate(candidates):
            avg = normal_totals[c_idx] / n
            if moon_totals is not None:
                avg = min(avg, moon_totals[c_idx] / n)
            if avg < best_avg:
                best_avg = avg
                best_card = card

        return best_card
