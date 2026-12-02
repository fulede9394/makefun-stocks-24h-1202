// QuartetTide — a four-asset trend-rotation bot for tokenized stocks.
//
// Idea: the four xStocks (NVDAx, QQQx, SPYx, TSLAx) trend in multi-hour
// waves on their Solana pools, but each wave is noisy at the one-minute
// scale. This bot rides the wave per asset and rotates into whichever
// assets are trending: for every symbol it tracks a fast (8-minute) and a
// slow (40-minute) exponential average of the close. It buys a symbol only
// when the fast average clears the slow one by a 10 bps confirmation band,
// holds at most three symbols at once, and exits a position when the fast
// average falls back through the band or the position has lost 40 bps
// against its entry. The band is what keeps the bot out of minute noise:
// without it every cross costs a ~42 bps round trip in fees, slippage and
// pool impact. Long only, no leverage, no shorts; the replay flattens
// whatever is held at the end of the window.
//
// Dev-window behaviour (checked with the kit's local grader): see README.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from "./vendor/makefun-bars.ts";

// ------------------------------------------------------------------ config

type QuartetTideConfig = {
  /** The four xStocks this bot is allowed to touch, in universe order. */
  symbols: readonly string[];
  /** Span of the fast exponential average, in bars (minutes). */
  fastSpan: number;
  /** Span of the slow exponential average, in bars (minutes). */
  slowSpan: number;
  /** Confirmation margin, in basis points, either side of a cross. */
  bandBps: number;
  /** Most positions held at once. */
  maxPositions: number;
  /** Exit a position that has lost this many bps against its entry. */
  stopLossBps: number;
  /** Bars of history to build before the first trade is allowed. */
  minHistoryBars: number;
  /** Slippage cap on every order, in basis points from the latest close. */
  maxSlippageBps: number;
};

/** Reject a nonsensical config early, before the first batch arrives. */
function validate(cfg: QuartetTideConfig): QuartetTideConfig {
  if (cfg.symbols.length === 0) {
    throw new Error("symbols must list at least one asset");
  }
  if (!Number.isInteger(cfg.fastSpan) || cfg.fastSpan < 2) {
    throw new Error(`fastSpan must be an integer >= 2, got ${cfg.fastSpan}`);
  }
  if (!Number.isInteger(cfg.slowSpan) || cfg.slowSpan <= cfg.fastSpan) {
    throw new Error(`slowSpan must be an integer above fastSpan, got ${cfg.slowSpan}`);
  }
  if (!Number.isInteger(cfg.bandBps) || cfg.bandBps < 0 || cfg.bandBps > 500) {
    throw new Error(`bandBps must be an integer 0..500, got ${cfg.bandBps}`);
  }
  if (!Number.isInteger(cfg.maxPositions) || cfg.maxPositions < 1 || cfg.maxPositions > cfg.symbols.length) {
    throw new Error(`maxPositions must be an integer 1..${cfg.symbols.length}, got ${cfg.maxPositions}`);
  }
  if (!Number.isInteger(cfg.stopLossBps) || cfg.stopLossBps < 0 || cfg.stopLossBps > 10_000) {
    throw new Error(`stopLossBps must be an integer 0..10000, got ${cfg.stopLossBps}`);
  }
  if (!Number.isInteger(cfg.minHistoryBars) || cfg.minHistoryBars < cfg.slowSpan) {
    throw new Error(`minHistoryBars must be an integer >= slowSpan, got ${cfg.minHistoryBars}`);
  }
  if (!Number.isInteger(cfg.maxSlippageBps) || cfg.maxSlippageBps < 0 || cfg.maxSlippageBps > 10_000) {
    throw new Error(`maxSlippageBps must be an integer 0..10000, got ${cfg.maxSlippageBps}`);
  }
  return cfg;
}

const quartetTideConfig = validate({
  symbols: ["NVDAX", "QQQX", "SPYX", "TSLAX"],
  fastSpan: 8,
  slowSpan: 40,
  bandBps: 10,
  maxPositions: 3,
  stopLossBps: 40,
  // 1-minute closes move ~0.05% per bar (sd), so a 3% cap never binds on a
  // normal bar; it only blocks a fill after an absurd jump.
  maxSlippageBps: 300,
  minHistoryBars: 75,
});

// ------------------------------------------------------------- trend ledger

/** A pair of exponential moving averages over one symbol's closes. */
class TrendLedger {
  readonly fastAlpha: number;
  readonly slowAlpha: number;
  fast: bigint | null = null;
  slow: bigint | null = null;
  seen = 0;

  constructor(fastSpan: number, slowSpan: number) {
    this.fastAlpha = 2 / (fastSpan + 1);
    this.slowAlpha = 2 / (slowSpan + 1);
  }

  /** Fold one close into both averages. Deterministic: no clock, no randomness. */
  update(close: bigint): void {
    // EMA in floating point over raw units: ratios are scale-free, so the
    // price scale never matters here.
    const price = Number(close);
    this.fast =
      this.fast === null
        ? close
        : BigInt(Math.round(this.fastAlpha * price + (1 - this.fastAlpha) * Number(this.fast)));
    this.slow =
      this.slow === null
        ? close
        : BigInt(Math.round(this.slowAlpha * price + (1 - this.slowAlpha) * Number(this.slow)));
    this.seen += 1;
  }

  get ready(): boolean {
    return this.fast !== null && this.slow !== null && this.seen >= quartetTideConfig.minHistoryBars;
  }

