[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/alvian166/stocks-breakout-trader/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/alvian166/stocks-breakout-trader/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks Breakout Trader

A trading bot for the make.fun bounty **"Race a tokenized stock trading bot
live for 24 hours"** (stocks-race-24h-20261202-0400): four tokenized US
stocks and ETFs on Solana (NVDAx, QQQx, SPYx, TSLAx) against USDC, minute by
minute, long only, 1,000 USDC of paper money.

## Strategy

On these jumpy pool prices, EMA-cross churn is what kills returns — a full
round trip costs about 42 bps, and on the dev window every active baseline
lost 30–65 USDC to fees and whipsaw while buy-and-hold made +1.96. The day's
real money was two clean legs: NVDAX +4.3% into the US session and back,
TSLAX +2.9% up with a mild fade. This bot is built for exactly that shape:

- **Breakout entries only**: a fresh 90-bar high with the slow trend
  (EMA 30 over EMA 180) up. At most two round trips per symbol per day —
  one good leg per symbol is the whole edge.
- **Activity-sized positions**: a symbol whose trailing 240-bar range is
  at least 1.5% with real per-bar movement gets 45% of equity; a quiet
  symbol gets 18%, so the movers carry the day.
- **Scale-in near the entry**: 30% of target first, top-ups to 60% and
  100% only while the price is still within 1% of the first fill — a leg
  that already ran is never chased.
- **Laddered trailing exits**: half the position 1.5% under the peak
  close, half the rest at 1.9%, half the rest at 2.3%, everything at
  3.3% — plus a slow-trend break that must persist 30 bars, so one
  wiggle cannot shake the position out.

Dev-window grade (local, official harness): **+3.49 USDC net PnL,
32 trades over 4 symbols, max drawdown 1.5%** — past the dev gate with
the race guardrails (≥20 trades, ≤25% drawdown) already met on the dev
window, and still positive (+0.41) with every fee doubled.

## Layout

- `main.ts` — the bot (TypeScript, Node standard library only, via the
  vendored SDK shim).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK shim, byte-identical.

## License

MIT — see `LICENSE`.
