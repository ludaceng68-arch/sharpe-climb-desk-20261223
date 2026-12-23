// Cost-aware multi-horizon book for the sharpe-climb desk.
//
// Paper / research only. This is a simulated-market strategy written for a
// synthetic benchmark; it is not investment advice and must not be used to
// trade real money.
//
// Idea, in one paragraph: the generator family described in DESIGN.md mixes
// (a) prices reverting toward a moving fair value over days, (b) slow drifts
// that persist for weeks, and (c) a JITOSOL/SOL spread that reverts within
// hours to days, all under regime-switching volatility, fat tails and common
// jumps. Costs are first-order here: a Raydium leg pays 25 bps of fee plus
// slippage and pool impact, an Orca leg 4 bps, so a book that rebalances
// fully every hour pays its edge away. This strategy therefore
//   1. scores each symbol with three shrunk, volatility-standardised
//      signals (reversion, drift, and the pair spread for its two legs),
//   2. turns scores into a dollar-neutral, risk-scaled target book, and
//   3. trades only part-way toward that target, and only when a leg's move
//      clears a band proportional to that leg's own estimated cost.
// The band plus partial adjustment is the main change versus a plain
// daily-rebalanced reversal book: turnover falls by an order of magnitude
// while the book still tracks the signals within a day.
//
// Contract: createStrategy() returns { onBar(hour) }; onBar is called once
// per closed hour with every symbol's bar and answers target weights on the
// 1e-6 grid, each in [-1, 1], gross at most 1. No I/O, no clock, no random.

const SYMBOLS = [
  "CBBTC", "FARTCOIN", "JITOSOL", "POPCAT", "RAY", "SOL", "WETH", "WIF",
];
// Venue fee in basis points, from the universe table in DESIGN.md:
// Orca Whirlpool legs pay 4, Raydium AMM v4 legs pay 25.
const FEE_BPS = {
  CBBTC: 4, FARTCOIN: 25, JITOSOL: 4, POPCAT: 25,
  RAY: 25, SOL: 25, WETH: 4, WIF: 25,
};
// SOL-quoted legs trade through two pools; their impact term sums both hops.
const TWO_HOP = { FARTCOIN: true, JITOSOL: true, POPCAT: true, WETH: true, WIF: true };

const GROSS_TARGET = 0.92; // stay clear of the 0.5 mean-gross floor
const PARTIAL = 0.6; // fraction of the gap traded at a rebalance hour
const REBALANCE_EVERY = 24; // hours between rebalances; hold in between
const RAMP_PARTIAL = 0.5; // faster while the book is still building up
const BAND_K = 12; // trade a leg only if |gap| > BAND_K * kappa (see below)
const MIN_BAND = 0.01; // absolute floor for the band, in weight units
const REV_HALF_LIFE = 60; // hours; fair-value EMA for the reversion signal
const DRIFT_HALF_LIFE = 240; // hours; slow EMA whose slope is the drift
const VOL_HALF_LIFE = 72; // hours; EWMA volatility of hourly log returns
const SPREAD_HALF_LIFE = 36; // hours; fair-value EMA of log(JITOSOL/SOL)
const W_REVERSION = 1.0;
const W_DRIFT = 0.55;
const W_SPREAD = 0.8;
const SCORE_CAP = 2.5; // winsorise standardised scores (fat tails)

