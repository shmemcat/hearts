import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BOT_WASM = path.join(ROOT, "build", "bot.wasm");
const KIT_DIR = path.join(ROOT, "hearts-arena-kit");

const SUITS = ["C", "D", "S", "H"];
const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"];
const DECK = [];
for (const s of SUITS) {
  for (const r of RANKS) DECK.push(r + s);
}

function rankVal(card) {
  return RANKS.indexOf(card[0]);
}
function suitOf(card) {
  return card[1];
}
function isPointCard(card) {
  return card[1] === "H" || card === "QS";
}
function cardPoints(card) {
  if (card[1] === "H") return 1;
  if (card === "QS") return 13;
  return 0;
}
function sortCards(cards) {
  return [...cards].sort((a, b) => {
    const sd = SUITS.indexOf(a[1]) - SUITS.indexOf(b[1]);
    return sd !== 0 ? sd : rankVal(a) - rankVal(b);
  });
}

// Deterministic xorshift64* PRNG for repeatable deals
class Prng {
  constructor(seed) {
    this.s = BigInt(seed) || 0x9e3779b97f4a7c15n;
  }
  next() {
    let x = this.s;
    x ^= (x >> 12n) & 0xffffffffffffffffn;
    x ^= (x << 25n) & 0xffffffffffffffffn;
    x ^= (x >> 27n) & 0xffffffffffffffffn;
    this.s = x;
    return (x * 0x2545f4914f6cdd1dn) & 0xffffffffffffffffn;
  }
  nextInt(bound) {
    return Number(this.next() % BigInt(bound));
  }
}

function dealHands(rng) {
  const deck = [...DECK];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = rng.nextInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return [
    sortCards(deck.slice(0, 13)),
    sortCards(deck.slice(13, 26)),
    sortCards(deck.slice(26, 39)),
    sortCards(deck.slice(39, 52)),
  ];
}

function legalPlays(hand, trick, heartsBroken, trickNo) {
  if (trick.length === 0) {
    if (trickNo === 1) return ["2C"];
    if (!heartsBroken) {
      const nonH = hand.filter((c) => suitOf(c) !== "H");
      if (nonH.length > 0) return nonH;
    }
    return [...hand];
  }
  const leadSuit = suitOf(trick[0].card);
  const inSuit = hand.filter((c) => suitOf(c) === leadSuit);
  if (inSuit.length > 0) return inSuit;
  if (trickNo === 1) {
    const safe = hand.filter((c) => !isPointCard(c));
    if (safe.length > 0) return safe;
  }
  return [...hand];
}

class WasiBotProcess {
  constructor(wasmPath, name) {
    this.name = name;
    this.sab = new SharedArrayBuffer(16 + 65536);
    this.ctrl = new Int32Array(this.sab, 0, 4);
    this.buf = new Uint8Array(this.sab, 16);
    this.worker = new Worker(path.join(__dirname, "wasi-worker.mjs"), {
      workerData: { wasmPath, sab: this.sab },
    });
    this.lineQueue = [];
    this.waiters = [];
    this.exited = null;
    this.exitWaiters = [];
    this.worker.on("message", (msg) => {
      if (msg.type === "line") {
        if (this.waiters.length > 0) {
          this.waiters.shift().resolve(msg.line);
        } else {
          this.lineQueue.push(msg.line);
        }
      } else if (msg.type === "exit") {
        this.exited = msg;
        while (this.waiters.length > 0) {
          this.waiters.shift().reject(new Error(`${this.name} exited early (code=${msg.code}) stderr=${msg.stderr}`));
        }
        while (this.exitWaiters.length > 0) {
          this.exitWaiters.shift().resolve(msg);
        }
      } else if (msg.type === "error") {
        const err = new Error(`${this.name} crashed: ${msg.message} stderr=${msg.stderr}`);
        while (this.waiters.length > 0) this.waiters.shift().reject(err);
        while (this.exitWaiters.length > 0) this.exitWaiters.shift().reject(err);
      }
    });
  }

  sendBlock(lines) {
    const bytes = new TextEncoder().encode(lines.join("\n") + "\n");
    while (Atomics.load(this.ctrl, 0) !== 0) {
      Atomics.wait(this.ctrl, 0, 1, 1);
    }
    this.buf.set(bytes, 0);
    Atomics.store(this.ctrl, 1, bytes.length);
    Atomics.store(this.ctrl, 0, 1);
    Atomics.notify(this.ctrl, 0, 1);
  }

