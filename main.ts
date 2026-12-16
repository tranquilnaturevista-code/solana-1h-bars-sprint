// Solana 1H Bars Sprint bot — deterministic, long-only, bars-replay/v1.
//
// Design (the final window is 72 hourly bars with no warm-up, so the bot must
// act from the very first bar yet cannot know the regime yet):
//   1. Bar 0: buy a diversified starter basket — 70% of equity split evenly
//      over every priced symbol (10% each on the 7-symbol universe), keeping
//      30% cash as dry powder / crash buffer. Buy-and-hold is 100% in from
//      bar 1; starting at 70% halves the damage of an opening dump while
//      still participating in an opening pump.
//   2. Every 12 bars (first at bar 12): relative-strength rotation.
//      Score = 0.60 * 12-bar return + 0.25 * 6-bar return
//            + 0.50 * (close / EMA12 - 1).
//      Hold at most the top 6 symbols, and only those whose 12-bar return is
//      at least +1% (a held symbol ranked in the top 7 is kept through the
//      filter as hysteresis, so one soft print does not churn the book).
//   3. Breadth brake: target exposure = 15% + 83% * breadth^2, where breadth
//      is the fraction of symbols with a positive 12-bar return. Broad
//      strength -> ~98% invested; broad weakness -> mostly cash. The square
//      makes the brake bite early when breadth collapses.
//   4. Each target weight is exposure / holdings, capped at 24.5% (under the
//      25% cap). Rebalance trades only fire when the gap to target exceeds
//      2.5% of equity — round-trip cost here is roughly 45-60 bps (10 bps
//      fee + 5 bps slippage + pool-depth impact, each way), so small
//      adjustments are never worth paying for.
//   5. Sells settle at the next open and cannot fund same-reply buys, so
//      after a rotation's sells the buys go out on the following bar.
//   6. Catastrophe stop: a position whose close is 12% below its entry fill
//      price is sold outright. It is far outside normal hourly noise and
//      exists only to keep a crash away from the 25% drawdown guardrail.
//   7. Trade-count guardrail: if fewer than 10 fills have landed by bar 30,
//      trim half of the weakest 12-bar performer, so the >= 8 trades rule
//      is met even in a flat window where nothing rotates.
//
// Determinism: no clock, environment, network, filesystem or randomness —
// only the bars and account state the harness sends. All iteration is over
// the hello symbol order with explicit tie-breaks, so two executions emit
// byte-identical replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INITIAL_EXPOSURE = 0.7;
const REBALANCE_EVERY = 12;
const LOOKBACK = 12;
const SHORT_LOOKBACK = 6;
const EMA_SPAN = 12;
const MAX_HOLDINGS = 6;
const KEEP_RANK = 7;
const MIN_RETURN_12 = 0.01;
const EXPOSURE_MIN = 0.15;
const EXPOSURE_MAX = 0.98;
const WEIGHT_CAP = 0.245;
const BAND = 0.025;
const HARD_STOP = 0.12;
const MAX_SLIPPAGE_BPS = 1000;

/** Close history per symbol, in hello order, one entry per batch seen. */
const history = new Map<string, number[]>();
/** Entry fill price per held symbol (for the catastrophe stop). */
const entryPrice = new Map<string, number>();
/** Target weights to buy on the next bar, after this bar's sells settle. */
let pendingBuys: Map<string, number> | null = null;
let started = false;
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  if (close === null) return null;
  const meta = state.symbols.get(symbol);
  if (meta === undefined) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function ret(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars]!;
  if (then <= 0) return null;
  return hist[hist.length - 1]! / then - 1;
}

function ema(hist: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let value = hist[0]!;
  for (let i = 1; i < hist.length; i++) value = alpha * hist[i]! + (1 - alpha) * value;
  return value;
}

