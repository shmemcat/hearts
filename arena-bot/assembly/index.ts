// Hearts Arena WASI WebAssembly port of Emily's upgraded Hard AI (v3):
// - Full INIT key=value rule parsing (Standard, Omnibus J♦=-10, Moon -26, end=50/100,
//   pass variants, and forward-compatible unknown rule logging)
// - Upgraded 286-combo pass evaluation: minor-suit high-card scoring, pass-direction
//   refinement, moon-hand preservation, and Omnibus J♦/high-diamond valuation
// - Fixed determinized Monte Carlo with void tracking (all 4 plays), played-card
//   exclusion, passed-card pinning, Common Random Numbers, and equivalent-card pruning
// - Zero-allocation u64 bitmask rollouts with tiered safe leads, QS self-dump guard,
//   opponent moon defense, moon-seeking rollouts, and Omnibus J♦ awareness
// - Arena match-win scoring (1st-place-only at endScore with unique lowest score)
// - Fuel-paced world count so it never forfeits on instruction budget

const RANKS = "23456789TJQKA";
const SUITS = "CDSH";

const SUIT_CLUBS: i32 = 0;
const SUIT_DIAMONDS: i32 = 1;
const SUIT_SPADES: i32 = 2;
const SUIT_HEARTS: i32 = 3;

const ALL_52_MASK: u64 = ((<u64>1) << 52) - 1;
const SUIT_BITS_13: u64 = 0x1FFF;

const MASK_CLUBS: u64 = SUIT_BITS_13;
const MASK_DIAMONDS: u64 = SUIT_BITS_13 << 13;
const MASK_SPADES: u64 = SUIT_BITS_13 << 26;
const MASK_HEARTS: u64 = SUIT_BITS_13 << 39;

const SUIT_MASKS: StaticArray<u64> = [
  MASK_CLUBS,
  MASK_DIAMONDS,
  MASK_SPADES,
  MASK_HEARTS,
];

const CARD_2C: i32 = 0;
const CARD_JD: i32 = 1 * 13 + 9; // 22
const CARD_QD: i32 = 1 * 13 + 10; // 23
const CARD_KD: i32 = 1 * 13 + 11; // 24
const CARD_AD: i32 = 1 * 13 + 12; // 25
const CARD_QS: i32 = 2 * 13 + 10; // 36
const CARD_KS: i32 = 2 * 13 + 11; // 37
const CARD_AS: i32 = 2 * 13 + 12; // 38

const BIT_2C: u64 = (<u64>1) << CARD_2C;
const BIT_JD: u64 = (<u64>1) << CARD_JD;
const BIT_QD: u64 = (<u64>1) << CARD_QD;
const BIT_KD: u64 = (<u64>1) << CARD_KD;
const BIT_AD: u64 = (<u64>1) << CARD_AD;
const BIT_QS: u64 = (<u64>1) << CARD_QS;
const BIT_KS: u64 = (<u64>1) << CARD_KS;
const BIT_AS: u64 = (<u64>1) << CARD_AS;

const POINT_MASK: u64 = MASK_HEARTS | BIT_QS;
// Spades 2..J (ranks 0..9 in suit 2)
const LOW_SPADES_MASK: u64 = ((<u64>1 << 10) - 1) << 26;
// High spades above Q (K, A)
const HIGH_SPADES_MASK: u64 = BIT_KS | BIT_AS;

const MOON_THRESHOLD: f64 = 15.0;
const PASS_MOON_THRESHOLD: f64 = 18.0;

// ---------------------------------------------------------------------------
// Fast deterministic 64-bit PRNG (xorshift64*)
// ---------------------------------------------------------------------------

class Rng {
  state: u64;

  constructor(seed: u64) {
    this.state = seed != 0 ? seed : 0x9E3779B97F4A7C15;
  }

  @inline
  nextU64(): u64 {
    let x = this.state;
    x ^= x >> 12;
    x ^= x << 25;
    x ^= x >> 27;
    this.state = x;
    return x * 0x2545F4914F6CDD1D;
  }

  @inline
  nextInt(bound: i32): i32 {
    return <i32>(this.nextU64() % <u64>bound);
  }
}

// ---------------------------------------------------------------------------
// Card helpers (0..51)
// ---------------------------------------------------------------------------

@inline
function cardSuit(c: i32): i32 {
  return c / 13;
}

@inline
function cardRank(c: i32): i32 {
  return c % 13; // 0=2, 1=3, ..., 9=J, 10=Q, 11=K, 12=A
}

function parseCard(code: string): i32 {
  if (code.length != 2) return -1;
  const r = RANKS.indexOf(code.charAt(0));
  const s = SUITS.indexOf(code.charAt(1));
  if (r < 0 || s < 0) return -1;
  return s * 13 + r;
}

function formatCard(c: i32): string {
  return RANKS.charAt(c % 13) + SUITS.charAt(c / 13);
}

function parseU64(s: string): u64 {
  let val: u64 = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch >= 48 && ch <= 57) {
      val = val * 10 + <u64>(ch - 48);
    }
  }
  return val;
}

@inline
function highestBit(mask: u64): i32 {
  return 63 - <i32>clz<u64>(mask);
}

@inline
function lowestBit(mask: u64): i32 {
  return <i32>ctz<u64>(mask);
}

// Pick highest-rank card across all suits in mask (tie-break: lower suit index)
function highestRankCard(mask: u64): i32 {
  let bestCard: i32 = -1;
  let bestRank: i32 = -1;
  for (let s = 0; s < 4; s++) {
    const sm = mask & SUIT_MASKS[s];
    if (sm != 0) {
      const c = highestBit(sm);
      const r = c - s * 13;
      if (r > bestRank) {
        bestRank = r;
        bestCard = c;
      }
    }
  }
  return bestCard;
}

