# Hearts Arena Bot (WASI WebAssembly)

A `wasm32-wasip1` AssemblyScript port of Emily's Hearts Hard AI for [hearts-arena.snowfrog.dev](https://hearts-arena.snowfrog.dev/) (Standard, Omnibus `jack_of_diamonds=-10`, Moon −26 `moon=self`, and `end=50`/`end=100` rule variants).

## Strategy

- **INIT rule parsing:** Parses `key=value` rules after the seed (ignoring `std-1` and any unknown future keys with a stderr log, never exiting on unknown rules) for both transitional and full-dictionary `INIT` formats.
- **Pass:** Evaluates all `C(13, 3) = 286` three-card pass combinations using the upgraded `_hand_danger` (Queen/King/Ace of Spades danger, minor-suit high-card scoring, pass-direction refinement, moon-hand preservation, void/short-suit bonuses, and Omnibus `J♦`/high-diamond preservation when `jack_of_diamonds=-10`).
- **Play:** Determinized Information-Set Monte Carlo (PIMC) with:
  - Full played-card exclusion across completed and in-progress tricks.
  - Complete void tracking across every trick play (including 4th-card plays).
  - Passed-card pinning (still-unplayed cards passed to left/across/right stay assigned to that opponent during determinization).
  - Equivalent-card pruning (preserving `Q♠`, Omnibus `J♦`, and cards straddling the current trick).
  - Zero-allocation `u64` bitmask rollouts with tiered safe leads, `Q♠` self-dump guard, opponent moon defense, Omnibus `J♦` awareness, and parallel Moon-seeking rollouts using Common Random Numbers.
  - Arena match-win evaluation (supports `moon=others`/`moon=self`, `jack_of_diamonds=0`/`-10`, and `end=100`/`50` with unique-lowest-score 1st-place win check).
  - Fuel-paced world count (up to 750 worlds normally / 400 with moon rollouts, stepping down automatically if remaining hand fuel gets low, with an instant Medium fallback guard).

## Build & Local Verification

Requires Node.js 22+:

```powershell
npm install
npm run build      # produces build/bot.wasm (~25 KiB)
npm test           # validates WASI exports/imports & runs 20 full 100-pt games vs kit house bots
```

## Official Arena Runner (Fuel Metering)

Download the official kit once (already unpacked in `hearts-arena-kit/` if you ran `kit`):

```powershell
npx -y hearts-arena-cli kit
```

With Docker Desktop running, run an official metered match against the arena's house bots:

```powershell
npx -y hearts-arena-cli local build/bot.wasm ducker@2 dumper@2 lowball@2 --out game.ndjson
```

Or run the Linux runner directly in Docker from inside `hearts-arena-kit/` (after copying `build/bot.wasm` in):

```powershell
docker run --rm --platform linux/amd64 -v "${PWD}:/kit" -w /kit debian:12 sh -c "./hearts-arena local --budget budget.json bot.wasm ducker.wasm dumper.wasm lowball.wasm > game.ndjson"
```