  readLine(timeoutMs = 15000) {
    if (this.lineQueue.length > 0) {
      return Promise.resolve(this.lineQueue.shift());
    }
    if (this.exited) {
      return Promise.reject(new Error(`${this.name} already exited (code=${this.exited.code})`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${this.name} timed out waiting for output`));
      }, timeoutMs);
      this.waiters.push({
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  async close() {
    while (Atomics.load(this.ctrl, 0) !== 0 && !this.exited) {
      Atomics.wait(this.ctrl, 0, 1, 1);
    }
    Atomics.store(this.ctrl, 0, 2);
    Atomics.notify(this.ctrl, 0, 1);
    if (!this.exited) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${this.name} failed to exit on GAME_END`)), 5000);
        this.exitWaiters.push({
          resolve: (v) => {
            clearTimeout(t);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(t);
            reject(e);
          },
        });
      });
    }
    await this.worker.terminate();
    if (this.exited.code !== 0) {
      throw new Error(`${this.name} exited with code ${this.exited.code}: ${this.exited.stderr}`);
    }
    return this.exited;
  }
}

function relSeat(absSeat, viewerSeat) {
  return (absSeat - viewerSeat + 4) % 4;
}

function relativeScores(scores, viewerSeat) {
  return [0, 1, 2, 3].map((r) => scores[(viewerSeat + r) % 4]);
}

