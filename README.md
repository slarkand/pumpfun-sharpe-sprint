# Pump.fun Sharpe Sprint — Quiet Scalper Bot

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/slarkand/pumpfun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/slarkand/pumpfun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for pump.fun bonding curves, built for the
[make.fun](https://make.fun) Pump.fun Sharpe Sprint. It trades on the
`agent-fun/replay/v2` harness: one reply per batch, deterministic, no clock,
no environment, no randomness. Ranked on hourly Sharpe ratio, so it is tuned
for steady, controlled gains — not one lucky moonshot.

## Strategy: quiet scalper

Small stakes, small wins, fast cuts. One tranche per coin, no pyramiding:

1. **Maturity filter** — curve age ≥ ~72 s, ≥ 25 trades, ≥ 8 SOL of real
   reserves. Fresh curves are skipped outright.
2. **Pullback entry** — inside a ~2-minute flow window: buys ≥ 90% of SOL
   volume, ≥ 12 distinct buyers, price up ≥ 6% since the window opened,
   but dipped at most 2% off the window high. Only the strongest
   buy-dominated uptrends qualify.
3. **Small stake** — 0.05 SOL per coin, clipped to 90% of the harness
   per-mint size cap and to free cash. At most 5 open positions, at most
   1 fresh entry per batch, and never more than 2 entries on the same
   mint in a run, so entries spread across time and the hourly equity
   curve stays smooth.
4. **Tight whole-position exits** — take-profit at +12%, stop-loss at
   −2%, trailing stop (arms at +6%, exits 3 points below the peak),
   a momentum-fade exit when the window turns negative, and a hard
   ~8-minute time limit.

Every buy is ≥ 0.015 SOL so each round trip counts toward the 20-coin
guardrail, and the small stakes keep max drawdown far below the 50% cap.

## Files

- `main.ts` — wiring only: hands the harness stream to the strategy.
- `strategy.ts` — the strategy: per-mint flow tape, pullback entries,
  tight exits, sizing against the harness caps and free cash.
- `vendor/makefun-bot.ts` — the kit's wire shim, copied unchanged.

## Run

```sh
node main.ts   # Node 22.18+ runs the TypeScript as-is
```