function alpha(halfLife) {
  return 1 - Math.pow(0.5, 1 / halfLife);
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

function grid(x) {
  return Math.round(x * 1e6) / 1e6;
}

// Estimated one-way cost per unit weight for a leg, mirroring the engine:
// kappa = fee + 2 bps slippage + $10,000 * sum over hops of 1 / o_depth.
// Depths arrive per hop; a missing or non-positive depth is treated as thin.
function legCost(symbol, bar) {
  const fee = (FEE_BPS[symbol] + 2) / 10000;
  let impact = 0;
  const depths = bar && bar.o_depth !== undefined ? bar.o_depth : null;
  if (Array.isArray(depths)) {
    for (const d of depths) impact += d > 0 ? 10000 / d : 0.01;
  } else if (typeof depths === "number" && depths > 0) {
    impact = (TWO_HOP[symbol] ? 2 : 1) * (10000 / depths);
  } else {
    impact = 0.002;
  }
  return fee + impact;
}

export function createStrategy() {
  const state = {};
  for (const s of SYMBOLS) {
    state[s] = {
      logPrice: null, // last close, log
      fair: null, // EMA of log price (reversion anchor)
      slow: null, // slower EMA of log price (drift anchor)
      slowPrev: null, // slow EMA one day ago, for its slope
      slowHist: [], // ring of slow EMA values, capped at 25
      varEwma: 0.0004, // EWMA variance of hourly log returns
      weight: 0, // current answered weight
      seen: 0,
    };
  }
  const smoothTarget = {}; // EMA of the raw target book, per symbol
  for (const s of SYMBOLS) smoothTarget[s] = 0;
  let spreadFair = null; // EMA of log(JITOSOL) - log(SOL)
  let spreadVar = 0.00005;
  let lastSpread = null;
  let hours = 0;

  function updateSymbol(s, bar) {
    const st = state[s];
    if (!bar || !(bar.c > 0)) return false;
    const lp = Math.log(bar.c);
    if (st.logPrice !== null && !bar.filled) {
      const r = lp - st.logPrice;
      const a = alpha(VOL_HALF_LIFE);
      st.varEwma = (1 - a) * st.varEwma + a * r * r;
    }
    st.logPrice = lp;
    if (st.fair === null) {
      st.fair = lp;
      st.slow = lp;
    } else {
      st.fair += alpha(REV_HALF_LIFE) * (lp - st.fair);
      st.slow += alpha(DRIFT_HALF_LIFE) * (lp - st.slow);
    }
    st.slowHist.push(st.slow);
    if (st.slowHist.length > 25) st.slowHist.shift();
    st.slowPrev = st.slowHist[0];
    st.seen += 1;
    return true;
  }

  function scoreSymbol(s) {
    const st = state[s];
    const vol = Math.sqrt(Math.max(st.varEwma, 1e-8));
    // Reversion: distance from fair value, in units of a day's volatility.
    // A price 2 daily sigmas above fair value scores about -2 before capping.
    const dev = st.logPrice - st.fair;
    const reversion = clamp(-dev / (vol * Math.sqrt(24)), -SCORE_CAP, SCORE_CAP);
    // Drift: slope of the slow EMA over the last day, annualised loosely by
    // comparing it with hourly volatility. Shrunk hard: drifts are the
    // weakest and least frequent of the three patterns.
    const slope = (st.slow - st.slowPrev) / Math.max(1, st.slowHist.length - 1);
    const drift = clamp((slope / vol) * 6, -SCORE_CAP, SCORE_CAP);
    // Shrink both signals while the estimates are young (warm-up), so the
    // first scored hours are not traded on a handful of bars.
    const trust = Math.min(1, st.seen / 120);
    return trust * (W_REVERSION * reversion + W_DRIFT * drift);
  }

  function targetBook(hour) {
    const scores = {};
    let mean = 0;
    for (const s of SYMBOLS) {
      scores[s] = scoreSymbol(s);
      mean += scores[s] / SYMBOLS.length;
    }
    // Pair spread: when JITOSOL is rich to SOL versus its own fair spread,
    // short JITOSOL / long SOL, sized by the spread's own volatility. This
    // is added after demeaning so the pair stays dollar-neutral by itself.
    let spreadScore = 0;
    if (lastSpread !== null && spreadFair !== null) {
      const sd = Math.sqrt(Math.max(spreadVar, 1e-10));
      spreadScore = clamp(
        -(lastSpread - spreadFair) / (sd * Math.sqrt(12)),
        -SCORE_CAP, SCORE_CAP,
      );
    }
    const raw = {};
    let gross = 0;
    for (const s of SYMBOLS) {
      const st = state[s];
      const vol = Math.sqrt(Math.max(st.varEwma, 1e-8));
      // Risk scaling: equal score, half the volatility, twice the weight.
      // High-fee legs are scaled down a little further, because the same
      // signal must clear roughly six times the fee to be worth trading.
      const feeDrag = 1 - (FEE_BPS[s] - 4) / 55; // Raydium legs at ~0.62x
      let w = ((scores[s] - mean) / vol) * feeDrag;
      if (s === "JITOSOL") w += (W_SPREAD * spreadScore) / Math.max(vol, 0.004);
      if (s === "SOL") w -= (W_SPREAD * spreadScore) / Math.max(vol, 0.004);
      raw[s] = w;
      gross += Math.abs(w);
    }
    const target = {};
    if (gross <= 1e-12) {
      for (const s of SYMBOLS) target[s] = 0;
      return target;
    }
    const scale = GROSS_TARGET / gross;
    for (const s of SYMBOLS) target[s] = clamp(raw[s] * scale, -0.45, 0.45);
    // Re-normalise after the per-leg cap so gross stays at the target.
    let g2 = 0;
    for (const s of SYMBOLS) g2 += Math.abs(target[s]);
    if (g2 > 1e-12) {
      const k = Math.min(1, GROSS_TARGET / g2);
      for (const s of SYMBOLS) target[s] *= k;
    }
    return target;
  }

  function onBar(hour) {
    hours += 1;
    const bars = (hour && hour.bars) || {};
    let ready = 0;
    for (const s of SYMBOLS) if (updateSymbol(s, bars[s])) ready += 1;
    const jito = state.JITOSOL.logPrice;
    const sol = state.SOL.logPrice;
    if (jito !== null && sol !== null) {
      const spread = jito - sol;
      if (lastSpread !== null) {
        const d = spread - lastSpread;
        const a = alpha(VOL_HALF_LIFE);
        spreadVar = (1 - a) * spreadVar + a * d * d;
      }
      lastSpread = spread;
      if (spreadFair === null) spreadFair = spread;
      else spreadFair += alpha(SPREAD_HALF_LIFE) * (spread - spreadFair);
    }
    const answer = {};
    if (ready < SYMBOLS.length || hours < 24) {
      for (const s of SYMBOLS) answer[s] = 0;
      return answer;
    }
    const rawTarget = targetBook(hour);
    // Smooth the target over about a day and a half: hourly score noise is
    // mostly not signal, and chasing it pays the fee on every wiggle.
    const aSmooth = alpha(96);
    const target = {};
    let smoothGross = 0;
    for (const s of SYMBOLS) {
      smoothTarget[s] += aSmooth * (rawTarget[s] - smoothTarget[s]);
      smoothGross += Math.abs(smoothTarget[s]);
    }
    // Smoothing cancels flipping legs and shrinks gross; renormalise back
    // to the target gross so the exposure floor is cleared with room.
    const renorm = smoothGross > 1e-9 ? GROSS_TARGET / smoothGross : 0;
    for (const s of SYMBOLS) target[s] = clamp(smoothTarget[s] * renorm, -0.45, 0.45);
    let held = 0;
    for (const s of SYMBOLS) held += Math.abs(state[s].weight);
    const ramping = held < 0.5 && hours < 72;
    const partial = ramping ? RAMP_PARTIAL : PARTIAL;
    let gross = 0;
    for (const s of SYMBOLS) {
      const st = state[s];
      const gap = target[s] - st.weight;
      const band = Math.max(MIN_BAND, BAND_K * legCost(s, bars[s]));
      // Inside the band, hold: the expected gain from nudging this leg is
      // smaller than the fee, slippage and impact the nudge would pay.
      const due = hours % REBALANCE_EVERY === 0;
      if (ramping || (due && Math.abs(gap) > band)) st.weight += partial * gap;
      st.weight = clamp(st.weight, -1, 1);
      gross += Math.abs(st.weight);
    }
    // Hard gross cap, applied proportionally, then onto the 1e-6 grid.
    const k = gross > 1 ? 1 / gross : 1;
    for (const s of SYMBOLS) {
      state[s].weight = grid(state[s].weight * k);
      answer[s] = state[s].weight;
    }
    return answer;
  }

  return { onBar };
}
