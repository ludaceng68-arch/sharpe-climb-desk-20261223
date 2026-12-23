# Cost-aware multi-horizon book

Paper / research only; not investment advice. Simulated markets only.

One change, in `strategy/index.js` (plain JavaScript, no dependencies, no I/O):

- Three volatility-standardised, winsorised signals per symbol: reversion
  toward a 60-hour-half-life fair-value EMA, slow drift from a
  240-hour-half-life EMA slope (shrunk), and a JITOSOL/SOL spread-reversion
  overlay on those two legs.
- Dollar-neutral target book, risk-scaled by EWMA volatility, with
  high-fee (Raydium, 25 bps) legs scaled down versus Orca (4 bps) legs.
- Execution is where most of the gain is expected: the target is smoothed
  over a 96-hour half-life and renormalised to gross 0.92, the book
  rebalances only once a day, trades 60% of the gap, and only on legs whose
  gap clears a band proportional to that leg's estimated cost
  (fee + 2 bps + $10,000/depth impact per hop).

Measured locally on this repo's own synthetic generator
(`node tools/backtest.mjs 128 <seed>`, 128 paths x 504 scored hours,
published cost model): Sharpe about +0.46 to +0.95 at 1x costs across three
seeds, mean gross about 0.68, turnover about 0.0053/hour, invested 100% of
scored hours; negative at 2x costs. The seed-head replica measured about
-7.6 to -8.3 on the same paths. These are synthetic-path measurements from
a locally written generator, not the desk check and not a live-market claim.
