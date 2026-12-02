// Breakout trend bot with laddered exits for the tokenized-stocks race.
//
// Dev-window lessons baked in: EMA-cross entries/exits whipsaw on these
// jumpy pool prices (every active baseline lost 30-65 USDC of fees and
// adverse churn), while the day's real money was two clean legs - NVDAX
// +4.3% into the US session and back, TSLAX +2.9% up and a mild fade.
// So: enter only on a fresh 90-bar high with the slow trend up, size by
// whether the symbol is actually moving, and leave in a ladder. Each
// symbol trades at most two round trips a day: one good leg per symbol
// is the whole edge, and re-entering the same chop is how the baselines
// bled. Later entry tranches top up only while the price is still
// within 1% of the first fill - never chase a leg that already ran.
// A slow-trend break must persist 30 bars to fire, so one wiggle cannot
// shake the position out. Fills are detected from position-quantity
// changes; an exit stage is spent when its sell is sent, filled or
// refused.
//
//   - Activity gate per symbol (trailing 240-bar range >= 1.5% and
//     mean |1-bar return| >= 0.015%): active symbols get 45% of
//     equity, quiet ones 18% (they still contribute a few trades).
//
// All decisions use only the bars seen so far, in float64 arithmetic
// that is identical run over run; no clock, no files, no randomness.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 30;
const SLOW_SPAN = 180;
const RANGE_BARS = 240;
const HIGH_BARS = 90;
const MIN_RANGE = 0.015;
const MIN_MEAN_RET = 0.00015;
const WEIGHT_ACTIVE = 0.45;
const WEIGHT_QUIET = 0.18;
const TRANCHE_BARS = 15;
const TOPUP_LIMIT = 1.01; // later tranches only within 1% of the first fill
const MAX_TRIPS = 2; // round trips per symbol per day
const TRAIL1 = 0.985; // sell a quarter of the position 1.5% under the peak
const TRAIL2 = 0.981; // sell a third of the rest 1.9% under the peak
const TRAIL3 = 0.977; // sell half the rest 2.3% under the peak
const TRAIL4 = 0.967; // sell everything 3.3% under the peak
const BREAK_FACTOR = 0.995;
const BREAK_BARS = 30;
const TIME_STOP = 720;
const COOLDOWN_BARS = 45;
const PENDING_TIMEOUT = 3; // bars before an unfilled order is treated as refused
const ENTRY_SLIPPAGE_BPS = 150;
const EXIT_SLIPPAGE_BPS = 300;
const STOP_SLIPPAGE_BPS = 500;

class Ema {
  #span: number;
  #sum = 0;
  #count = 0;
  value: number | null = null;
  constructor(span: number) {
    this.#span = span;
  }
  add(x: number): void {
    if (this.value === null) {
      this.#sum += x;
      this.#count += 1;
      if (this.#count === this.#span) this.value = this.#sum / this.#span;
      return;
    }
    const k = 2 / (this.#span + 1);
    this.value = this.value + k * (x - this.value);
  }
}

interface Sym {
  fast: Ema;
  slow: Ema;
  lastT: number;
  closes: number[];
  peak: number | null;
  entryClose: number | null;
  holdBars: number;
  stage: number; // exit ladder stage whose sell has been sent
  entriesSent: number; // entry tranches sent for this position
  trips: number; // completed round trips for this symbol
  pendingStage: number; // entry tranche awaiting a fill, -1 none
  pendingAge: number;
  pendingSellStage: number; // ladder stage awaiting a fill, -1 none
  pendingSellAge: number;
  prevQty: bigint;
  breakCount: number;
  barsSinceExit: number;
  wasHolding: boolean;
}

const syms = new Map<string, Sym>();

function getSym(symbol: string): Sym {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      fast: new Ema(FAST_SPAN),
      slow: new Ema(SLOW_SPAN),
      lastT: -1,
      closes: [],
      peak: null,
      entryClose: null,
      holdBars: 0,
      stage: 0,
      entriesSent: 0,
      trips: 0,
      pendingStage: -1,
      pendingAge: 0,
      pendingSellStage: -1,
      pendingSellAge: 0,
      prevQty: 0n,
      breakCount: 0,
      barsSinceExit: Number.POSITIVE_INFINITY,
      wasHolding: false,
    };
    syms.set(symbol, s);
  }
  return s;
}

function isActive(s: Sym): boolean {
  const c = s.closes;
  if (c.length < RANGE_BARS) return false;
  let hi = -Infinity;
  let lo = Infinity;
  let sum = 0;
  for (let i = 0; i < c.length; i++) {
    if (c[i] > hi) hi = c[i];
    if (c[i] < lo) lo = c[i];
    if (i > 0) sum += Math.abs(c[i] / c[i - 1] - 1);
  }
  return lo > 0 && hi / lo - 1 >= MIN_RANGE && sum / (c.length - 1) >= MIN_MEAN_RET;
}

function recentHigh(s: Sym): number {
  const c = s.closes;
  let hi = -Infinity;
  for (let i = Math.max(0, c.length - 1 - HIGH_BARS); i < c.length - 1; i++) {
    if (c[i] > hi) hi = c[i];
  }
  return hi;
}

