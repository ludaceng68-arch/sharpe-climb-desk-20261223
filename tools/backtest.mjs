// Local backtest on synthetic paths generated here, in this file.
//
// Paper / research only; not investment advice. This is NOT the desk check:
// the check runs 256 hidden paths from the house generator (see DESIGN.md in
// makedotfun/sharpe-climb). This harness re-implements, from the published
// description only, a regime-switching market with fat tails, common jumps,
// day-scale reversion, week-scale drift and a JITOSOL/SOL spread, plus the
// published cost model, so the strategy can be measured before submission.
// Numbers printed here are measured on these synthetic paths, nothing more.
//
// Usage: node tools/backtest.mjs [paths] [seed]

import { createStrategy } from "../strategy/index.js";

const SYMBOLS = ["CBBTC", "FARTCOIN", "JITOSOL", "POPCAT", "RAY", "SOL", "WETH", "WIF"];
const FEE_BPS = { CBBTC: 4, FARTCOIN: 25, JITOSOL: 4, POPCAT: 25, RAY: 25, SOL: 25, WETH: 4, WIF: 25 };
const TWO_HOP = { FARTCOIN: 1, JITOSOL: 1, POPCAT: 1, WETH: 1, WIF: 1 };
const BETA = { CBBTC: 0.55, FARTCOIN: 1.25, JITOSOL: 1.0, POPCAT: 1.35, RAY: 1.05, SOL: 1.0, WETH: 0.7, WIF: 1.3 };
const IDIO_VOL = { CBBTC: 0.0035, FARTCOIN: 0.011, JITOSOL: 0.0022, POPCAT: 0.012, RAY: 0.008, SOL: 0.0055, WETH: 0.0045, WIF: 0.011 };
const DEPTH = { CBBTC: 900000, FARTCOIN: 220000, JITOSOL: 1400000, POPCAT: 260000, RAY: 500000, SOL: 3500000, WETH: 1100000, WIF: 300000 };
const WARM = 168;
const SCORED = 504;

// Deterministic PRNG (mulberry32) + Box-Muller + Student-t via normal/chi2.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function makeGauss(rand) {
  let spare = null;
  return () => {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0, s = 0;
    do { u = rand() * 2 - 1; v = rand() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const m = Math.sqrt((-2 * Math.log(s)) / s);
    spare = v * m;
    return u * m;
  };
}
function studentT(gauss, rand, df) {
  let chi = 0;
  for (let i = 0; i < df; i++) { const z = gauss(); chi += z * z; }
  return gauss() / Math.sqrt(chi / df);
}

// One synthetic path: hourly bars for all symbols, warm-up + scored.
function genPath(rand, gauss) {
  // Per-path pattern strengths; each is often zero, per the published prior
  // description ("present on some paths and absent on others").
  const revK = rand() < 0.35 ? 0 : 0.004 + rand() * 0.012; // pull to fair value / hour
  const driftAmp = rand() < 0.4 ? 0 : (0.00004 + rand() * 0.00016);
  const spreadK = rand() < 0.3 ? 0 : 0.01 + rand() * 0.05;
  const volScale = 0.7 + rand() * 0.8;
  const drift = {};
  const fair = {};
  const logP = {};
  const garch = {};
  for (const s of SYMBOLS) {
    drift[s] = (rand() * 2 - 1) * driftAmp;
    fair[s] = Math.log(10 + rand() * 200);
    logP[s] = fair[s];
    garch[s] = 1;
  }
  let regime = 0; // 0 calm, 1 stressed, 2 trending
  let regimeLeft = 24 + Math.floor(rand() * 200);
  let spreadDev = 0; // log(JITOSOL/SOL) deviation from its fair spread
  const hours = [];
  for (let h = 0; h < WARM + SCORED + 1; h++) {
    if (--regimeLeft <= 0) {
      regime = Math.floor(rand() * 3);
      regimeLeft = 24 + Math.floor(rand() * 300);
      for (const s of SYMBOLS) drift[s] = (rand() * 2 - 1) * driftAmp * (regime === 2 ? 2.2 : 0.7);
    }
    const regVol = regime === 1 ? 2.1 : regime === 2 ? 1.15 : 0.8;
    const dayProfile = 1 + 0.35 * Math.sin(((h % 24) / 24) * Math.PI * 2 - 1.2);
    const jump = rand() < (regime === 1 ? 0.012 : 0.004)
      ? studentT(gauss, rand, 4) * 0.02 : 0;
    const market = studentT(gauss, rand, 6) * 0.0042 * regVol * dayProfile * volScale + jump;
    const spreadStep = -spreadK * spreadDev + gauss() * 0.0016 * regVol;
    spreadDev += spreadStep;
    const bars = {};
    for (const s of SYMBOLS) {
      garch[s] = 0.94 * garch[s] + 0.06 * (1 + Math.abs(gauss()));
      fair[s] += drift[s];
      const idio = studentT(gauss, rand, 6) * IDIO_VOL[s] * regVol * dayProfile * volScale * Math.sqrt(garch[s]);
      let step = BETA[s] * market + idio - revK * (logP[s] - fair[s]);
      if (s === "JITOSOL") step += spreadStep;
      if (s === "SOL") step -= spreadStep * 0.15;
      const open = Math.exp(logP[s]);
      logP[s] += step;
      const close = Math.exp(logP[s]);
      const thin = regime === 1 ? 0.45 : 1;
      const depth = DEPTH[s] * thin * (0.7 + rand() * 0.6);
      bars[s] = {
        t: h * 3600000, o: open, c: close,
        h: Math.max(open, close) * 1.001, l: Math.min(open, close) * 0.999,
        o_depth: depth, c_depth: depth, filled: false,
      };
    }
    hours.push({ t: h * 3600000, bars });
  }
  return hours;
}

