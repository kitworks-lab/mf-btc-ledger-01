import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Strategy } from '../src/strategy.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DEV_CANDLES_DIR = path.resolve(
  REPO_ROOT,
  '../kit/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4-kit/dataset/candles',
);

const UNIVERSE = ['ETH', 'SOL', 'RAY'];
const PBTC_PER_BTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const BASE_T0 = 1_796_084_100_000;

function makePrng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNormal(rng) {
  let spare = null;
  return () => {
    if (spare !== null) {
      const v = spare;
      spare = null;
      return v;
    }
    let u = 0;
    let v = 0;
    while (u <= 1e-12) u = rng();
    while (v <= 1e-12) v = rng();
    const mag = Math.sqrt(-2 * Math.log(u));
    spare = mag * Math.sin(2 * Math.PI * v);
    return mag * Math.cos(2 * Math.PI * v);
  };
}

/**
 * Exact BigInt replay engine mirroring sim/btc-ledger/ledger.ts with configurable feeBps.
 */
function replaySteps(steps, feeBps = 30n, strategyFactory = () => new Strategy()) {
  const afterFee = (x) => (x * (BPS - feeBps)) / BPS;
  const val = (q, p) => (q * p) / QTY_PER_UNIT;

  const strat = strategyFactory();
  let btc = PBTC_PER_BTC;
  const qty = new Map(UNIVERSE.map((a) => [a, 0n]));
  const latest = new Map();
  const curve = [PBTC_PER_BTC];
  let pending = [];
  let trades = 0;
  let rejected = 0;
  let rejectedNonGap = 0;
  const rejectReasons = [];
  const fills = [];
  const decisions = [];

  const equity = () => {
    let e = btc;
    for (const [a, q] of qty) {
      if (q > 0n) e += val(q, latest.get(a));
    }
    return e;
  };

  const last = steps.length - 1;
  for (let k = 0; k < steps.length; k += 1) {
    const step = steps[k];
    const opens = new Map(step.map((cd) => [cd.asset, cd.o]));
    for (const p of pending) {
      const open = opens.get(p.asset);
      if (open === undefined) {
        rejected += 1;
        rejectReasons.push(`step ${k} ${p.asset}: no_candle`);
        continue;
      }
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
        if (q === 0n) {
          rejected += 1;
          rejectedNonGap += 1;
          rejectReasons.push(`step ${k} ${p.asset}: zero_qty`);
          continue;
        }
        btc -= p.amount;
        qty.set(p.asset, qty.get(p.asset) + q);
        trades += 1;
        fills.push({ step: k, asset: p.asset, side: 'buy', price: open, btc: p.amount });
      } else {
        const gross = val(p.amount, open);
        const proceeds = afterFee(gross);
        btc += proceeds;
        qty.set(p.asset, qty.get(p.asset) - p.amount);
        trades += 1;
        fills.push({ step: k, asset: p.asset, side: 'sell', price: open, btc: proceeds });
      }
    }
    pending = [];

    for (const cd of step) {
      latest.set(cd.asset, cd.c);
      const d = strat.onCandle({
        asset: cd.asset,
        t: cd.t,
        open: cd.o,
        high: cd.h,
        low: cd.l,
        close: cd.c,
      });
      decisions.push(d.action === 'hold' ? 'h' : `${d.action[0]}${d.pct}`);
      if (d.action === 'hold') continue;
      if (k === last) {
        rejected += 1;
        rejectedNonGap += 1;
        rejectReasons.push(`step ${k} ${cd.asset}: after_end`);
        continue;
      }
      const want = (equity() * BigInt(d.pct)) / 100n;
      if (d.action === 'buy') {
        const waiting = pending.reduce((s, p) => (p.side === 'buy' ? s + p.amount : s), 0n);
        if (want > btc - waiting) {
          rejected += 1;
          rejectedNonGap += 1;
          rejectReasons.push(`step ${k} ${cd.asset}: insufficient_btc`);
          continue;
        }
        pending.push({ asset: cd.asset, side: 'buy', amount: want, step: k });
      } else {
        const selling = pending.reduce(
          (s, p) => (p.side === 'sell' && p.asset === cd.asset ? s + p.amount : s),
          0n,
        );
        const left = qty.get(cd.asset) - selling;
        if (left <= 0n) {
          rejected += 1;
          rejectedNonGap += 1;
          rejectReasons.push(`step ${k} ${cd.asset}: no_position`);
          continue;
        }
        const q = (want * QTY_PER_UNIT) / cd.c;
        if (q === 0n) {
          rejected += 1;
          rejectedNonGap += 1;
          rejectReasons.push(`step ${k} ${cd.asset}: zero_qty`);
          continue;
        }
        pending.push({ asset: cd.asset, side: 'sell', amount: q >= left ? left : q, step: k });
      }
    }
    curve.push(equity());
  }

  for (const p of pending) {
    rejected += 1;
    rejectedNonGap += 1;
    rejectReasons.push(`step ${last} ${p.asset}: after_end`);
  }
  for (const a of UNIVERSE) {
    const q = qty.get(a);
    if (q === 0n) continue;
    const price = latest.get(a);
    btc += afterFee(val(q, price));
    qty.set(a, 0n);
  }
  curve.push(btc);

  let peak = curve[0];
  let num = 1n;
  let den = 1n;
  for (const e of curve) {
    if (e > peak) peak = e;
    if (e * den < num * peak) {
      num = e;
      den = peak;
    }
  }
  const finalBtc = Number(btc) / 1e12;
  const scoreBtc = Number((btc * num) / den) / 1e12;
  const ddPct = (Number(den - num) / Number(den)) * 100;

  return {
    finalBtc,
    scoreBtc,
    ddPct,
    trades,
    rejected,
    rejectedNonGap,
    rejectReasons,
    fills,
    decisions,
    shadowBtc: strat.ledger.btc,
    shadowTrades: strat.ledger.trades,
  };
}