await runBars({
  onBatch(state): OrderInput[] {
    const orders: OrderInput[] = [];

    for (const { symbol } of state.hello.symbols) {
      const bar = state.latest.get(symbol);
      if (bar === undefined) continue;
      const s = getSym(symbol);
      const close = Number(bar.c);

      if (bar.t !== s.lastT) {
        s.lastT = bar.t;
        s.fast.add(close);
        s.slow.add(close);
        s.closes.push(close);
        if (s.closes.length > RANGE_BARS) s.closes.shift();
        if (s.barsSinceExit !== Number.POSITIVE_INFINITY) s.barsSinceExit += 1;
        if (s.wasHolding) s.holdBars += 1;
        if (s.pendingStage >= 0) s.pendingAge += 1;
        if (s.pendingSellStage >= 0) s.pendingSellAge += 1;
        if (
          s.slow.value !== null &&
          s.fast.value !== null &&
          s.fast.value < s.slow.value &&
          close < s.slow.value * BREAK_FACTOR
        ) {
          s.breakCount += 1;
        } else {
          s.breakCount = 0;
        }
      }

      if (state.warmingUp) continue;

      const pos = state.positions.get(symbol);
      const qty = pos !== undefined ? pos.qty : 0n;
      const holding = qty > 0n;

      // Fill detection from quantity changes.
      if (holding && qty > s.prevQty && s.pendingStage >= 0) {
        s.pendingStage = -1;
        s.pendingAge = 0;
      }
      if (qty < s.prevQty && s.pendingSellStage >= 0) {
        s.pendingSellStage = -1;
        s.pendingSellAge = 0;
      }
      if (s.pendingStage >= 0 && s.pendingAge >= PENDING_TIMEOUT) {
        s.pendingStage = -1; // refused; the entry logic may retry
        s.pendingAge = 0;
      }
      if (s.pendingSellStage >= 0 && s.pendingSellAge >= PENDING_TIMEOUT) {
        s.pendingSellStage = -1; // refused; the stage is spent, the ladder moves on
        s.pendingSellAge = 0;
      }
      s.prevQty = qty;

      if (holding && !s.wasHolding) {
        s.peak = close;
        s.entryClose = close;
        s.holdBars = 0;
        s.stage = 0;
        s.entriesSent = 1;
      }
      if (!holding && s.wasHolding) {
        s.peak = null;
        s.entryClose = null;
        s.stage = 0;
        s.entriesSent = 0;
        s.pendingSellStage = -1;
        s.trips += 1;
        s.barsSinceExit = 0;
      }
      s.wasHolding = holding;

      if (holding && pos !== undefined) {
        if (s.peak === null || close > s.peak) s.peak = close;

        // Later entry tranches: top up toward the target weight, but only
        // while the price is still near the first fill - never chase a leg.
        // Tranche 2 aims for 60% of target, tranche 3 for the full target.
        if (
          s.entriesSent < 3 &&
          s.pendingStage < 0 &&
          s.entryClose !== null &&
          close <= s.entryClose * TOPUP_LIMIT &&
          s.holdBars >= s.entriesSent * TRANCHE_BARS
        ) {
          const target = isActive(s) ? WEIGHT_ACTIVE : WEIGHT_QUIET;
          const frac = s.entriesSent === 1 ? 0.6 : 1.0;
          const wantTotal = (state.equity * BigInt(Math.round(target * frac * 10000))) / 10000n;
          const held = state.value(symbol, pos.qty);
          let add = wantTotal - held;
          const room = state.weightRoom(symbol);
          if (add > room) add = room;
          if (add > state.cash) add = state.cash;
          s.entriesSent += 1; // count the attempt either way; no retry storm
          if (add > 0n && add >= BigInt(state.hello.fees.min_notional_quote_units)) {
            s.pendingStage = 1;
            s.pendingAge = 0;
            orders.push({ side: 'buy', symbol, notional_quote_units: add, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
            continue;
          }
        }

        // Exit ladder.
        if (s.pendingSellStage < 0 && s.peak !== null) {
          let stage = -1;
          let frac = 0n;
          if (close <= s.peak * TRAIL4 || s.breakCount >= BREAK_BARS || s.holdBars >= TIME_STOP) {
            stage = 4;
            frac = pos.qty;
          } else if (s.stage === 0 && close <= s.peak * TRAIL1) {
            stage = 1;
            frac = pos.qty / 4n;
          } else if (s.stage === 1 && close <= s.peak * TRAIL2) {
            stage = 2;
            frac = pos.qty / 3n;
          } else if (s.stage === 2 && close <= s.peak * TRAIL3) {
            stage = 3;
            frac = pos.qty / 2n;
          }
          if (stage > 0 && frac > 0n) {
            s.pendingSellStage = stage;
            s.pendingSellAge = 0;
            s.stage = stage; // the stage is spent when sent, filled or refused
            orders.push({
              side: 'sell',
              symbol,
              qty: frac,
              max_slippage_bps: stage === 4 ? STOP_SLIPPAGE_BPS : EXIT_SLIPPAGE_BPS,
            });
            continue;
          }
        }
        continue;
      }

      // Flat: look for a breakout entry, at most MAX_TRIPS round trips a day.
      if (s.pendingStage >= 0) continue;
      if (s.trips >= MAX_TRIPS) continue;
      if (s.barsSinceExit < COOLDOWN_BARS) continue;
      if (s.closes.length < RANGE_BARS) continue;
      if (s.fast.value === null || s.slow.value === null) continue;
      if (!(s.fast.value > s.slow.value && close >= s.slow.value)) continue;
      if (!(close > recentHigh(s))) continue;

      const target = isActive(s) ? WEIGHT_ACTIVE : WEIGHT_QUIET;
      const want = (state.equity * BigInt(Math.round(target * 0.3 * 10000))) / 10000n;
      const room = state.weightRoom(symbol);
      let notional = want < room ? want : room;
      if (notional > state.cash) notional = state.cash;
      if (notional === 0n || notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      s.pendingStage = 0;
      s.pendingAge = 0;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
    }
    return orders;
  },
});
