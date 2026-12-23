# Sharpe-ratio climb desk round: Thursday 17 December 2026

[![make.fun](https://make.fun/badge/desk-sharpe-climb-20261217.svg)](https://make.fun/bounty/desk-sharpe-climb-20261217?utm_source=github&utm_medium=readme&utm_campaign=desk-sharpe-climb-20261217)
[![rank](https://make.fun/badge/desk-sharpe-climb-20261217/ludaceng68-arch/sharpe-climb-desk-20261223/rank.svg)](https://make.fun/bounty/desk-sharpe-climb-20261217/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=desk-sharpe-climb-20261217)
[![reward](https://make.fun/badge/desk-sharpe-climb-20261217/ludaceng68-arch/sharpe-climb-desk-20261223/reward.svg)](https://make.fun/bounty/desk-sharpe-climb-20261217?utm_source=github&utm_medium=readme&utm_campaign=desk-sharpe-climb-20261217)

Entry staging for the make.fun bounty above: $250 over 50 places, free entry
(`entry_fee: null`), entries close 2026-12-24 12:00 UTC (20:00 CST).

> **Paper / research only — not investment advice.** Every market here is
> simulated. Nothing in this repository is a recommendation to trade real
> money, and a gain on synthetic paths says nothing about live markets.

## What is here

- `DESK.json` — the one-file desk entry naming the `sharpe-climb` campaign:
  `{"schema": "makefun/desk-entry/v1", "campaign": "sharpe-climb"}`.
- `strategy/index.js` — an original candidate change for the campaign's
  shared strategy: cost-aware multi-horizon book (day-scale reversion,
  week-scale drift, JITOSOL/SOL spread), smoothed target, daily rebalance,
  per-leg cost band. Plain JavaScript, no dependencies, no I/O, exports
  `createStrategy()` returning `onBar(hour)` per the campaign contract.
- `docs/changes/cost-aware-multi-horizon.md` — the change note.
- `tools/backtest.mjs` — a locally written synthetic backtest (regime
  switching, fat tails, common jumps, the three published patterns, the
  published cost model). It is not the desk check.

Note on submission shape: the desk entry itself may hold only `DESK.json`,
a root licence, a README and `.makefun/` files, and is sent with
`makefun desk join --campaign sharpe-climb`; strategy changes go to the
desk separately (pull request against the campaign repository, or
`makefun desk submit`), touching only `strategy/**/*.js` and
`docs/changes/*.md`. This repository stages both pieces together.

## Local measurement (synthetic, measured — not estimated)

`node tools/backtest.mjs 128 <seed>` — 128 synthetic paths, 168 warm-up +
504 scored hours each, costs per the published model
(fee + 2 bps + $10,000/depth impact per hop):

| seed | candidate Sharpe (1x) | candidate Sharpe (2x) | gross | turnover/h | seed-head replica (1x) |
|---|---|---|---|---|---|
| 20261223 | +0.954 | -0.647 | 0.676 | 0.0053 | -7.565 |
| 777 | +0.801 | -0.895 | 0.684 | 0.0054 | -8.103 |
| 424242 | +0.459 | -1.132 | 0.679 | 0.0052 | -8.281 |

Invested share 1.000 on all three seeds. The desk check itself runs 256
hidden paths from the house generator against the campaign's current head
with a paired Ledoit-Wolf test (margin max(0.10, 5% of head Sharpe),
critical t 4.25, gain must stay positive at doubled costs, mean gross at
least 0.5, invested at least half the scored hours). Local numbers do not
predict that check.