function loadDevSteps() {
  if (!fs.existsSync(path.join(DEV_CANDLES_DIR, 'BTC.ndjson.gz'))) return null;
  const load = (name) =>
    zlib
      .gunzipSync(fs.readFileSync(path.join(DEV_CANDLES_DIR, `${name}.ndjson.gz`)))
      .toString('utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));

  const btc = load('BTC');
  const btcByT = new Map(btc.map((c) => [c.t, c]));
  const assetMaps = new Map();
  for (const sym of UNIVERSE) {
    assetMaps.set(sym, new Map(load(sym).map((c) => [c.t, c])));
  }

  const steps = [];
  for (const b of btc) {
    const bo = BigInt(b.o);
    const bh = BigInt(b.h);
    const bl = BigInt(b.l);
    const bc = BigInt(b.c);
    const step = [];
    for (const sym of UNIVERSE) {
      const a = assetMaps.get(sym).get(b.t);
      if (!a) continue;
      const o = (BigInt(a.o) * PBTC_PER_BTC) / bo;
      const c = (BigInt(a.c) * PBTC_PER_BTC) / bc;
      const h1 = (BigInt(a.h) * PBTC_PER_BTC) / bl;
      const l1 = (BigInt(a.l) * PBTC_PER_BTC) / bh;
      const h = o > c ? (o > h1 ? o : h1) : c > h1 ? c : h1;
      const l = o < c ? (o < l1 ? o : l1) : c < l1 ? c : l1;
      step.push({ asset: sym, t: b.t, o, h, l, c });
    }
    steps.push(step);
  }
  return steps;
}

function buildStepsFromLogRets(retSeriesByAsset, opts = {}) {
  const n = retSeriesByAsset.ETH.length;
  const basePrices = { ETH: 35_000_000_000n, SOL: 2_200_000_000n, RAY: 45_000_000n };
  const gapProb = opts.gapProb ?? 0;
  const wickMult = opts.wickMult ?? 1.0;
  const rng = makePrng(opts.seed ?? 999);

  const cur = {
    ETH: Number(basePrices.ETH),
    SOL: Number(basePrices.SOL),
    RAY: Number(basePrices.RAY),
  };
  const steps = [];
  for (let k = 0; k < n; k += 1) {
    const t = BASE_T0 + k * STEP_MS;
    const step = [];
    const btcGap = gapProb > 0 && k > 0 && k < n - 1 && rng() < gapProb * 0.25;
    if (btcGap) {
      for (const sym of UNIVERSE) cur[sym] *= Math.exp(retSeriesByAsset[sym][k]);
      steps.push(step);
      continue;
    }
    for (const sym of UNIVERSE) {
      const r = retSeriesByAsset[sym][k];
      const open = cur[sym];
      const close = Math.max(1000, open * Math.exp(r));
      cur[sym] = close;
      if (gapProb > 0 && k > 0 && k < n - 1 && rng() < gapProb) {
        continue;
      }
      const oB = BigInt(Math.round(open));
      const cB = BigInt(Math.round(close));
      const hiRef = Math.max(open, close) * (1 + 0.004 * wickMult);
      const loRef = Math.min(open, close) * Math.max(0.5, 1 - 0.004 * wickMult);
      step.push({
        asset: sym,
        t,
        o: oB,
        h: BigInt(Math.round(hiRef)),
        l: BigInt(Math.round(loRef)),
        c: cB,
      });
    }
    steps.push(step);
  }
  return steps;
}

function genRegimes(devSteps) {
  const N = 288;
  const regimes = [];

  // 1. Strong Alt Bull (+14% to +22% trends)
  {
    const norm = makeNormal(makePrng(101));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      const common = norm() * 0.0022;
      rets.ETH.push(0.00058 + common + norm() * 0.0018);
      rets.SOL.push(0.00072 + common * 1.15 + norm() * 0.0024);
      rets.RAY.push(0.00050 + common * 1.2 + norm() * 0.0030);
    }
    regimes.push({
      name: '01_strong_alt_bull',
      kind: 'bull',
      steps: buildStepsFromLogRets(rets),
      minScore: 1.04,
    });
  }

  // 2. Severe Alt Bear (-15% to -25% bleed vs BTC)
  {
    const norm = makeNormal(makePrng(202));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      const common = norm() * 0.0024;
      rets.ETH.push(-0.00058 + common + norm() * 0.0018);
      rets.SOL.push(-0.00078 + common * 1.15 + norm() * 0.0026);
      rets.RAY.push(-0.00095 + common * 1.3 + norm() * 0.0032);
    }
    regimes.push({
      name: '02_severe_alt_bear',
      kind: 'defensive',
      steps: buildStepsFromLogRets(rets),
      minScore: 0.985,
    });
  }

  // 3. High-Vol Sideways Chop / Whipsaw
  {
    const norm = makeNormal(makePrng(303));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      const wave1 = Math.cos((k / 14) * Math.PI) * 0.0042;
      const wave2 = Math.cos((k / 11 + 1.1) * Math.PI) * 0.0052;
      const wave3 = Math.cos((k / 9 + 2.2) * Math.PI) * 0.0060;
      rets.ETH.push(wave1 + norm() * 0.0028);
      rets.SOL.push(wave2 + norm() * 0.0035);
      rets.RAY.push(wave3 + norm() * 0.0042);
    }
    regimes.push({
      name: '03_high_vol_chop',
      kind: 'defensive',
      steps: buildStepsFromLogRets(rets),
      minScore: 0.96,
    });
  }

  // 4. Flash Crash & V-Recovery
  {
    const norm = makeNormal(makePrng(404));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      let drift = 0.00005;
      if (k >= 70 && k < 92) drift = -0.0068; // -15% flash crash
      else if (k >= 92 && k < 150) drift = 0.0032; // +20% V-recovery
      else if (k >= 150) drift = 0.0002;
      const common = norm() * 0.0018;
      rets.ETH.push(drift * 0.9 + common + norm() * 0.0015);
      rets.SOL.push(drift * 1.1 + common + norm() * 0.0020);
      rets.RAY.push(drift * 1.2 + common + norm() * 0.0025);
    }
    regimes.push({
      name: '04_flash_crash_v_recovery',
      kind: 'recovery',
      steps: buildStepsFromLogRets(rets),
      minScore: 1.00,
    });
  }

  // 5. Inverted-V Bull Trap (pump then dump)
  {
    const norm = makeNormal(makePrng(505));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      let drift = 0;
      if (k >= 20 && k < 120) drift = 0.00105; // +10.5% pump
      else if (k >= 120 && k < 230) drift = -0.00145; // -16% dump
      else drift = -0.0001;
      const common = norm() * 0.0018;
      rets.ETH.push(drift * 0.9 + common + norm() * 0.0015);
      rets.SOL.push(drift * 1.05 + common + norm() * 0.0020);
      rets.RAY.push(drift * 1.2 + common + norm() * 0.0024);
    }
    regimes.push({
      name: '05_inverted_v_bull_trap',
      kind: 'trap',
      steps: buildStepsFromLogRets(rets),
      minScore: 0.985,
    });
  }

  // 6. Single-Asset Rotation (ETH -> SOL -> RAY)
  {
    const norm = makeNormal(makePrng(606));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      const dETH = k >= 16 && k < 106 ? 0.00125 : -0.00025;
      const dSOL = k >= 106 && k < 196 ? 0.00140 : -0.00025;
      const dRAY = k >= 196 && k < 282 ? 0.00150 : -0.00025;
      rets.ETH.push(dETH + norm() * 0.0018);
      rets.SOL.push(dSOL + norm() * 0.0022);
      rets.RAY.push(dRAY + norm() * 0.0026);
    }
    regimes.push({
      name: '06_single_asset_rotation',
      kind: 'rotation',
      steps: buildStepsFromLogRets(rets),
      minScore: 1.03,
    });
  }

  // 7. Delayed Breakout (flat chop 180 steps then surge)
  {
    const norm = makeNormal(makePrng(707));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      const drift = k < 185 ? 0 : 0.00125;
      const common = norm() * 0.0018;
      rets.ETH.push(drift * 1.0 + common + norm() * 0.0015);
      rets.SOL.push(drift * 0.95 + common + norm() * 0.0020);
      rets.RAY.push(drift * 1.15 + common + norm() * 0.0025);
    }
    regimes.push({
      name: '07_delayed_breakout',
      kind: 'bull',
      steps: buildStepsFromLogRets(rets),
      minScore: 1.02,
    });
  }

  // 8. Missing-Candle Gaps (2% random gaps)
  {
    const norm = makeNormal(makePrng(808));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      const drift = k > 80 && k < 210 ? 0.00085 : -0.0001;
      const common = norm() * 0.0020;
      rets.ETH.push(drift + common + norm() * 0.0016);
      rets.SOL.push(drift * 1.1 + common + norm() * 0.0022);
      rets.RAY.push(drift * 0.9 + common + norm() * 0.0026);
    }
    regimes.push({
      name: '08_missing_candle_gaps',
      kind: 'gaps',
      steps: buildStepsFromLogRets(rets, { gapProb: 0.02, seed: 818 }),
      minScore: 0.985,
    });
  }

  // 9. Time-Reversed Dev Window (out-of-sample mirror)
  if (devSteps !== null) {
    const revRets = { ETH: [], SOL: [], RAY: [] };
    for (const sym of UNIVERSE) {
      const closes = devSteps.map((s) => Number(s.find((x) => x.asset === sym).c));
      const reversed = [...closes].reverse();
      revRets[sym].push(0);
      for (let k = 1; k < reversed.length; k += 1) {
        revRets[sym].push(Math.log(reversed[k] / reversed[k - 1]));
      }
    }
    regimes.push({
      name: '09_reversed_dev_window',
      kind: 'defensive',
      steps: buildStepsFromLogRets(revRets),
      minScore: 0.985,
    });

    // 10. Block-Bootstrapped Dev Windows (3 deterministic seeds)
    const devRets = { ETH: [], SOL: [], RAY: [] };
    for (const sym of UNIVERSE) {
      const closes = devSteps.map((s) => Number(s.find((x) => x.asset === sym).c));
      for (let k = 1; k < closes.length; k += 1) {
        devRets[sym].push(Math.log(closes[k] / closes[k - 1]));
      }
    }
    const blockLen = 12;
    const numBlocks = Math.floor(devRets.ETH.length / blockLen);
    for (const bSeed of [1001, 1002, 1003]) {
      const rng = makePrng(bSeed);
      const boot = { ETH: [], SOL: [], RAY: [] };
      while (boot.ETH.length < N) {
        const bIdx = Math.floor(rng() * numBlocks);
        const start = bIdx * blockLen;
        for (let j = 0; j < blockLen && boot.ETH.length < N; j += 1) {
          boot.ETH.push(devRets.ETH[start + j]);
          boot.SOL.push(devRets.SOL[start + j]);
          boot.RAY.push(devRets.RAY[start + j]);
        }
      }
      regimes.push({
        name: `10_bootstrap_dev_${bSeed}`,
        kind: 'bootstrap',
        steps: buildStepsFromLogRets(boot),
        minScore: 0.975,
      });
    }
  }

  // 11. Low-Vol Near-Flat Grind
  {
    const norm = makeNormal(makePrng(1111));
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      rets.ETH.push(0.00001 + norm() * 0.0014);
      rets.SOL.push(-0.00001 + norm() * 0.0016);
      rets.RAY.push(0.00002 + norm() * 0.0018);
    }
    regimes.push({
      name: '11_low_vol_flat_grind',
      kind: 'defensive',
      steps: buildStepsFromLogRets(rets),
      minScore: 0.99,
    });
  }

  // 12. Fakeout Wicks / High Noise Spikes
  {
    const rng = makePrng(1212);
    const norm = makeNormal(rng);
    const rets = { ETH: [], SOL: [], RAY: [] };
    for (let k = 0; k < N; k += 1) {
      for (const sym of UNIVERSE) {
        const prev = rets[sym].length > 0 ? rets[sym][rets[sym].length - 1] : 0;
        let r = norm() * 0.0026 - 0.35 * prev;
        if (k % 19 === 7 && sym === 'RAY') r += 0.028;
        if (k % 19 === 8 && sym === 'RAY') r -= 0.029;
        if (k % 23 === 11 && sym === 'SOL') r += 0.024;
        if (k % 23 === 12 && sym === 'SOL') r -= 0.025;
        rets[sym].push(r);
      }
    }
    regimes.push({
      name: '12_fakeout_wicks_noise',
      kind: 'defensive',
      steps: buildStepsFromLogRets(rets, { wickMult: 4.0 }),
      minScore: 0.98,
    });
  }

  return regimes;
}