// Pick lowest-rank card across all suits in mask (tie-break: lower suit index)
function lowestRankCard(mask: u64): i32 {
  let bestCard: i32 = -1;
  let bestRank: i32 = 99;
  for (let s = 0; s < 4; s++) {
    const sm = mask & SUIT_MASKS[s];
    if (sm != 0) {
      const c = lowestBit(sm);
      const r = c - s * 13;
      if (r < bestRank) {
        bestRank = r;
        bestCard = c;
      }
    }
  }
  return bestCard;
}

// ---------------------------------------------------------------------------
// Legal plays (exact Hearts Arena rules; JD is never barred on trick 1)
// ---------------------------------------------------------------------------

@inline
function legalPlaysMask(
  hand: u64,
  trickLen: i32,
  leadSuit: i32,
  heartsBroken: bool,
  trickNo: i32
): u64 {
  if (trickLen == 0) {
    if (trickNo == 1 && (hand & BIT_2C) != 0) {
      return BIT_2C;
    }
    if (!heartsBroken) {
      const nonHearts = hand & ~MASK_HEARTS;
      if (nonHearts != 0) return nonHearts;
    }
    return hand;
  }

  const inSuit = hand & SUIT_MASKS[leadSuit];
  if (inSuit != 0) return inSuit;

  if (trickNo == 1) {
    const safe = hand & ~POINT_MASK;
    if (safe != 0) return safe;
  }
  return hand;
}

// ---------------------------------------------------------------------------
// Upgraded Hard Pass Strategy (all C(13, 3) = 286 combinations)
// ---------------------------------------------------------------------------

function handDanger(hand: u64, omnibus: bool): f64 {
  let score: f64 = 0.0;

  const lowSpades = <i32>popcnt<u64>(hand & LOW_SPADES_MASK);

  // QS danger (mitigated by having low spades to cover)
  if ((hand & BIT_QS) != 0) {
    const qsDanger = 15.0 - <f64>lowSpades * 2.5;
    score += qsDanger > 4.0 ? qsDanger : 4.0;
  }

  // King / Ace of spades sit above QS
  const extraLow = lowSpades > 3 ? lowSpades - 3 : 0;
  let highSpadeDanger = 10.0 - <f64>extraLow * 1.5;
  if (highSpadeDanger < 5.5) highSpadeDanger = 5.5;
  if ((hand & BIT_KS) != 0) score += highSpadeDanger;
  if ((hand & BIT_AS) != 0) score += highSpadeDanger;

  // Per-card rank penalties across all 4 suits (matches site HardPassStrategy)
  let m = hand;
  while (m != 0) {
    const c = lowestBit(m);
    m &= m - 1;
    const s = c / 13;
    const rank2_14 = (c % 13) + 2;

    if (s == SUIT_HEARTS) {
      if (rank2_14 > 6) {
        score += <f64>(rank2_14 - 6) * 1.1;
      } else {
        score += <f64>rank2_14 * 0.03;
      }
    } else if (s == SUIT_CLUBS || s == SUIT_DIAMONDS) {
      if (rank2_14 >= 10) {
        score += <f64>(rank2_14 - 8) * 0.9;
      } else if (rank2_14 >= 7) {
        score += <f64>(rank2_14 - 6) * 0.25;
      } else {
        score += <f64>rank2_14 * 0.02;
      }
    } else if (rank2_14 < 12) {
      // Low spades monotonic tie-breaker
      score += <f64>rank2_14 * 0.03;
    }
  }

  if (omnibus) {
    // Under jack_of_diamonds=-10, keeping J♦ (with diamond guards) and high
    // diamonds to capture/protect J♦ outweighs their normal minor-suit danger.
    if ((hand & BIT_JD) != 0) {
      const otherDiamonds = <i32>popcnt<u64>((hand & MASK_DIAMONDS) & ~BIT_JD);
      const guard = otherDiamonds < 3 ? otherDiamonds : 3;
      score -= 10.0 + <f64>guard * 1.5;
    }
    if ((hand & BIT_AD) != 0) score -= 6.5;
    if ((hand & BIT_KD) != 0) score -= 5.5;
    if ((hand & BIT_QD) != 0) score -= 3.5;
  }

  // Suit void & short-suit bonuses (weighted so voiding rags doesn't outweigh dumping honors)
  const hasQS = (hand & BIT_QS) != 0;
  for (let s = 0; s < 4; s++) {
    const count = <i32>popcnt<u64>(hand & SUIT_MASKS[s]);
    if (count == 0) {
      if (s == SUIT_CLUBS || s == SUIT_DIAMONDS) score -= 4.5;
      else if (s == SUIT_SPADES) score -= 3.5;
      else score -= 2.0;
    } else if (count == 1) {
      if (s == SUIT_CLUBS || s == SUIT_DIAMONDS) score -= 2.5;
      else if (s == SUIT_SPADES && !hasQS) score -= 1.5;
    } else if (count == 2 && (s == SUIT_CLUBS || s == SUIT_DIAMONDS)) {
      score -= 0.8;
    }
  }

  return score;
}

@inline
function directionAdjustment(
  c0: i32,
  c1: i32,
  c2: i32,
  passedToSeat: i32
): f64 {
  if (passedToSeat == 1) {
    // Passing LEFT: prefer keeping 2♣, slightly cautious passing high hearts left
    let adj: f64 = 0.0;
    if (c0 == CARD_2C || c1 == CARD_2C || c2 == CARD_2C) adj += 0.35;
    if (cardSuit(c0) == SUIT_HEARTS && cardRank(c0) >= 10) adj += 0.15;
    if (cardSuit(c1) == SUIT_HEARTS && cardRank(c1) >= 10) adj += 0.15;
    if (cardSuit(c2) == SUIT_HEARTS && cardRank(c2) >= 10) adj += 0.15;
    return adj;
  }
  if (passedToSeat == 3) {
    // Passing RIGHT: favorable to pass high honors right
    let adj: f64 = 0.0;
    if (cardRank(c0) >= 10) adj -= 0.15;
    if (cardRank(c1) >= 10) adj -= 0.15;
    if (cardRank(c2) >= 10) adj -= 0.15;
    return adj;
  }
  return 0.0;
}

// ---------------------------------------------------------------------------
// Moon potential & threat heuristics
// ---------------------------------------------------------------------------

