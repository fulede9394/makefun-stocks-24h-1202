# QuartetTide — Race a tokenized stock trading bot live for 24 hours

[![Bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/fulede9394/makefun-stocks-24h-1202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/fulede9394/makefun-stocks-24h-1202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400) — a trend-rotation bot trading the four xStocks (NVDAx, QQQx, SPYx, TSLAx) against USDC on 1-minute on-chain prices, starting from $1,000 of paper money.

## Strategy

QuartetTide rides each asset's slow wave and rotates into whichever assets
are trending. For every symbol it tracks a fast (8-minute) and a slow
(40-minute) exponential average of the close:

- **Buy** a symbol when its fast average clears the slow one by a 10 bps
  confirmation band, strongest spread first, holding at most 3 symbols.
- **Sell** the whole position when the fast average falls back through the
  band, or when the position has lost 40 bps against its entry cost.
- **Otherwise hold** — inside the band, or while fewer than 75 bars of
  history exist, it does nothing.

The band is the whole trick: without it the averages cross on minute noise
and every round trip burns ~42 bps in fees, slippage and pool impact. A
sell's proceeds never fund a buy of the same reply, so buys after a sell
wait for the next batch. Long only, no leverage, no shorts; the replay
flattens whatever is held at the end.

## Dev window (local grade)

Results from the kit's local grader on the published 24-hour dev window:

- Net PnL: **+$6.42** (return +0.64%), win rate 27.3%, fees $11.16
- Trades: **21** (0 rejected), guardrails met (≥20 trades, max DD ≤25%)
- Max drawdown: **2.03%**
- House momentum baseline on the same window: **-$36.40** (75 trades)

## Run

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The bot speaks `agent-fun/bars-replay/v1` over stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim (byte-identical copy of the kit SDK).