const devSteps = loadDevSteps();
const regimes = genRegimes(devSteps);

test('Dev dataset: 1x fee (30bps) and 2x fee (60bps) profitability, zero rejections, determinism', () => {
  if (devSteps === null) return;
  const r1 = replaySteps(devSteps, 30n);
  const r2 = replaySteps(devSteps, 60n);
  const r1Again = replaySteps(devSteps, 30n);

  console.log('\n=== DEV DATASET RESULTS ===');
  console.log(
    `dev_1x_30bps | score=${r1.scoreBtc.toFixed(6)} | final=${r1.finalBtc.toFixed(6)} | dd=${r1.ddPct.toFixed(3)}% | trades=${r1.trades} | rej=${r1.rejected}`,
  );
  console.log(
    `dev_2x_60bps | score=${r2.scoreBtc.toFixed(6)} | final=${r2.finalBtc.toFixed(6)} | dd=${r2.ddPct.toFixed(3)}% | trades=${r2.trades} | rej=${r2.rejected}`,
  );

  assert.equal(r1.rejected, 0, `Unexpected rejections on dev: ${r1.rejectReasons.join('; ')}`);
  assert.ok(r1.trades >= 1, 'Must execute at least 1 trade on dev');
  assert.ok(r1.finalBtc > 1.0, `Expected finalBtc > 1.0 on dev 1x, got ${r1.finalBtc}`);
  assert.ok(r1.scoreBtc > 1.0, `Expected scoreBtc > 1.0 on dev 1x, got ${r1.scoreBtc}`);
  assert.ok(r2.finalBtc > 1.0, `Expected finalBtc > 1.0 on dev 2x fee, got ${r2.finalBtc}`);
  assert.deepEqual(r1.decisions, r1Again.decisions, 'Strategy must be strictly deterministic');
});