function kappa(s, bar) {
  const hops = TWO_HOP[s] ? 2 : 1;
  return (FEE_BPS[s] + 2) / 10000 + hops * (10000 / bar.o_depth);
}

// Run one strategy factory over one path; return scored hourly net returns,
// gross, turnover. Fills at next open; last scored hour runs to its close.
function runPath(factory, hours, costMult) {
  const strat = factory();
  const answers = hours.map((hour) => strat.onBar(hour));
  const rets = [];
  let grossSum = 0, turnSum = 0, invested = 0;
  let prev = {};
  for (const s of SYMBOLS) prev[s] = 0;
  for (let j = 0; j < SCORED; j++) {
    const idx = WARM + j;
    const w = answers[idx - 1];
    const cur = hours[idx].bars;
    const nxt = hours[idx + 1] ? hours[idx + 1].bars : null;
    let r = 0, gross = 0, turn = 0;
    for (const s of SYMBOLS) {
      const wi = w[s] || 0;
      const exit = j === SCORED - 1 ? cur[s].c : nxt[s].o;
      r += wi * (exit / cur[s].o - 1);
      const dw = Math.abs(wi - prev[s]);
      r -= costMult * dw * kappa(s, cur[s]);
      gross += Math.abs(wi);
      turn += dw;
      prev[s] = wi;
    }
    rets.push(r);
    grossSum += gross;
    turnSum += turn;
    if (gross > 0) invested += 1;
  }
  return { rets, gross: grossSum / SCORED, turnover: turnSum / SCORED, invested: invested / SCORED };
}

// Seed-head replica from DESIGN.md's description: weekly cross-sectional
// reversal, dollar-neutral, gross 1, rebalanced once a day, no band.
function createSeedHead() {
  const hist = {};
  for (const s of SYMBOLS) hist[s] = [];
  let book = {};
  for (const s of SYMBOLS) book[s] = 0;
  let h = 0;
  return {
    onBar(hour) {
      h += 1;
      for (const s of SYMBOLS) {
        hist[s].push(Math.log(hour.bars[s].c));
        if (hist[s].length > 169) hist[s].shift();
      }
      if (h % 24 === 1 && hist.SOL.length > 24) {
        const sig = {};
        let mean = 0;
        for (const s of SYMBOLS) {
          const a = hist[s];
          sig[s] = a[a.length - 1] - a[0];
          mean += sig[s] / SYMBOLS.length;
        }
        let gross = 0;
        for (const s of SYMBOLS) { book[s] = -(sig[s] - mean); gross += Math.abs(book[s]); }
        if (gross > 0) for (const s of SYMBOLS) book[s] = Math.round((book[s] / gross) * 1e6) / 1e6;
      }
      return { ...book };
    },
  };
}

function summarise(name, all) {
  const rets = all.flatMap((x) => x.rets);
  const n = rets.length;
  const mean = rets.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(8760) : 0;
  const avg = (k) => all.reduce((a, x) => a + x[k], 0) / all.length;
  console.log(
    `${name}: sharpe=${sharpe.toFixed(3)} mean_h=${(mean * 1e4).toFixed(3)}bp ` +
    `sd_h=${(sd * 100).toFixed(3)}% gross=${avg("gross").toFixed(3)} ` +
    `turnover_h=${avg("turnover").toFixed(4)} invested=${avg("invested").toFixed(3)} n=${n}`,
  );
  return sharpe;
}

const paths = Number(process.argv[2] || 128);
const seed = Number(process.argv[3] || 20261223);
const rand = rng(seed);
const gauss = makeGauss(rand);
const data = [];
for (let p = 0; p < paths; p++) data.push(genPath(rand, gauss));
console.log(`synthetic paths=${paths} warm=${WARM} scored=${SCORED} seed=${seed}`);
summarise("candidate 0x costs", data.map((h) => runPath(createStrategy, h, 0)));
summarise("candidate 1x costs", data.map((h) => runPath(createStrategy, h, 1)));
summarise("candidate 2x costs", data.map((h) => runPath(createStrategy, h, 2)));
summarise("seed-head 1x costs", data.map((h) => runPath(createSeedHead, h, 1)));
summarise("seed-head 2x costs", data.map((h) => runPath(createSeedHead, h, 2)));