  /** +1 when the fast line clears the slow one by the band, -1 when it drops below it, 0 inside the band. */
  get signal(): number {
    if (this.fast === null || this.slow === null) return 0;
    const band = BigInt(quartetTideConfig.bandBps);
    const up = (this.slow * (10_000n + band)) / 10_000n;
    const down = (this.slow * (10_000n - band)) / 10_000n;
    if (this.fast > up) return 1;
    if (this.fast < down) return -1;
    return 0;
  }

  /** How far the fast line sits above the slow one, in basis points (signed). */
  get spreadBps(): number {
    if (this.fast === null || this.slow === null || this.slow === 0n) return 0;
    return Number(((this.fast - this.slow) * 10_000n) / this.slow);
  }

  /** Same spread in full float precision, for ranking tied candidates. */
  get spreadFloat(): number {
    if (this.fast === null || this.slow === null || this.slow === 0n) return 0;
    return ((Number(this.fast) - Number(this.slow)) / Number(this.slow)) * 10_000;
  }
}

const ledgers = new Map<string, TrendLedger>();
for (const symbol of quartetTideConfig.symbols) {
  ledgers.set(symbol, new TrendLedger(quartetTideConfig.fastSpan, quartetTideConfig.slowSpan));
}
let fillsSeen = 0;
/**
 * Symbols with a buy sent but not yet filled. A buy fills on the next
 * batch, so without this the bot could send a second buy for the same
 * symbol on the next bar while the first is still in flight — the cash
 * looks unspent until the fill lands, and the second order is refused.
 */
const buysInFlight = new Set<string>();

/** Decide this batch's orders from the latest closes and the account. */
function decide(state: BarsState, seq: number): OrderInput[] {
  if (state.warmingUp) return [];
  // The 24 h window is 1,440 one-minute bars (seq 0..1439): an order
  // decided on the last bar is refused after_end, so send nothing there.
  if (seq >= 1439) return [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;

  for (const symbol of quartetTideConfig.symbols) {
    const close = state.close(symbol);
    if (close === null) continue;
    ledgers.get(symbol)!.update(close);
  }
  if (![...ledgers.values()].every((ledger) => ledger.ready)) return [];

  // Exits first: trend turned, or the stop-loss tripped against entry cost.
  for (const symbol of quartetTideConfig.symbols) {
    const held = state.positions.get(symbol);
    if (held === undefined || held.qty === 0n) continue;
    const ledger = ledgers.get(symbol)!;
    const close = state.close(symbol);
    if (close === null) continue;
    // Entry cost per token in USD, from the position's recorded cost (fees
    // in), converted with the symbol's own scales: cost is in quote raw
    // units, qty in token raw units, close in price raw units. Comparing
    // raw integers across those scales would be meaningless.
    const meta = state.hello.symbols.find((entry) => entry.symbol === symbol)!;
    const entryUsd =
      Number(held.cost) / 10 ** state.hello.capital.quote_scale /
      (Number(held.qty) / 10 ** meta.qty_scale);
    const closeUsd = Number(close) / 10 ** meta.price_scale;
    const lostBps =
      entryUsd > 0 ? Math.round(((entryUsd - closeUsd) / entryUsd) * 10_000) : 0;
    if (ledger.signal === -1 || lostBps >= quartetTideConfig.stopLossBps) {
      const sell: SellInput = {
        side: "sell",
        symbol,
        qty: held.qty,
        max_slippage_bps: quartetTideConfig.maxSlippageBps,
      };
      orders.push(sell);
    }
  }

  // Entries: strongest trending symbols first, up to the position cap.
  // Sells in this reply free their slots immediately: the cap on open
  // positions is 10, far above the 3 this bot ever holds, so a buy sent
  // beside a sell never breaches it.
  const heldCount = quartetTideConfig.symbols.filter(
    (symbol) => (state.positions.get(symbol)?.qty ?? 0n) > 0n,
  ).length;
  const exiting = orders.filter((order) => order.side === "sell").length;
  const freeSlots = quartetTideConfig.maxPositions - heldCount + exiting;
  if (freeSlots <= 0) return orders;
  const candidates = quartetTideConfig.symbols
    .filter((symbol) => (state.positions.get(symbol)?.qty ?? 0n) === 0n)
    .filter((symbol) => !buysInFlight.has(symbol))
    .filter((symbol) => ledgers.get(symbol)!.signal === 1)
    .sort((a, b) => ledgers.get(b)!.spreadFloat - ledgers.get(a)!.spreadFloat)
    .slice(0, freeSlots);
  for (const symbol of candidates) {
    // Spend the whole weight room for the symbol, bounded by cash left.
    const room = state.weightRoom(symbol);
    const spend = cashLeft < room ? cashLeft : room;
    // Dust buys (a few dollars of leftover cash) only pay the round-trip
    // toll and never move the result; wait for a real slot instead.
    if (spend < 50_000_000n) continue;
    if (spend < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    const buy: BuyInput = {
      side: "buy",
      symbol,
      notional_quote_units: spend,
      max_slippage_bps: quartetTideConfig.maxSlippageBps,
    };
    orders.push(buy);
    cashLeft -= spend;
    buysInFlight.add(symbol);
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) {
      if (fill.status === "filled") fillsSeen += 1;
      // A fill — or a refusal — settles the in-flight buy for its symbol.
      buysInFlight.delete(fill.symbol);
    }
    return decide(state, batch.seq);
  },
  onDone(state: BarsState): void {
    const equityUsd = Number(state.equity) / 1_000_000;
    const startUsd = Number(state.hello.capital.quote_units) / 1_000_000;
    console.error(
      `QuartetTide done: equity $${equityUsd.toFixed(2)} (net PnL $${(equityUsd - startUsd).toFixed(2)}), ${fillsSeen} fills`,
    );
  },
});