test('12-regime multi-market stress suite: compliance, drawdown control, zero logic rejections, determinism', () => {
  console.log('\n=== 12-REGIME STRESS SUITE ===');
  console.log('Regime                     | Score    | Final    | MaxDD   | Trades | Rej | NonGapRej');
  console.log('---------------------------+----------+----------+---------+--------+-----+----------');

  const failures = [];
  let sumScore = 0;
  for (const reg of regimes) {
    const res1 = replaySteps(reg.steps, 30n);
    const res2 = replaySteps(reg.steps, 30n);
    sumScore += res1.scoreBtc;

    console.log(
      `${reg.name.padEnd(26)} | ${res1.scoreBtc.toFixed(6)} | ${res1.finalBtc.toFixed(6)} | ${res1.ddPct.toFixed(3).padStart(6)}% | ${String(res1.trades).padStart(6)} | ${String(res1.rejected).padStart(3)} | ${String(res1.rejectedNonGap).padStart(9)}`,
    );

    if (JSON.stringify(res1.decisions) !== JSON.stringify(res2.decisions)) {
      failures.push(`${reg.name}: determinism failed`);
    }
    if (res1.trades < 1) {
      failures.push(`${reg.name}: trades must be >= 1, got ${res1.trades}`);
    }
    if (res1.shadowTrades !== res1.trades) {
      failures.push(`${reg.name}: shadowTrades ${res1.shadowTrades} !== exact trades ${res1.trades}`);
    }
    if (res1.rejectedNonGap !== 0) {
      failures.push(`${reg.name}: non-gap rejections must be 0, got: ${res1.rejectReasons.join('; ')}`);
    }
    if (reg.kind !== 'gaps' && res1.rejected !== 0) {
      failures.push(`${reg.name}: rejected must be 0, got: ${res1.rejectReasons.join('; ')}`);
    }
    if (res1.scoreBtc < reg.minScore) {
      failures.push(`${reg.name}: score ${res1.scoreBtc.toFixed(6)} below floor ${reg.minScore}`);
    }
  }
  console.log('---------------------------+----------+----------+---------+--------+-----+----------');
  console.log(`MEAN ACROSS ${regimes.length} REGIMES    | ${(sumScore / regimes.length).toFixed(6)}`);

  assert.equal(failures.length, 0, `\n${failures.join('\n')}`);
});

