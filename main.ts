// Seven-coin hourly dip buyer: 30-bar z-score mean reversion gated by a
// 72-bar trend floor, inverse-volatility weights, 8-bar rebalance.
// Buys names stretched below their own 30h mean while the longer trend
// is not in freefall; exits when the stretch has closed.
import { runBars } from "./vendor/makefun-bars.ts";
import type { OrderInput } from "./vendor/makefun-bars.ts";

const closes = new Map<string, number[]>();
const EVERY = 8;

function stats(xs: number[], n: number): { mean: number; sd: number } {
  const w = xs.slice(-n);
  const mean = w.reduce((a, b) => a + b, 0) / w.length;
  const sd = Math.sqrt(w.reduce((a, b) => a + (b - mean) ** 2, 0) / w.length);
  return { mean, sd };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const xs = closes.get(bar.symbol) ?? [];
      xs.push(Number(BigInt(bar.c)));
      if (xs.length > 96) xs.shift();
      closes.set(bar.symbol, xs);
    }
    if (state.warmingUp) return [];
    // Exit check every bar: sell once price is back above the 30h mean,
    // or if it falls 10% below the 72-bar-ago close (thesis broken).
    if (batch.seq % EVERY !== 0) {
      const exits: OrderInput[] = [];
      for (const [symbol, pos] of state.positions) {
        const xs = closes.get(symbol) ?? [];
        if (pos.qty === 0n || xs.length < 31) continue;
        const { mean } = stats(xs, 30);
        const now = xs[xs.length - 1];
        if (now > mean * 1.002 || (xs.length > 72 && now < xs[xs.length - 73] * 0.9))
          exits.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 200 });
      }
      return exits;
    }
    const cands: { symbol: string; z: number; vol: number }[] = [];
    for (const [symbol, xs] of closes) {
      if (xs.length < 73) continue;
      const { mean, sd } = stats(xs, 30);
      if (sd <= 0) continue;
      const z = (xs[xs.length - 1] - mean) / sd;
      const trend72 = xs[xs.length - 1] / xs[xs.length - 73] - 1;
      // Falling-knife guard: the last 6 hours must have stabilised.
      const mom6 = xs[xs.length - 1] / xs[xs.length - 7] - 1;
      if (z < -0.8 && trend72 > -0.4 && mom6 > -0.02)
        cands.push({ symbol, z, vol: sd / mean });
    }
    cands.sort((a, b) => a.z - b.z || (a.symbol < b.symbol ? -1 : 1));
    let picks = cands.slice(0, 3);
    if (picks.length === 0) {
      // No dip on offer: hold the strongest 72h trend as a core
      // position instead of sitting in cash against buy-and-hold.
      let best: { symbol: string; z: number; vol: number; trend: number } | null = null;
      for (const [symbol, xs] of closes) {
        if (xs.length < 73) continue;
        const trend = xs[xs.length - 1] / xs[xs.length - 73] - 1;
        const { mean, sd } = stats(xs, 30);
        if (trend > 0.02 && (best === null || trend > best.trend))
          best = { symbol, z: 0, vol: sd / mean, trend };
      }
      if (best !== null) picks = [best];
    }
    const wanted = new Set(picks.map((p) => p.symbol));
    const orders: OrderInput[] = [];
    for (const [symbol, pos] of state.positions)
      if (!wanted.has(symbol) && pos.qty > 0n)
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 200 });
    // Inverse-vol weights summing to at most 60% of equity.
    const inv = picks.map((p) => 1 / (0.01 + p.vol));
    const invSum = inv.reduce((a, b) => a + b, 0) || 1;
    let cash = state.cash;
    picks.forEach((p, i) => {
      const share = Math.floor(6000 * (inv[i] / invSum));
      const target = (state.equity * BigInt(share)) / 10000n;
      const held = state.value(p.symbol, state.positions.get(p.symbol)?.qty ?? 0n);
      let spend = target - held;
      const room = state.weightRoom(p.symbol);
      if (spend > room) spend = room;
      if (spend > cash) spend = cash;
      if (spend < 5_000_000n) return;
      orders.push({ side: "buy", symbol: p.symbol, notional_quote_units: spend, max_slippage_bps: 200 });
      cash -= spend;
    });
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