async function playGame(seatConfigs, dealSeed, rules = {}) {
  const {
    initWords = ["std-1"],
    jackOfDiamonds = 0,
    moonSelf = false,
    endScore = 100,
    passRule = "left_right_across_hold",
  } = rules;
  const rng = new Prng(dealSeed);
  const bots = seatConfigs.map((c) => new WasiBotProcess(c.wasm, c.name));
  const pending = [[], [], [], []];
  const scores = [0, 0, 0, 0];
  const passDirs =
    passRule === "none"
      ? ["hold"]
      : passRule === "left_right_across"
        ? ["left", "right", "across"]
        : ["left", "right", "across", "hold"];
  let botDecisionMs = 0;
  let botDecisions = 0;
  let maxDecisionMs = 0;
  let handsPlayed = 0;
  let targetStderr = "";

  try {
    for (let s = 0; s < 4; s++) {
      const seatSeed = (BigInt(dealSeed) ^ (BigInt(s + 1) * 0x9e3779b97f4a7c15n)) & 0xffffffffffffffffn;
      pending[s].push(`INIT 0 ${seatSeed.toString()} ${initWords.join(" ")}`);
    }

    for (let handNo = 1; ; handNo++) {
      handsPlayed = handNo;
      const dir = passDirs[(handNo - 1) % passDirs.length];
      const hands = dealHands(rng);

      for (let s = 0; s < 4; s++) {
        pending[s].push(`HAND ${handNo} ${dir}`);
        pending[s].push(`CARDS ${hands[s].join(" ")}`);
        pending[s].push(`SCORES ${relativeScores(scores, s).join(" ")}`);
      }

      // Pass phase
      if (dir !== "hold") {
        const passes = [null, null, null, null];
        for (let s = 0; s < 4; s++) {
          pending[s].push(`PASS_REQUEST 2000000000 10000000000`);
          const t0 = performance.now();
          bots[s].sendBlock(pending[s]);
          pending[s] = [];
          const line = await bots[s].readLine();
          const dt = performance.now() - t0;
          if (seatConfigs[s].isTarget) {
            botDecisionMs += dt;
            botDecisions++;
            if (dt > maxDecisionMs) maxDecisionMs = dt;
          }
          const parts = line.trim().split(/\s+/);
          if (parts.length !== 4 || parts[0] !== "PASS") {
            throw new Error(`Seat ${s} (${seatConfigs[s].name}) malformed pass: ${line}`);
          }
          const cards = parts.slice(1);
          if (new Set(cards).size !== 3 || !cards.every((c) => hands[s].includes(c))) {
            throw new Error(`Seat ${s} (${seatConfigs[s].name}) illegal pass: ${line} from ${hands[s].join(" ")}`);
          }
          passes[s] = cards;
        }
        const offset = dir === "left" ? 1 : dir === "right" ? 3 : 2;
        for (let s = 0; s < 4; s++) {
          hands[s] = hands[s].filter((c) => !passes[s].includes(c));
        }
        for (let s = 0; s < 4; s++) {
          const recvFrom = (s - offset + 4) % 4;
          const got = passes[recvFrom];
          hands[s] = sortCards([...hands[s], ...got]);
          pending[s].push(`RECEIVED ${got.join(" ")}`);
        }
      }

      // Play 13 tricks
      let heartsBroken = false;
      const roundPts = [0, 0, 0, 0];
      let jdWinner = -1;
      let leader = hands.findIndex((h) => h.includes("2C"));

      for (let trickNo = 1; trickNo <= 13; trickNo++) {
        for (let s = 0; s < 4; s++) {
          pending[s].push(`TRICK ${trickNo}`);
        }
        const trick = [];
        for (let offset = 0; offset < 4; offset++) {
          const s = (leader + offset) % 4;
          const legal = legalPlays(hands[s], trick, heartsBroken, trickNo);
          pending[s].push(`YOUR_TURN 2000000000 10000000000`);
          const t0 = performance.now();
          bots[s].sendBlock(pending[s]);
          pending[s] = [];
          const line = await bots[s].readLine();
          const dt = performance.now() - t0;
          if (seatConfigs[s].isTarget) {
            botDecisionMs += dt;
            botDecisions++;
            if (dt > maxDecisionMs) maxDecisionMs = dt;
          }
          const parts = line.trim().split(/\s+/);
          if (parts.length !== 2 || parts[0] !== "PLAY") {
            throw new Error(`Seat ${s} (${seatConfigs[s].name}) malformed play: ${line}`);
          }
          const card = parts[1];
          if (!legal.includes(card)) {
            throw new Error(
              `Seat ${s} (${seatConfigs[s].name}) ILLEGAL play ${card} on trick ${trickNo}; legal=[${legal.join(",")}] hand=[${hands[s].join(",")}] trick=[${trick.map((t) => `${t.seat}:${t.card}`).join(",")}] heartsBroken=${heartsBroken}`
            );
          }
          hands[s] = hands[s].filter((c) => c !== card);
          if (suitOf(card) === "H") heartsBroken = true;
          trick.push({ seat: s, card });

          for (let other = 0; other < 4; other++) {
            if (other !== s) {
              pending[other].push(`PLAYED ${relSeat(s, other)} ${card}`);
            }
          }
        }

        const leadSuit = suitOf(trick[0].card);
        let winEntry = trick[0];
        let pts = 0;
        let hasJD = false;
        for (const entry of trick) {
          pts += cardPoints(entry.card);
          if (entry.card === "JD") hasJD = true;
          if (suitOf(entry.card) === leadSuit && rankVal(entry.card) > rankVal(winEntry.card)) {
            winEntry = entry;
          }
        }
        roundPts[winEntry.seat] += pts;
        if (hasJD) jdWinner = winEntry.seat;
        leader = winEntry.seat;
        const playOrderCards = trick.map((t) => t.card).join(" ");
        for (let s = 0; s < 4; s++) {
          pending[s].push(`TRICK_END ${relSeat(winEntry.seat, s)} ${playOrderCards}`);
        }
      }

      // Apply round scoring (shoot the moon + optional J♦ = -10)
      const moonSeat = roundPts.findIndex((p) => p === 26);
      const handAwarded =
        moonSeat >= 0
          ? [0, 1, 2, 3].map((s) =>
              moonSelf ? (s === moonSeat ? -26 : 0) : s === moonSeat ? 0 : 26
            )
          : [...roundPts];
      if (jackOfDiamonds !== 0 && jdWinner >= 0) {
        handAwarded[jdWinner] += jackOfDiamonds;
      }
      for (let s = 0; s < 4; s++) scores[s] += handAwarded[s];
      for (let s = 0; s < 4; s++) {
        pending[s].push(`HAND_END ${relativeScores(handAwarded, s).join(" ")}`);
      }

      // Match end check: >= endScore and unique lowest score
      if (scores.some((sc) => sc >= endScore)) {
        const minScore = Math.min(...scores);
        const winners = scores
          .map((sc, i) => (sc === minScore ? i : -1))
          .filter((i) => i >= 0);
        if (winners.length === 1) {
          for (let s = 0; s < 4; s++) {
            pending[s].push(`GAME_END ${relativeScores(scores, s).join(" ")}`);
            bots[s].sendBlock(pending[s]);
            pending[s] = [];
          }
          for (let s = 0; s < 4; s++) {
            const exited = await bots[s].close();
            if (seatConfigs[s].isTarget) targetStderr = exited.stderr;
          }
          return {
            winnerSeat: winners[0],
            scores,
            handsPlayed,
            avgDecisionMs: botDecisionMs / Math.max(1, botDecisions),
            maxDecisionMs,
            targetStderr,
          };
        }
      }
    }
  } catch (err) {
    for (const b of bots) {
      try {
        await b.worker.terminate();
      } catch {}
    }
    throw err;
  }
}