function moonScoreHandOnly(hand: u64): f64 {
  if (hand == 0) return 0.0;
  let score: f64 = 0.0;
  for (let s = 0; s < 4; s++) {
    const sm = (hand & SUIT_MASKS[s]) >> (<u64>(s * 13));
    const cnt = <i32>popcnt<u64>(sm);
    if (cnt == 0) score += 2.0;
    else if (cnt == 1) score += 1.0;

    if ((sm & (1 << 12)) != 0) score += 3.0; // Ace
    if ((sm & (1 << 11)) != 0) score += 2.0; // King
    if ((sm & (1 << 10)) != 0) score += 1.0; // Queen
    if ((sm & (1 << 9)) != 0) score += 0.5; // Jack
  }

  score += <f64>popcnt<u64>(hand & MASK_HEARTS) * 0.5;
  if ((hand & BIT_QS) != 0) score += 2.0;
  return score;
}

function moonScore(
  hand: u64,
  roundPenalties: StaticArray<i32>,
  player: i32
): f64 {
  const total =
    roundPenalties[0] +
    roundPenalties[1] +
    roundPenalties[2] +
    roundPenalties[3];
  const myPts = roundPenalties[player];
  if (total - myPts > 0) return 0.0;
  if (myPts >= 10) return MOON_THRESHOLD + 1.0;
  return moonScoreHandOnly(hand);
}