test('CLI lockstep process test: main.ts stdout protocol, zero stderr, byte-identical 2-run determinism', () => {
  const sampleSteps = devSteps !== null ? devSteps : regimes[0].steps;
  const inputLines = [];
  for (const step of sampleSteps) {
    for (const c of step) {
      inputLines.push(
        `{"asset":${JSON.stringify(c.asset)},"t":${c.t},"open":"${c.o}","high":"${c.h}","low":"${c.l}","close":"${c.c}","volume":"0"}`,
      );
    }
  }
  const stdinPayload = `${inputLines.join('\n')}\n`;

  const run1 = spawnSync(process.execPath, [path.join(REPO_ROOT, 'main.ts')], {
    input: stdinPayload,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const run2 = spawnSync(process.execPath, [path.join(REPO_ROOT, 'main.ts')], {
    input: stdinPayload,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  assert.equal(run1.status, 0, `main.ts exited with ${run1.status}: ${run1.stderr}`);
  assert.equal(run1.stderr, '', `Expected empty stderr, got: ${run1.stderr}`);
  assert.equal(run1.stdout, run2.stdout, 'Two CLI runs must match byte for byte');

  const outLines = run1.stdout.trimEnd().split('\n');
  assert.equal(outLines.length, inputLines.length, 'Exactly 1 output line per input line');
  for (const line of outLines) {
    const parsed = JSON.parse(line);
    assert.ok(
      parsed.action === 'hold' ||
        ((parsed.action === 'buy' || parsed.action === 'sell') &&
          Number.isInteger(parsed.pct) &&
          parsed.pct >= 20 &&
          parsed.pct <= 100),
      `Invalid decision line: ${line}`,
    );
  }
});