async function verifyMediumFollowAvoidsQsSelfDump() {
  const cases = [
    {
      label: "2nd seat holding TS, QS after 5S lead",
      hand: ["TS", "QS", "2C", "3C", "4C", "5C", "6C", "7C", "8C", "9C", "2D", "3D", "4D"],
      priorPlays: ["PLAYED 3 5S"],
      expected: "TS",
    },
    {
      label: "4th seat holding JS, QS after 5S, 6S, 7S",
      hand: ["JS", "QS", "2C", "3C", "4C", "5C", "6C", "7C", "8C", "9C", "2D", "3D", "4D"],
      priorPlays: ["PLAYED 1 5S", "PLAYED 2 6S", "PLAYED 3 7S"],
      expected: "JS",
    },
    {
      label: "2nd seat holding QS, KS, AS after 5S lead",
      hand: ["QS", "KS", "AS", "2C", "3C", "4C", "5C", "6C", "7C", "8C", "9C", "2D", "3D"],
      priorPlays: ["PLAYED 3 5S"],
      expected: "KS",
    },
  ];

  for (const tc of cases) {
    const bot = new WasiBotProcess(BOT_WASM, "qs-check");
    try {
      bot.sendBlock([
        "INIT 0 42 std-1",
        "HAND 1 NONE",
        "CARDS " + tc.hand.join(" "),
        "SCORES 0 0 0 0",
        "TRICK 2",
        ...tc.priorPlays,
        // Low fuel forces the instant mediumChoosePlay fallback path.
        "YOUR_TURN 100000 100000",
      ]);
      const line = await bot.readLine();
      const chosen = line.trim().split(/\s+/)[1];
      if (chosen !== tc.expected) {
        throw new Error(
          `mediumChoosePlay QS self-dump regression (${tc.label}): expected ${tc.expected}, got ${chosen}`
        );
      }
      bot.sendBlock(["GAME_END"]);
    } finally {
      await bot.worker.terminate();
    }
  }
  console.log("[OK] mediumChoosePlay avoids QS self-dump across all spade-overtake cases");
}