/** Buy orders that move each target weight to within reach, cash permitting. */
function buyOrders(state: BarsState, targets: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const wanted: { symbol: string; notional: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const weight = targets.get(symbol);
    if (weight === undefined) continue;
    const price = priceOf(state, symbol);
    if (price === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0 : Number(state.value(symbol, held.qty));
    const room = Number(state.weightRoom(symbol));
    const delta = Math.min(weight * equity - heldValue, room);
    if (delta > BAND * equity && delta >= minNotional) wanted.push({ symbol, notional: delta });
  }
  // Scale pro-rata if the cash on hand cannot fund every buy in this reply.
  const total = wanted.reduce((sum, w) => sum + w.notional, 0);
  const cash = Number(state.cash) * 0.995;
  const scale = total > cash && total > 0 ? cash / total : 1;
  const orders: OrderInput[] = [];
  for (const w of wanted) {
    const notional = BigInt(Math.floor(w.notional * scale));
    if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
      orders.push({ side: 'buy', symbol: w.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function rotationTargets(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number; ret12: number }[] = [];
  let positive = 0;
  for (const { symbol } of state.hello.symbols) {
    const hist = history.get(symbol) ?? [];
    const ret12 = ret(hist, LOOKBACK);
    const ret6 = ret(hist, SHORT_LOOKBACK);
    if (ret12 === null || ret6 === null || hist.length === 0) continue;
    if (ret12 > 0) positive++;
    const trend = hist[hist.length - 1]! / ema(hist, EMA_SPAN) - 1;
    scored.push({ symbol, score: 0.6 * ret12 + 0.25 * ret6 + 0.5 * trend, ret12 });
  }
  const breadth = scored.length === 0 ? 0 : positive / scored.length;
  const exposure = EXPOSURE_MIN + (EXPOSURE_MAX - EXPOSURE_MIN) * breadth * breadth;
  scored.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  const chosen: string[] = [];
  for (let rank = 0; rank < scored.length && chosen.length < MAX_HOLDINGS; rank++) {
    const entry = scored[rank]!;
    const heldThroughFilter = state.positions.has(entry.symbol) && rank < KEEP_RANK;
    if (entry.ret12 >= MIN_RETURN_12 || heldThroughFilter) chosen.push(entry.symbol);
  }
  const targets = new Map<string, number>();
  if (chosen.length > 0) {
    const weight = Math.min(WEIGHT_CAP, exposure / chosen.length);
    for (const symbol of chosen) targets.set(symbol, weight);
  }
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades++;
      if (fill.side === 'buy') {
        const meta = state.symbols.get(fill.symbol);
        if (meta !== undefined && !entryPrice.has(fill.symbol)) {
          entryPrice.set(fill.symbol, Number(BigInt(fill.price)) / 10 ** meta.price_scale);
        }
      } else if (!state.positions.has(fill.symbol)) {
        entryPrice.delete(fill.symbol);
      }
    }
    for (const { symbol } of state.hello.symbols) {
      const hist = history.get(symbol) ?? [];
      const price = priceOf(state, symbol);
      hist.push(price ?? hist[hist.length - 1] ?? 0);
      history.set(symbol, hist);
    }
    if (state.warmingUp) return [];
    const localSeq = batch.seq - state.warmupBars;
    const equity = Number(state.equity);

    // Buys queued by the previous bar's rotation, now that sells settled.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, targets);
    }

    // Catastrophe stop, checked every bar.
    const stops: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const entry = entryPrice.get(symbol);
      const price = priceOf(state, symbol);
      if (entry !== undefined && price !== null && price < entry * (1 - HARD_STOP)) {
        stops.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryPrice.delete(symbol);
      }
    }
    if (stops.length > 0) return stops;

    if (!started) {
      started = true;
      // With a long warm-up the first tradable bar already has history:
      // go straight to the rotation targets instead of the starter basket.
      const histLen = history.get(state.hello.symbols[0]!.symbol)?.length ?? 0;
      if (histLen > LOOKBACK) {
        const targets = rotationTargets(state);
        const orders = buyOrders(state, targets);
        if (orders.length > 0) return orders;
      }
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
      if (priced.length === 0) return [];
      const targets = new Map<string, number>();
      for (const symbol of priced) targets.set(symbol, INITIAL_EXPOSURE / priced.length);
      return buyOrders(state, targets);
    }

    // Trade-count guardrail backstop (second check at bar 54 in case early
    // orders were rejected, e.g. by the slippage cap on a gap).
    if ((localSeq === 30 && filledTrades < 10 || localSeq === 54 && filledTrades < 8)
        && state.positions.size > 0) {
      let weakest: string | null = null;
      let weakestRet = Infinity;
      for (const symbol of state.positions.keys()) {
        const r = ret(history.get(symbol) ?? [], LOOKBACK) ?? 0;
        if (r < weakestRet) { weakestRet = r; weakest = symbol; }
      }
      if (weakest !== null) {
        const qty = state.positions.get(weakest)!.qty / 2n;
        if (qty > 0n) return [{ side: 'sell', symbol: weakest, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    if (localSeq < REBALANCE_EVERY || localSeq % REBALANCE_EVERY !== 0) return [];

    const targets = rotationTargets(state);
    const sells: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const price = priceOf(state, symbol);
      if (price === null) continue;
      const heldValue = Number(state.value(symbol, position.qty));
      const targetValue = (targets.get(symbol) ?? 0) * equity;
      if (!targets.has(symbol)) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryPrice.delete(symbol);
      } else if (heldValue > targetValue + BAND * equity) {
        const excess = heldValue - targetValue;
        const qty = (position.qty * BigInt(Math.floor(excess))) / BigInt(Math.max(1, Math.floor(heldValue)));
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      pendingBuys = targets;
      return sells;
    }
    return buyOrders(state, targets);
  },
});