@inline
function findMoonThreat(roundPenalties: StaticArray<i32>): i32 {
  const total =
    roundPenalties[0] +
    roundPenalties[1] +
    roundPenalties[2] +
    roundPenalties[3];
  if (total < 10) return -1;
  for (let i = 0; i < 4; i++) {
    if (roundPenalties[i] == total) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Rollout strategies (zero-allocation bitmask implementations)
// ---------------------------------------------------------------------------

// Priority suit scratch for tiered safe leads
const LEAD_TIER = new StaticArray<i32>(3);

function mediumChoosePlay(
  legal: u64,
  trickLen: i32,
  leadSuit: i32,
  highCardInLead: i32,
  trickWinner: i32,
  heartsBroken: bool,
  simPlayedMask: u64,
  omnibus: bool,
  trickHasJD: bool,
  trickPenalties: i32,
  curSeat: i32,
  moonThreat: i32
): i32 {
  if (popcnt<u64>(legal) == 1) return lowestBit(legal);

  if (trickLen == 0) {
    // Tiered safe lead: safe non-point suits -> hearts (when broken) -> fallback
    const qsOut = (legal & BIT_QS) == 0 && (simPlayedMask & BIT_QS) == 0;
    let nTier: i32 = 0;

    // Tier 1: safe suits (Clubs, Diamonds, and Spades only if QS is already played & not held)
    if ((legal & MASK_CLUBS) != 0) LEAD_TIER[nTier++] = SUIT_CLUBS;
    if ((legal & MASK_DIAMONDS) != 0) LEAD_TIER[nTier++] = SUIT_DIAMONDS;
    if ((legal & MASK_SPADES) != 0 && !qsOut && (legal & BIT_QS) == 0) {
      LEAD_TIER[nTier++] = SUIT_SPADES;
    }

    // Tier 2: broken hearts
    if (nTier == 0 && heartsBroken && (legal & MASK_HEARTS) != 0) {
      LEAD_TIER[nTier++] = SUIT_HEARTS;
    }

    // Tier 3: fallback (risky spades or remaining hearts)
    if (nTier == 0) {
      if ((legal & MASK_SPADES) != 0) LEAD_TIER[nTier++] = SUIT_SPADES;
      if ((legal & MASK_HEARTS) != 0) LEAD_TIER[nTier++] = SUIT_HEARTS;
    }

    let bestSuit = LEAD_TIER[0];
    let bestCount = <i32>popcnt<u64>(legal & SUIT_MASKS[bestSuit]);
    for (let i = 1; i < nTier; i++) {
      const s = LEAD_TIER[i];
      const cnt = <i32>popcnt<u64>(legal & SUIT_MASKS[s]);
      if (cnt > bestCount) {
        bestCount = cnt;
        bestSuit = s;
      }
    }

    const suitMask = legal & SUIT_MASKS[bestSuit];
    let avoidMask = BIT_QS;
    if (omnibus) avoidMask |= BIT_JD;
    const preferred = suitMask & ~avoidMask;
    return lowestBit(preferred != 0 ? preferred : suitMask);
  }

  const inSuit = legal & SUIT_MASKS[leadSuit];
  if (inSuit != 0) {
    // Opponent moon defense: if a moon-threatening opponent is winning a trick
    // with points (or a heart lead), overtake to break their moon instead of ducking!
    if (
      moonThreat >= 0 &&
      moonThreat != curSeat &&
      trickWinner == moonThreat &&
      (trickPenalties > 0 || leadSuit == SUIT_HEARTS)
    ) {
      const aboveMask: u64 = ~(((<u64>1) << (highCardInLead + 1)) - 1);
      const breakMoon = inSuit & aboveMask & ~BIT_QS;
      if (breakMoon != 0) return highestBit(breakMoon);
    }

    // Omnibus awareness on a Diamonds trick: grab J♦ when profitable, protect J♦ when ducking
    if (omnibus && leadSuit == SUIT_DIAMONDS) {
      if (trickHasJD && trickPenalties <= 5) {
        const aboveMask: u64 = ~(((<u64>1) << (highCardInLead + 1)) - 1);
        const above = inSuit & aboveMask;
        if (above != 0) {
          return trickLen == 3 ? lowestBit(above) : highestBit(above);
        }
      }
      if (
        trickLen == 3 &&
        (inSuit & BIT_JD) != 0 &&
        CARD_JD > highCardInLead &&
        trickPenalties <= 5
      ) {
        return CARD_JD;
      }
    }

    // Following suit: duck with highest card below current winner
    let below = inSuit & (((<u64>1) << highCardInLead) - 1);
    if (below != 0) {
      if (omnibus && (below & BIT_JD) != 0 && (below & ~BIT_JD) != 0) {
        below &= ~BIT_JD;
      }
      return highestBit(below);
    }

    // Forced to overtake: never dump QS onto our own winning trick if another spade exists,
    // and under Omnibus avoid throwing J♦ into a losing spot when another diamond exists.
    let safeAbove = inSuit & ~BIT_QS;
    if (safeAbove == 0) return lowestBit(inSuit);
    if (omnibus && (safeAbove & BIT_JD) != 0 && (safeAbove & ~BIT_JD) != 0) {
      safeAbove &= ~BIT_JD;
    }
    if (leadSuit == SUIT_SPADES && trickLen < 3) {
      const underQs = safeAbove & LOW_SPADES_MASK;
      if (underQs != 0) return highestBit(underQs);
      return lowestBit(safeAbove);
    }
    return highestBit(safeAbove);
  }

  // Void in lead suit:
  // Opponent moon defense: do not feed penalty points to a moon-threatening winner!
  if (moonThreat >= 0 && moonThreat != curSeat && trickWinner == moonThreat) {
    let nonPenalty = legal & ~POINT_MASK;
    if (omnibus && (nonPenalty & BIT_JD) != 0 && (nonPenalty & ~BIT_JD) != 0) {
      nonPenalty &= ~BIT_JD;
    }
    if (nonPenalty != 0) return highestRankCard(nonPenalty);
  }

  // Normal dump priority: QS -> highest Heart -> KS/AS -> highest rank.
  // Under Omnibus, keep J♦ if any other card can be dumped.
  let dumpPool = legal;
  if (omnibus && (dumpPool & BIT_JD) != 0 && (dumpPool & ~BIT_JD) != 0) {
    dumpPool &= ~BIT_JD;
  }
  if ((dumpPool & BIT_QS) != 0) return CARD_QS;
  const hearts = dumpPool & MASK_HEARTS;
  if (hearts != 0) return highestBit(hearts);
  const highSpades = dumpPool & HIGH_SPADES_MASK;
  if (highSpades != 0) return highestBit(highSpades);
  return highestRankCard(dumpPool);
}

function moonChoosePlay(
  legal: u64,
  trickLen: i32,
  leadSuit: i32,
  highCardInLead: i32
): i32 {
  if (popcnt<u64>(legal) == 1) return lowestBit(legal);

  if (trickLen == 0) {
    // Lead highest card from suit maximizing (count, maxRank)
    let bestSuit: i32 = -1;
    let bestCount: i32 = -1;
    let bestMaxRank: i32 = -1;
    for (let s = 0; s < 4; s++) {
      const sm = legal & SUIT_MASKS[s];
      if (sm != 0) {
        const cnt = <i32>popcnt<u64>(sm);
        const maxRank = highestBit(sm) - s * 13;
        if (cnt > bestCount || (cnt == bestCount && maxRank > bestMaxRank)) {
          bestCount = cnt;
          bestMaxRank = maxRank;
          bestSuit = s;
        }
      }
    }
    return highestBit(legal & SUIT_MASKS[bestSuit]);
  }

  const inSuit = legal & SUIT_MASKS[leadSuit];
  if (inSuit != 0) {
    // Try to win with lowest card above highCardInLead; otherwise shed lowest
    const aboveMask: u64 = ~(((<u64>1) << (highCardInLead + 1)) - 1);
    const above = inSuit & aboveMask;
    if (above != 0) return lowestBit(above);
    return lowestBit(inSuit);
  }

  // Dumping when void: keep penalty cards if trying to shoot moon (or dump low non-penalty)
  const nonPenalty = legal & ~POINT_MASK;
  if (nonPenalty != 0) return lowestRankCard(nonPenalty);
  const hearts = legal & MASK_HEARTS;
  if (hearts != 0) return lowestBit(hearts);
  return lowestBit(legal);
}

// ---------------------------------------------------------------------------
// Preallocated simulation scratch buffers (zero GC churn)
// ---------------------------------------------------------------------------

const DET_HANDS = new StaticArray<u64>(4);
const SIM_HANDS = new StaticArray<u64>(4);
const SIM_ROUND_PENALTIES = new StaticArray<i32>(4);
const UNKNOWN_BUF = new StaticArray<i32>(52);
const OPP_NEED = new StaticArray<i32>(4);
const OPP_ORDER = new StaticArray<i32>(3);
const LEGAL_BUF = new StaticArray<i32>(13);
const CANDIDATE_NORM_TOTAL = new StaticArray<f64>(13);
const CANDIDATE_MOON_TOTAL = new StaticArray<f64>(13);
const PASS_CARDS_BUF = new StaticArray<i32>(13);

// ---------------------------------------------------------------------------
// Main Bot State
// ---------------------------------------------------------------------------

class HardBot {
  rng: Rng;

  // Game rules configured from INIT (defaults = Standard)
  jackOfDiamonds: i32 = 0; // 0 or -10
  moonSelf: bool = false; // false = others (+26 to others), true = self (-26 to shooter)
  endScore: i32 = 100; // 100 or 50

  myHand: u64 = 0;
  playedMask: u64 = 0;
  knownVoids: StaticArray<i32> = new StaticArray<i32>(4);
  roundPenalties: StaticArray<i32> = new StaticArray<i32>(4);
  jdWinner: i32 = -1;
  matchScores: StaticArray<i32> = new StaticArray<i32>(4);
  heartsBroken: bool = false;

  passedToSeat: i32 = -1;
  passedCardsMask: u64 = 0;

  trickNo: i32 = 0;
  trickLen: i32 = 0;
  trickPlayers: StaticArray<i32> = new StaticArray<i32>(4);
  trickCards: StaticArray<i32> = new StaticArray<i32>(4);

  constructor() {
    this.rng = new Rng(0x9E3779B97F4A7C15);
  }

  initFromLine(words: string[]): void {
    if (words.length >= 3) {
      this.rng = new Rng(parseU64(words[2]));
    }
    // Reset to Standard defaults before applying any key=value words
    this.jackOfDiamonds = 0;
    this.moonSelf = false;
    this.endScore = 100;

    for (let i = 3; i < words.length; i++) {
      const w = words[i];
      const eq = w.indexOf("=");
      if (eq < 0) continue; // Ignore non-key=value words like "std-1"
      const key = w.substring(0, eq);
      const val = w.substring(eq + 1);

      if (key == "jack_of_diamonds") {
        if (val == "0") this.jackOfDiamonds = 0;
        else if (val == "-10") this.jackOfDiamonds = -10;
        else this.logUnknownRule(key, val);
      } else if (key == "moon") {
        if (val == "others") this.moonSelf = false;
        else if (val == "self") this.moonSelf = true;
        else this.logUnknownRule(key, val);
      } else if (key == "end") {
        if (val == "100") this.endScore = 100;
        else if (val == "50") this.endScore = 50;
        else this.logUnknownRule(key, val);
      } else if (key == "pass") {
        if (
          val != "left_right_across_hold" &&
          val != "none" &&
          val != "left_right_across"
        ) {
          this.logUnknownRule(key, val);
        }
        // HAND always names the hand's pass direction directly
      } else {
        this.logUnknownRule(key, val);
      }
    }
  }

  private logUnknownRule(key: string, val: string): void {
    process.stderr.write(
      "ignoring " + key + "=" + val + " on INIT: this bot doesn't know it\n"
    );
  }

  resetHand(passDir: string): void {
    this.myHand = 0;
    this.playedMask = 0;
    this.heartsBroken = false;
    this.passedCardsMask = 0;
    this.jdWinner = -1;
    this.trickNo = 0;
    this.trickLen = 0;
    for (let i = 0; i < 4; i++) {
      this.knownVoids[i] = 0;
      this.roundPenalties[i] = 0;
    }
    if (passDir == "left") this.passedToSeat = 1;
    else if (passDir == "across") this.passedToSeat = 2;
    else if (passDir == "right") this.passedToSeat = 3;
    else this.passedToSeat = -1;
  }

  addHandCard(c: i32): void {
    if (c >= 0 && c < 52) {
      this.myHand |= (<u64>1) << c;
    }
  }

  startTrick(n: i32): void {
    this.trickNo = n;
    this.trickLen = 0;
  }

  recordPlay(seat: i32, card: i32): void {
    if (card < 0 || card >= 52) return;
    if (this.trickLen > 0) {
      const leadSuit = cardSuit(this.trickCards[0]);
      if (cardSuit(card) != leadSuit) {
        this.knownVoids[seat] |= 1 << leadSuit;
      }
    }
    if (cardSuit(card) == SUIT_HEARTS) {
      this.heartsBroken = true;
    }
    this.playedMask |= (<u64>1) << card;
    if (this.trickLen < 4) {
      this.trickPlayers[this.trickLen] = seat;
      this.trickCards[this.trickLen] = card;
      this.trickLen++;
    }
  }

  private applyTrickEndCard(winner: i32, c: i32): i32 {
    if (c < 0 || c >= 52) return 0;
    this.playedMask |= (<u64>1) << c;
    if (c == CARD_JD && winner >= 0 && winner < 4) {
      this.jdWinner = winner;
    }
    if (cardSuit(c) == SUIT_HEARTS) {
      this.heartsBroken = true;
      return 1;
    }
    if (c == CARD_QS) return 13;
    return 0;
  }

  recordTrickEnd(winner: i32, c0: i32, c1: i32, c2: i32, c3: i32): void {
    const pts =
      this.applyTrickEndCard(winner, c0) +
      this.applyTrickEndCard(winner, c1) +
      this.applyTrickEndCard(winner, c2) +
      this.applyTrickEndCard(winner, c3);
    if (winner >= 0 && winner < 4) {
      this.roundPenalties[winner] += pts;
    }
  }

  choosePass(): string {
    let n: i32 = 0;
    let m = this.myHand;
    while (m != 0) {
      const c = lowestBit(m);
      PASS_CARDS_BUF[n++] = c;
      m &= m - 1;
    }

    let bi: i32 = PASS_CARDS_BUF[0];
    let bj: i32 = PASS_CARDS_BUF[1];
    let bk: i32 = PASS_CARDS_BUF[2];

    // Preserve strong moon-shooting hands instead of breaking them apart
    if (moonScoreHandOnly(this.myHand) >= PASS_MOON_THRESHOLD) {
      let bestMoon: f64 = -1e30;
      for (let i = 0; i < n; i++) {
        const ci = PASS_CARDS_BUF[i];
        const biBit = (<u64>1) << ci;
        const ri = cardRank(ci) + 2;
        for (let j = i + 1; j < n; j++) {
          const cj = PASS_CARDS_BUF[j];
          const bijBit = biBit | ((<u64>1) << cj);
          const rij = ri + cardRank(cj) + 2;
          for (let k = j + 1; k < n; k++) {
            const ck = PASS_CARDS_BUF[k];
            const tripleBit = bijBit | ((<u64>1) << ck);
            const rankSum = rij + cardRank(ck) + 2;
            const moonVal =
              moonScoreHandOnly(this.myHand ^ tripleBit) - <f64>rankSum * 0.05;
            if (moonVal > bestMoon) {
              bestMoon = moonVal;
              bi = ci;
              bj = cj;
              bk = ck;
            }
          }
        }
      }
    } else {
      const omnibus = this.jackOfDiamonds < 0;
      let bestScore: f64 = 1e30;

      for (let i = 0; i < n; i++) {
        const ci = PASS_CARDS_BUF[i];
        const biBit = (<u64>1) << ci;
        for (let j = i + 1; j < n; j++) {
          const cj = PASS_CARDS_BUF[j];
          const bijBit = biBit | ((<u64>1) << cj);
          for (let k = j + 1; k < n; k++) {
            const ck = PASS_CARDS_BUF[k];
            const tripleBit = bijBit | ((<u64>1) << ck);
            const danger =
              handDanger(this.myHand ^ tripleBit, omnibus) +
              directionAdjustment(ci, cj, ck, this.passedToSeat);
            if (danger < bestScore) {
              bestScore = danger;
              bi = ci;
              bj = cj;
              bk = ck;
            }
          }
        }
      }
    }

    const passMask = ((<u64>1) << bi) | ((<u64>1) << bj) | ((<u64>1) << bk);
    this.myHand &= ~passMask;
    this.passedCardsMask = passMask;
    return formatCard(bi) + " " + formatCard(bj) + " " + formatCard(bk);
  }

  /**
   * Prune runs of strategically equivalent legal cards into LEGAL_BUF.
   * Two legal cards of the same suit are equivalent if neither is Q♠ (nor J♦
   * under Omnibus) and every rank strictly between them is already in our hand
   * or in completed tricks (cards on the current trick are NOT counted as
   * known-between because straddling them changes who wins this trick).
   */
  private extractPrunedCandidates(legal: u64): i32 {
    const omnibus = this.jackOfDiamonds < 0;
    let currentTrickMask: u64 = 0;
    for (let i = 0; i < this.trickLen; i++) {
      currentTrickMask |= (<u64>1) << this.trickCards[i];
    }
    const knownBetweenMask = this.myHand | (this.playedMask & ~currentTrickMask);

    let nOut: i32 = 0;
    for (let s = 0; s < 4; s++) {
      let sm = legal & SUIT_MASKS[s];
      if (sm == 0) continue;
      let prev: i32 = -1;
      while (sm != 0) {
        const c = lowestBit(sm);
        sm &= sm - 1;
        const special =
          c == CARD_QS ||
          prev == CARD_QS ||
          (omnibus && (c == CARD_JD || prev == CARD_JD));
        if (prev < 0 || special) {
          LEGAL_BUF[nOut++] = c;
          prev = c;
          continue;
        }
        // Check if every bit strictly between prev and c is set in knownBetweenMask
        const betweenMask: u64 =
          (((<u64>1) << c) - 1) & ~(((<u64>1) << (prev + 1)) - 1);
        if ((betweenMask & ~knownBetweenMask) == 0) {
          continue;
        }
        LEGAL_BUF[nOut++] = c;
        prev = c;
      }
    }
    return nOut;
  }

  private determinize(): void {
    const mySize = <i32>popcnt<u64>(this.myHand);
    let inTrickMask: i32 = 0;
    for (let i = 0; i < this.trickLen; i++) {
      inTrickMask |= 1 << this.trickPlayers[i];
    }

    DET_HANDS[0] = this.myHand;
    DET_HANDS[1] = 0;
    DET_HANDS[2] = 0;
    DET_HANDS[3] = 0;

    for (let j = 1; j < 4; j++) {
      OPP_NEED[j] = (inTrickMask & (1 << j)) != 0 ? mySize - 1 : mySize;
    }

    // All cards not in our hand and not yet played in completed or current tricks
    let unknownMask = ALL_52_MASK & ~this.myHand & ~this.playedMask;

    // Pin any still-unplayed cards we passed to the recipient seat
    if (this.passedToSeat >= 1 && this.passedToSeat <= 3) {
      const pinned = this.passedCardsMask & unknownMask;
      const pinCnt = <i32>popcnt<u64>(pinned);
      if (pinCnt > 0 && pinCnt <= OPP_NEED[this.passedToSeat]) {
        DET_HANDS[this.passedToSeat] |= pinned;
        OPP_NEED[this.passedToSeat] -= pinCnt;
        unknownMask &= ~pinned;
      }
    }

    // Unpack unknownMask into UNKNOWN_BUF and Fisher-Yates shuffle
    let nUnknown: i32 = 0;
    let m = unknownMask;
    while (m != 0) {
      UNKNOWN_BUF[nUnknown++] = lowestBit(m);
      m &= m - 1;
    }
    for (let i = nUnknown - 1; i > 0; i--) {
      const j = this.rng.nextInt(i + 1);
      const tmp = UNKNOWN_BUF[i];
      UNKNOWN_BUF[i] = UNKNOWN_BUF[j];
      UNKNOWN_BUF[j] = tmp;
    }

    // Sort opponents [1, 2, 3] by descending number of known void suits
    OPP_ORDER[0] = 1;
    OPP_ORDER[1] = 2;
    OPP_ORDER[2] = 3;
    for (let a = 0; a < 2; a++) {
      for (let b = a + 1; b < 3; b++) {
        const va = popcnt<i32>(this.knownVoids[OPP_ORDER[a]]);
        const vb = popcnt<i32>(this.knownVoids[OPP_ORDER[b]]);
        if (vb > va) {
          const t = OPP_ORDER[a];
          OPP_ORDER[a] = OPP_ORDER[b];
          OPP_ORDER[b] = t;
        }
      }
    }

    let usedMask: u64 = 0;
    for (let idx = 0; idx < 3; idx++) {
      const seat = OPP_ORDER[idx];
      let need = OPP_NEED[seat];
      if (need <= 0) continue;

      const voidSuits = this.knownVoids[seat];
      let hand: u64 = DET_HANDS[seat];

      // First pass: deal only non-void cards
      for (let i = 0; i < nUnknown && need > 0; i++) {
        const c = UNKNOWN_BUF[i];
        const bit = (<u64>1) << c;
        if ((usedMask & bit) == 0 && (voidSuits & (1 << cardSuit(c))) == 0) {
          hand |= bit;
          usedMask |= bit;
          need--;
        }
      }

      // Relax void constraint if unsatisfiable (rare)
      if (need > 0) {
        for (let i = 0; i < nUnknown && need > 0; i++) {
          const c = UNKNOWN_BUF[i];
          const bit = (<u64>1) << c;
          if ((usedMask & bit) == 0) {
            hand |= bit;
            usedMask |= bit;
            need--;
          }
        }
      }

      DET_HANDS[seat] = hand;
    }
  }

  private simulateAfterPlay(firstCard: i32, moonMode: bool): f64 {
    for (let i = 0; i < 4; i++) {
      SIM_HANDS[i] = DET_HANDS[i];
      SIM_ROUND_PENALTIES[i] = this.roundPenalties[i];
    }

    const omnibus = this.jackOfDiamonds < 0;
    let simJdWinner = this.jdWinner;
    let simTrickNo = this.trickNo;
    let simTrickLen = this.trickLen;
    let simHeartsBroken = this.heartsBroken;
    let simPlayed = this.playedMask;

    let leadSuit: i32 = 0;
    let highCard: i32 = -1;
    let trickWinner: i32 = 0;
    let trickPts: i32 = 0;
    let trickHasJD: bool = false;

    // Replay current trick prefix already on table
    for (let i = 0; i < simTrickLen; i++) {
      const p = this.trickPlayers[i];
      const c = this.trickCards[i];
      const s = cardSuit(c);
      if (i == 0) {
        leadSuit = s;
        highCard = c;
        trickWinner = p;
      } else if (s == leadSuit && c > highCard) {
        highCard = c;
        trickWinner = p;
      }
      if (s == SUIT_HEARTS) trickPts += 1;
      else if (c == CARD_QS) trickPts += 13;
      else if (c == CARD_JD) trickHasJD = true;
    }

    // Apply seat 0's candidate card
    let curSeat: i32 = 0;
    let card = firstCard;

    for (;;) {
      const bit = (<u64>1) << card;
      SIM_HANDS[curSeat] &= ~bit;
      simPlayed |= bit;

      const s = cardSuit(card);
      if (s == SUIT_HEARTS) {
        simHeartsBroken = true;
        trickPts += 1;
      } else if (card == CARD_QS) {
        trickPts += 13;
      } else if (card == CARD_JD) {
        trickHasJD = true;
      }

      if (simTrickLen == 0) {
        leadSuit = s;
        highCard = card;
        trickWinner = curSeat;
      } else if (s == leadSuit && card > highCard) {
        highCard = card;
        trickWinner = curSeat;
      }
      simTrickLen++;

      if (simTrickLen == 4) {
        SIM_ROUND_PENALTIES[trickWinner] += trickPts;
        if (trickHasJD) simJdWinner = trickWinner;
        curSeat = trickWinner;
        simTrickLen = 0;
        simTrickNo++;
        trickPts = 0;
        trickHasJD = false;
        highCard = -1;
        if (simTrickNo > 13) break;
      } else {
        curSeat = (curSeat + 1) & 3;
      }

      const hand = SIM_HANDS[curSeat];
      if (hand == 0) break;

      const legal = legalPlaysMask(
        hand,
        simTrickLen,
        leadSuit,
        simHeartsBroken,
        simTrickNo
      );
      if (legal == 0) break;

      const moonThreat = findMoonThreat(SIM_ROUND_PENALTIES);
      if ((moonMode && curSeat == 0) || curSeat == moonThreat) {
        card = moonChoosePlay(legal, simTrickLen, leadSuit, highCard);
      } else {
        card = mediumChoosePlay(
          legal,
          simTrickLen,
          leadSuit,
          highCard,
          trickWinner,
          simHeartsBroken,
          simPlayed,
          omnibus,
          trickHasJD,
          trickPts,
          curSeat,
          moonThreat
        );
      }
    }

    // Evaluate round & match outcome (lower = better).
    // Supports Standard, Omnibus (jack_of_diamonds=-10), Moon -26 (moon=self),
    // and end=50 / end=100 with unique-lowest-score 1st-place win check.
    let moonSeat: i32 = -1;
    for (let i = 0; i < 4; i++) {
      if (SIM_ROUND_PENALTIES[i] == 26) {
        moonSeat = i;
        break;
      }
    }

    let myPts: i32 = 0;
    let bestOppScore: i32 = 1000000;
    let myNewTotal: i32 = 0;
    let maxNewTotal: i32 = -1000000;
    let minNewTotal: i32 = 1000000;
    let minCount: i32 = 0;

    for (let i = 0; i < 4; i++) {
      let awarded: i32;
      if (moonSeat >= 0) {
        if (this.moonSelf) {
          awarded = i == moonSeat ? -26 : 0;
        } else {
          awarded = i == moonSeat ? 0 : 26;
        }
      } else {
        awarded = SIM_ROUND_PENALTIES[i];
      }
      if (this.jackOfDiamonds != 0 && simJdWinner == i) {
        awarded += this.jackOfDiamonds;
      }

      const tot = this.matchScores[i] + awarded;
      if (i == 0) {
        myPts = awarded;
        myNewTotal = tot;
      } else if (tot < bestOppScore) {
        bestOppScore = tot;
      }
      if (tot > maxNewTotal) maxNewTotal = tot;
      if (tot < minNewTotal) {
        minNewTotal = tot;
        minCount = 1;
      } else if (tot == minNewTotal) {
        minCount++;
      }
    }

    // If the match ends this hand (someone >= endScore and unique lowest),
    // strongly reward winning 1st place and penalize losing.
    let cost: f64 = <f64>myPts;
    if (maxNewTotal >= this.endScore && minCount == 1) {
      if (myNewTotal == minNewTotal) {
        cost -= 100.0;
      } else {
        cost += 100.0;
      }
    } else {
      // Gentle lead-relative adjustment: prefer points landing on the closest
      // threat (lowest-scoring opponent) rather than a trailing player.
      cost += <f64>(myNewTotal - bestOppScore) * 0.12;
    }
    return cost;
  }

  choosePlay(fuelDecision: u64, fuelHand: u64): string {
    const leadSuit = this.trickLen > 0 ? cardSuit(this.trickCards[0]) : 0;
    const legal = legalPlaysMask(
      this.myHand,
      this.trickLen,
      leadSuit,
      this.heartsBroken,
      this.trickNo
    );

    const nLegal = this.extractPrunedCandidates(legal);

    let chosen: i32;
    if (nLegal == 1) {
      chosen = LEGAL_BUF[0];
    } else if (fuelDecision < 400_000_000 || fuelHand < 400_000_000) {
      // Emergency fuel guard: instant Medium heuristic play
      let highCard: i32 = -1;
      let trickWinner: i32 = 0;
      let trickHasJD: bool = false;
      let trickPts: i32 = 0;
      if (this.trickLen > 0) {
        highCard = this.trickCards[0];
        trickWinner = this.trickPlayers[0];
        for (let i = 0; i < this.trickLen; i++) {
          const c = this.trickCards[i];
          if (cardSuit(c) == leadSuit && c > highCard) {
            highCard = c;
            trickWinner = this.trickPlayers[i];
          }
          if (c == CARD_JD) trickHasJD = true;
          else if (cardSuit(c) == SUIT_HEARTS) trickPts += 1;
          else if (c == CARD_QS) trickPts += 13;
        }
      }
      chosen = mediumChoosePlay(
        legal,
        this.trickLen,
        leadSuit,
        highCard,
        trickWinner,
        this.heartsBroken,
        this.playedMask,
        this.jackOfDiamonds < 0,
        trickHasJD,
        trickPts,
        0,
        findMoonThreat(this.roundPenalties)
      );
    } else {
      // Adaptive world count paced strictly by fuel (no wall-clock in WASI).
      // Equivalent-card pruning + Common Random Numbers lets us run deeper
      // search while staying comfortably within ~10-15% of the hand fuel budget.
      const tryMoon =
        moonScore(this.myHand, this.roundPenalties, 0) >= MOON_THRESHOLD;

      let numWorlds: i32 = tryMoon ? 400 : 750;
      if (fuelHand < 1_500_000_000) numWorlds = 60;
      else if (fuelHand < 3_000_000_000) numWorlds = 150;
      else if (fuelHand < 5_000_000_000) numWorlds = tryMoon ? 220 : 350;

      for (let idx = 0; idx < nLegal; idx++) {
        CANDIDATE_NORM_TOTAL[idx] = 0.0;
        CANDIDATE_MOON_TOTAL[idx] = 0.0;
      }

      for (let w = 0; w < numWorlds; w++) {
        this.determinize();
        for (let idx = 0; idx < nLegal; idx++) {
          const candidate = LEGAL_BUF[idx];
          CANDIDATE_NORM_TOTAL[idx] += this.simulateAfterPlay(candidate, false);
          if (tryMoon) {
            CANDIDATE_MOON_TOTAL[idx] += this.simulateAfterPlay(candidate, true);
          }
        }
      }

      let bestCard = LEGAL_BUF[0];
      let bestAvg: f64 = 1e30;
      const invW = 1.0 / <f64>numWorlds;

      for (let idx = 0; idx < nLegal; idx++) {
        let avg = CANDIDATE_NORM_TOTAL[idx] * invW;
        if (tryMoon) {
          const moonAvg = CANDIDATE_MOON_TOTAL[idx] * invW;
          if (moonAvg < avg) avg = moonAvg;
        }
        if (avg < bestAvg) {
          bestAvg = avg;
          bestCard = LEGAL_BUF[idx];
        }
      }
      chosen = bestCard;
    }

    this.myHand &= ~((<u64>1) << chosen);
    this.recordPlay(0, chosen);
    return formatCard(chosen);
  }
}

// ---------------------------------------------------------------------------
// Line-buffered stdin reader & protocol loop (matches arena kit shim)
// ---------------------------------------------------------------------------

class Lines {
  private pending: string = "";
  private chunk: ArrayBuffer = new ArrayBuffer(4096);
  private ended: bool = false;

  next(): string | null {
    let end = this.pending.indexOf("\n");
    while (end < 0 && !this.ended) {
      const read = process.stdin.read(this.chunk);
      if (read <= 0) this.ended = true;
      else this.pending += String.UTF8.decode(this.chunk.slice(0, read));
      end = this.pending.indexOf("\n");
    }
    if (end < 0) {
      const last = this.pending;
      this.pending = "";
      return last.length > 0 ? last : null;
    }
    const line = this.pending.substring(0, end);
    this.pending = this.pending.substring(end + 1);
    return line.endsWith("\r") ? line.substring(0, line.length - 1) : line;
  }
}

function reply(line: string): void {
  process.stdout.write(line + "\n");
}

function main(): void {
  const lines = new Lines();
  const bot = new HardBot();

  for (;;) {
    const line = lines.next();
    if (line == null) return;
    const words = line.split(" ").filter((w: string) => w.length > 0);
    if (words.length == 0) continue;

    const cmd = words[0];
    if (cmd == "INIT") {
      bot.initFromLine(words);
    } else if (cmd == "HAND" && words.length >= 3) {
      bot.resetHand(words[2]);
    } else if (cmd == "CARDS" || cmd == "RECEIVED") {
      for (let i = 1; i < words.length; i++) {
        bot.addHandCard(parseCard(words[i]));
      }
    } else if (cmd == "SCORES" && words.length == 5) {
      for (let i = 0; i < 4; i++) {
        bot.matchScores[i] = I32.parseInt(words[i + 1]);
      }
    } else if (cmd == "TRICK" && words.length == 2) {
      bot.startTrick(I32.parseInt(words[1]));
    } else if (cmd == "PLAYED" && words.length == 3) {
      bot.recordPlay(I32.parseInt(words[1]), parseCard(words[2]));
    } else if (cmd == "TRICK_END" && words.length == 6) {
      bot.recordTrickEnd(
        I32.parseInt(words[1]),
        parseCard(words[2]),
        parseCard(words[3]),
        parseCard(words[4]),
        parseCard(words[5])
      );
    } else if (cmd == "PASS_REQUEST") {
      reply("PASS " + bot.choosePass());
    } else if (cmd == "YOUR_TURN") {
      const fuelDec = words.length >= 2 ? parseU64(words[1]) : 2_000_000_000;
      const fuelHand = words.length >= 3 ? parseU64(words[2]) : 10_000_000_000;
      reply("PLAY " + bot.choosePlay(fuelDec, fuelHand));
    } else if (cmd == "GAME_END") {
      return;
    }
  }
}

main();