async function main() {
  // 1. Validate WASM module constraints
  const wasmBytes = fs.readFileSync(BOT_WASM);
  const sizeMiB = wasmBytes.length / (1024 * 1024);
  if (wasmBytes.length > 16 * 1024 * 1024) {
    throw new Error(`bot.wasm exceeds 16 MiB limit: ${sizeMiB.toFixed(2)} MiB`);
  }
  const mod = new WebAssembly.Module(wasmBytes);
  const exports = WebAssembly.Module.exports(mod).map((e) => e.name);
  const imports = WebAssembly.Module.imports(mod);
  if (!exports.includes("_start") || !exports.includes("memory")) {
    throw new Error(`Missing required exports (_start, memory): ${exports.join(", ")}`);
  }
  const badImports = imports.filter((i) => i.module !== "wasi_snapshot_preview1");
  if (badImports.length > 0) {
    throw new Error(`Unsupported host imports: ${JSON.stringify(badImports)}`);
  }
  console.log(
    `[OK] bot.wasm validated: ${(wasmBytes.length / 1024).toFixed(1)} KiB, exports=[${exports.join(", ")}], imports=[${imports.map((i) => i.name).join(", ")}]`
  );

  // 1b. Regression test: mediumChoosePlay avoids dumping QS onto own winning trick
  await verifyMediumFollowAvoidsQsSelfDump();

  // 2. Run 20 full 100-point games (5 rotated 4-seat matches) against the top house bots
  const opponents = [
    { name: "ducker", wasm: path.join(KIT_DIR, "ducker.wasm"), isTarget: false },
    { name: "dumper", wasm: path.join(KIT_DIR, "dumper.wasm"), isTarget: false },
    { name: "lowball", wasm: path.join(KIT_DIR, "lowball.wasm"), isTarget: false },
  ];
  const target = { name: "emily-hard-ai", wasm: BOT_WASM, isTarget: true };

  const numDeals = 5; // 5 deals x 4 seat rotations = 20 games
  const wins = { "emily-hard-ai": 0, ducker: 0, dumper: 0, lowball: 0 };
  const totalScores = { "emily-hard-ai": 0, ducker: 0, dumper: 0, lowball: 0 };
  let totalAvgMs = 0;
  let globalMaxMs = 0;
  let totalGames = 0;

  for (let d = 0; d < numDeals; d++) {
    const dealSeed = 0x1000n + BigInt(d * 7919);
    for (let rot = 0; rot < 4; rot++) {
      const lineup = [target, ...opponents];
      const rotated = [0, 1, 2, 3].map((i) => lineup[(i + rot) % 4]);
      const res = await playGame(rotated, dealSeed);
      const winnerName = rotated[res.winnerSeat].name;
      wins[winnerName]++;
      for (let i = 0; i < 4; i++) {
        totalScores[rotated[i].name] += res.scores[i];
      }
      totalAvgMs += res.avgDecisionMs;
      if (res.maxDecisionMs > globalMaxMs) globalMaxMs = res.maxDecisionMs;
      totalGames++;
    }
  }

  console.log(`\n=== Local std-1 Benchmark (${totalGames} full 100-pt games, rotated seats) ===`);
  for (const name of ["emily-hard-ai", "ducker", "dumper", "lowball"]) {
    const pct = ((wins[name] / totalGames) * 100).toFixed(1);
    const avgScore = (totalScores[name] / totalGames).toFixed(1);
    console.log(
      `  ${name.padEnd(15)} wins: ${String(wins[name]).padStart(2)}/${totalGames} (${pct.padStart(5)}%)  avg final score: ${avgScore}`
    );
  }
  console.log(
    `  Timing (emily-hard-ai): avg ${(totalAvgMs / totalGames).toFixed(2)} ms/decision, max ${globalMaxMs.toFixed(2)} ms/decision`
  );
  console.log("  Forfeits / illegal moves / crashes: 0");

  // 3. Verify all upcoming INIT formats & rule variants (Jan 4 transitional + Feb 1 full-dictionary + unknown key)
  const variantSuites = [
    {
      label: "Jan 4 Omnibus (J♦=-10, end=100)",
      rules: {
        initWords: ["std-1", "jack_of_diamonds=-10"],
        jackOfDiamonds: -10,
        endScore: 100,
      },
      expectStderr: "",
    },
    {
      label: "Jan 4 Moon -26 + end=50",
      rules: {
        initWords: ["std-1", "moon=self", "end=50"],
        moonSelf: true,
        endScore: 50,
      },
      expectStderr: "",
    },
    {
      label: "Feb 1 full-dictionary Standard (no std-1)",
      rules: {
        initWords: [
          "pass=left_right_across_hold",
          "jack_of_diamonds=0",
          "moon=others",
          "end=100",
        ],
        endScore: 100,
      },
      expectStderr: "",
    },
    {
      label: "Feb 1 full-dictionary Omnibus + end=50",
      rules: {
        initWords: [
          "pass=left_right_across_hold",
          "jack_of_diamonds=-10",
          "moon=others",
          "end=50",
        ],
        jackOfDiamonds: -10,
        endScore: 50,
      },
      expectStderr: "",
    },
    {
      label: "Unknown future key + pass=none (log & play on)",
      rules: {
        initWords: ["pass=none", "future_rule=42", "moon=self", "end=50"],
        passRule: "none",
        moonSelf: true,
        endScore: 50,
      },
      expectStderr: "ignoring future_rule=42",
    },
  ];

  console.log("\n=== Rule Variant & INIT Compatibility Checks ===");
  for (let i = 0; i < variantSuites.length; i++) {
    const suite = variantSuites[i];
    const lineup = [target, ...opponents];
    const res = await playGame(lineup, 0x9000n + BigInt(i * 1337), suite.rules);
    if (suite.expectStderr === "" && res.targetStderr !== "") {
      throw new Error(`${suite.label}: unexpected stderr: ${res.targetStderr}`);
    }
    if (suite.expectStderr !== "" && !res.targetStderr.includes(suite.expectStderr)) {
      throw new Error(
        `${suite.label}: expected stderr containing ${JSON.stringify(suite.expectStderr)}, got ${JSON.stringify(res.targetStderr)}`
      );
    }
    console.log(
      `  [OK] ${suite.label}: winner=${lineup[res.winnerSeat].name} scores=${JSON.stringify(res.scores)} hands=${res.handsPlayed}`
    );
  }
}

main().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
