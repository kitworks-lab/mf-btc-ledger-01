import type { AssetFeatures, Candle, CrossAssetContext } from './types.ts';
const { STEP_MS } = require('./ledger.ts') as { STEP_MS: number };

interface AssetSeriesState {
  closes: number[];
  logCloses: number[];
  logRets: number[];
  /** Intrabar range (high - low) / close, information-only prices. */
  ranges: number[];
  /** Step index (t / STEP_MS) of every candle, to count missing candles. */
  stepNos: number[];
  /** Sign of (emaFast - emaSlow) per bar: +1 / -1. */
  crossSigns: number[];
  zHistory: number[];
  emaFastHist: number[];
  emaMedHist: number[];
  emaSlowHist: number[];
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  emaLong: number;
  ewmaVar: number;
  lastT: number;
  aboveMedStreak: number;
  latestFeatures: AssetFeatures | null;
}

const ALPHA_FAST = 2 / (4 + 1);
const ALPHA_MED = 2 / (12 + 1);
const ALPHA_SLOW = 2 / (28 + 1);
const ALPHA_LONG = 2 / (56 + 1);
const VOL_LAMBDA = 0.92;
const MIN_VOL = 0.0015;

function logRet(logCloses: readonly number[], lookback: number): number {
  const n = logCloses.length;
  if (n <= lookback) return n >= 2 ? logCloses[n - 1]! - logCloses[0]! : 0;
  return logCloses[n - 1]! - logCloses[n - 1 - lookback]!;
}

/** Kaufman efficiency ratio: |net move| / path length over `lookback` bars. */
function kaufmanER(logCloses: readonly number[], lookback: number): number {
  const n = logCloses.length;
  if (n <= 1) return 0;
  const k = Math.min(lookback, n - 1);
  const net = Math.abs(logCloses[n - 1]! - logCloses[n - 1 - k]!);
  let path = 0;
  for (let i = n - k; i < n; i += 1) {
    path += Math.abs(logCloses[i]! - logCloses[i - 1]!);
  }
  if (path <= 1e-12) return 0;
  return net / path;
}

/** Sample standard deviation of the last `lookback` log returns. */
function tailStdev(rets: readonly number[], lookback: number): number {
  const n = Math.min(lookback, rets.length);
  if (n < 2) return 0;
  let mean = 0;
  for (let i = rets.length - n; i < rets.length; i += 1) mean += rets[i]!;
  mean /= n;
  let v = 0;
  for (let i = rets.length - n; i < rets.length; i += 1) {
    const d = rets[i]! - mean;
    v += d * d;
  }
  return Math.sqrt(v / (n - 1));
}

/**
 * Least-squares fit of log price on bar index over the last `lookback` bars.
 * Returns the coefficient of determination (smoothness) and the slope t-stat.
 */
function regression(logCloses: readonly number[], lookback: number): { r2: number; tStat: number } {
  const n = Math.min(lookback, logCloses.length);
  if (n < 6) return { r2: 0, tStat: 0 };
  const off = logCloses.length - n;
  const xMean = (n - 1) / 2;
  let yMean = 0;
  for (let i = 0; i < n; i += 1) yMean += logCloses[off + i]!;
  yMean /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = i - xMean;
    const dy = logCloses[off + i]! - yMean;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx <= 0 || syy <= 1e-18) return { r2: 0, tStat: 0 };
  const slope = sxy / sxx;
  const r2 = (sxy * sxy) / (sxx * syy);
  const sse = Math.max(syy - slope * sxy, 1e-18);
  const se = Math.sqrt(sse / (n - 2) / sxx);
  return { r2, tStat: se > 0 ? slope / se : 0 };
}

function priorMax(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  if (n <= 1) return arr[0] ?? 0;
  const start = Math.max(0, n - 1 - lookback);
  let m = arr[start]!;
  for (let i = start + 1; i < n - 1; i += 1) {
    if (arr[i]! > m) m = arr[i]!;
  }
  return m;
}

function priorMin(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  if (n <= 1) return arr[0] ?? 0;
  const start = Math.max(0, n - 1 - lookback);
  let m = arr[start]!;
  for (let i = start + 1; i < n - 1; i += 1) {
    if (arr[i]! < m) m = arr[i]!;
  }
  return m;
}

function windowMax(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  if (n === 0) return 0;
  const start = Math.max(0, n - lookback);
  let m = arr[start]!;
  for (let i = start + 1; i < n; i += 1) {
    if (arr[i]! > m) m = arr[i]!;
  }
  return m;
}

function windowMin(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  if (n === 0) return 0;
  const start = Math.max(0, n - lookback);
  let m = arr[start]!;
  for (let i = start + 1; i < n; i += 1) {
    if (arr[i]! < m) m = arr[i]!;
  }
  return m;
}

/** Worst peak-to-trough decline of the close series over the last `lookback` bars. */
function windowMaxDrawdown(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  if (n === 0) return 0;
  let peak = arr[Math.max(0, n - lookback)]!;
  let worst = 0;
  for (let i = Math.max(0, n - lookback); i < n; i += 1) {
    const v = arr[i]!;
    if (v > peak) peak = v;
    const dd = (peak - v) / peak;
    if (dd > worst) worst = dd;
  }
  return worst;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) * 0.5;
}

/**
 * Streaming multi-horizon feature extractor (v3).
 *
 * Every feature is scale-invariant (log returns, ratios, t-statistics) so the
 * same thresholds hold for any asset price level or volatility regime:
 *   - realised volatility: fast EWMA and a 48-bar sample stdev (close to close);
 *   - trend: multi-EMA structure, horizon returns normalised by volatility
 *     (z = ret_n / (sigma * sqrt(n))), regression slope t-stat and R^2;
 *   - efficiency: Kaufman ER on 6 / 12 / 24 / 48-bar windows;
 *   - chop: EMA(4)/EMA(28) cross count over 48 bars and the asset's own
 *     worst 48-bar drawdown;
 *   - noise: wick-to-move ratio (intrabar range / close-to-close move), the
 *     share of the recent gain made by a single bar, and missing-candle count.
 */
class FeatureEngine {
  private readonly series: Map<string, AssetSeriesState>;

  constructor() {
    this.series = new Map();
  }

  update(candle: Candle): AssetFeatures {
    const close = Number(candle.close);
    const open = Number(candle.open);
    const high = Number(candle.high);
    const low = Number(candle.low);
    const logClose = Math.log(close);
    const range = close > 0 && high >= low ? (high - low) / close : 0;
    const stepNo = Math.round(candle.t / STEP_MS);

    let st = this.series.get(candle.asset);
    let recentGap = false;

    if (st === undefined) {
      st = {
        closes: [close],
        logCloses: [logClose],
        logRets: [],
        ranges: [range],
        stepNos: [stepNo],
        crossSigns: [0],
        zHistory: [0],
        emaFastHist: [close],
        emaMedHist: [close],
        emaSlowHist: [close],
        emaFast: close,
        emaMed: close,
        emaSlow: close,
        emaLong: close,
        ewmaVar: 0.0035 * 0.0035,
        lastT: candle.t,
        aboveMedStreak: 0,
        latestFeatures: null,
      };
      this.series.set(candle.asset, st);
    } else {
      recentGap = candle.t - st.lastT > STEP_MS;
      const prevLog = st.logCloses[st.logCloses.length - 1]!;
      const r1 = logClose - prevLog;
      st.closes.push(close);
      st.logCloses.push(logClose);
      st.logRets.push(r1);
      st.ranges.push(range);
      st.stepNos.push(stepNo);
      st.lastT = candle.t;

      st.emaFast = ALPHA_FAST * close + (1 - ALPHA_FAST) * st.emaFast;
      st.emaMed = ALPHA_MED * close + (1 - ALPHA_MED) * st.emaMed;
      st.emaSlow = ALPHA_SLOW * close + (1 - ALPHA_SLOW) * st.emaSlow;
      st.emaLong = ALPHA_LONG * close + (1 - ALPHA_LONG) * st.emaLong;
      st.emaFastHist.push(st.emaFast);
      st.emaMedHist.push(st.emaMed);
      st.emaSlowHist.push(st.emaSlow);
      st.crossSigns.push(st.emaFast >= st.emaSlow ? 1 : -1);

      const sq = r1 * r1;
      if (st.logRets.length <= 8) {
        let sumSq = 0;
        for (const r of st.logRets) sumSq += r * r;
        st.ewmaVar = Math.max(MIN_VOL * MIN_VOL, sumSq / st.logRets.length);
      } else {
        st.ewmaVar = VOL_LAMBDA * st.ewmaVar + (1 - VOL_LAMBDA) * sq;
      }
    }
    st.aboveMedStreak = close > st.emaMed ? st.aboveMedStreak + 1 : 0;

    const n = st.closes.length;
    const ret1 = logRet(st.logCloses, 1);
    const ret2 = logRet(st.logCloses, 2);
    const ret3 = logRet(st.logCloses, 3);
    const ret4 = logRet(st.logCloses, 4);
    const ret6 = logRet(st.logCloses, 6);
    const ret8 = logRet(st.logCloses, 8);
    const ret12 = logRet(st.logCloses, 12);
    const ret16 = logRet(st.logCloses, 16);
    const ret24 = logRet(st.logCloses, 24);
    const ret48 = logRet(st.logCloses, 48);
    const ret96 = logRet(st.logCloses, 96);

    const er6 = kaufmanER(st.logCloses, 6);
    const er12 = kaufmanER(st.logCloses, 12);
    const er24 = kaufmanER(st.logCloses, 24);
    const er48 = kaufmanER(st.logCloses, 48);
    const er96 = kaufmanER(st.logCloses, 96);

    const vol15m = Math.max(MIN_VOL, Math.sqrt(st.ewmaVar));
    const volLong = st.logRets.length >= 12 ? Math.max(MIN_VOL, tailStdev(st.logRets, 48)) : vol15m;
    const volRef = Math.max(vol15m, volLong);

    let shortSq = 0;
    const shortN = Math.min(8, st.logRets.length);
    for (let i = st.logRets.length - shortN; i < st.logRets.length; i += 1) {
      const r = st.logRets[i]!;
      shortSq += r * r;
    }
    const volShort = shortN > 0 ? Math.max(MIN_VOL, Math.sqrt(shortSq / shortN)) : vol15m;

    // 20-bar z-score in log-price space
    const zWin = Math.min(20, n);
    let meanLog = 0;
    for (let i = n - zWin; i < n; i += 1) meanLog += st.logCloses[i]!;
    meanLog /= zWin;
    let varLog = 0;
    for (let i = n - zWin; i < n; i += 1) {
      const d = st.logCloses[i]! - meanLog;
      varLog += d * d;
    }
    const stdLog = Math.sqrt(varLog / zWin);
    const zScore20 = stdLog > 1e-9 ? (logClose - meanLog) / stdLog : 0;
    if (st.zHistory.length < n) {
      st.zHistory.push(zScore20);
    } else {
      st.zHistory[n - 1] = zScore20;
    }
    const minZScore12 = windowMin(st.zHistory, 12);

    const priorHigh16 = priorMax(st.closes, 16);
    const priorHigh24 = priorMax(st.closes, 24);
    const priorLow12 = priorMin(st.closes, 12);
    const priorLow24 = priorMin(st.closes, 24);

    const max24 = windowMax(st.closes, 24);
    const min12 = windowMin(st.closes, 12);
    const drawdownFromHigh24 = max24 > 0 ? (max24 - close) / max24 : 0;
    const reboundFromLow12 = min12 > 0 ? (close - min12) / min12 : 0;
    const maxDD48 = windowMaxDrawdown(st.closes, 48);
    // Washout geometry: depth of the 48-bar high -> 24-bar low drop and how
    // much of it has been recovered since.
    const high48 = windowMax(st.closes, 48);
    const low24 = windowMin(st.closes, 24);
    const washoutDepth = high48 > 0 ? Math.max(0, (high48 - low24) / high48) : 0;
    const washoutRecovery = high48 > low24 ? (close - low24) / (high48 - low24) : 0;

    // Fraction of last 12 bars with positive close-to-close return
    const upWin = Math.min(12, st.logRets.length);
    let upCount = 0;
    for (let i = st.logRets.length - upWin; i < st.logRets.length; i += 1) {
      if (st.logRets[i]! > 0) upCount += 1;
    }
    const upBarRatio12 = upWin > 0 ? upCount / upWin : 0;

    // Chop: how often the fast/slow EMA pair crossed over the last 48 bars.
    let flips48 = 0;
    for (let i = Math.max(2, n - 48); i < n; i += 1) {
      if (st.crossSigns[i]! !== 0 && st.crossSigns[i - 1]! !== 0 && st.crossSigns[i]! !== st.crossSigns[i - 1]!) {
        flips48 += 1;
      }
    }

    // Noise: intrabar range relative to close-to-close movement over 24 bars.
    let rangeSum = 0;
    let moveSum = 0;
    const wWin = Math.min(24, st.logRets.length);
    for (let i = 0; i < wWin; i += 1) {
      rangeSum += st.ranges[n - 1 - i]!;
      moveSum += Math.abs(st.logRets[st.logRets.length - 1 - i]!);
    }
    const avgRange24 = wWin > 0 ? rangeSum / wWin : range;
    const wickRatio24 = moveSum > 1e-12 ? rangeSum / moveSum : 0;

    // Spike share: the largest single up-bar's share of the last 8 bars' gain.
    let maxUp8 = 0;
    for (let i = Math.max(0, st.logRets.length - 8); i < st.logRets.length; i += 1) {
      if (st.logRets[i]! > maxUp8) maxUp8 = st.logRets[i]!;
    }
    // Only a bar that is itself a > 2-sigma outlier counts as a spike.
    const spikeShare8 = maxUp8 > 2 * volRef ? (ret8 > 1e-9 ? maxUp8 / ret8 : 1) : 0;

    // Missing candles over the last 48 steps of wall-clock time.
    let gaps48 = 0;
    for (let i = Math.max(1, n - 48); i < n; i += 1) {
      const d = st.stepNos[i]! - st.stepNos[i - 1]!;
      if (d > 1) gaps48 += d - 1;
    }

    const reg32 = regression(st.logCloses, 32);

    const emaFastSlope =
      n >= 3 ? (st.emaFast - st.emaFastHist[n - 3]!) / st.emaFastHist[n - 3]! : 0;
    const emaMedSlope =
      n >= 5 ? (st.emaMed - st.emaMedHist[n - 5]!) / st.emaMedHist[n - 5]! : 0;
    const emaSlowSlope =
      n >= 7 ? (st.emaSlow - st.emaSlowHist[n - 7]!) / st.emaSlowHist[n - 7]! : 0;

    // Volatility-normalised horizon returns (Sharpe-like t-stats).
    const zOf = (ret: number, h: number): number => ret / (volRef * Math.sqrt(Math.min(h, Math.max(1, n - 1))));
    const z8 = zOf(ret8, 8);
    const z12 = zOf(ret12, 12);
    const z16 = zOf(ret16, 16);
    const z24 = zOf(ret24, 24);
    const z48 = zOf(ret48, 48);
    const z96 = zOf(ret96, 96);

    const effWeight = 0.45 + 0.55 * Math.max(er12, er24);
    const emaAlignBonus =
      st.emaFast > st.emaMed && st.emaMed > st.emaSlow
        ? 0.35
        : st.emaFast < st.emaMed && st.emaMed < st.emaSlow
          ? -0.35
          : 0;
    const trendScore = (0.40 * z8 + 0.35 * z16 + 0.25 * z24) * effWeight + emaAlignBonus;

    // Risk-adjusted leader quality: (trend / vol) * efficiency * smoothness.
    const erBlend = (er12 + er24 + (n > 30 ? er48 : er24)) / 3;
    const zBlend = 0.30 * z12 + 0.40 * z24 + 0.30 * (n > 30 ? z48 : z24);
    const quality = zBlend * (0.35 + 0.65 * erBlend) * (0.5 + 0.5 * reg32.r2);

    const feat: AssetFeatures = {
      asset: candle.asset,
      bars: n,
      lastT: candle.t,
      price: close,
      open,
      ret1,
      ret2,
      ret3,
      ret4,
      ret6,
      ret8,
      ret12,
      ret16,
      ret24,
      ret48,
      ret96,
      emaFast: st.emaFast,
      emaMed: st.emaMed,
      emaSlow: st.emaSlow,
      emaLong: st.emaLong,
      emaFastSlope,
      emaMedSlope,
      emaSlowSlope,
      er6,
      er12,
      er24,
      er48,
      er96,
      vol15m,
      volShort,
      volLong,
      z12,
      z24,
      z48,
      z96,
      zScore20,
      minZScore12,
      priorHigh16,
      priorHigh24,
      priorLow12,
      priorLow24,
      drawdownFromHigh24,
      reboundFromLow12,
      maxDD48,
      washoutDepth,
      washoutRecovery,
      low24,
      upBarRatio12,
      flips48,
      wickRatio24,
      avgRange24,
      spikeShare8,
      aboveMedStreak: st.aboveMedStreak,
      gaps48,
      r2_32: reg32.r2,
      tStat32: reg32.tStat,
      recentGap,
      trendScore,
      quality,
    };
    st.latestFeatures = feat;
    return feat;
  }

  crossAssetContext(asset: string, minWarmupBars: number): CrossAssetContext {
    const active: AssetFeatures[] = [];
    for (const st of this.series.values()) {
      if (st.latestFeatures !== null && st.latestFeatures.bars >= minWarmupBars) {
        active.push(st.latestFeatures);
      }
    }

    if (active.length === 0) {
      return {
        activeCount: 0,
        bullishCount: 0,
        breadth: 0,
        medianRet12: 0,
        medianRet24: 0,
        medianRet48: 0,
        bestTrendScore: 0,
        bestQuality: 0,
        rank: 0,
        qualityRank: 0,
        lowestVolAsset: asset,
      };
    }

    let bullishCount = 0;
    const ret12s: number[] = [];
    const ret24s: number[] = [];
    const ret48s: number[] = [];
    let lowestVolAsset: string | null = null;
    let lowestVol = Number.POSITIVE_INFINITY;

    for (const f of active) {
      ret12s.push(f.ret12);
      ret24s.push(f.ret24);
      ret48s.push(f.ret48);
      if (f.emaFast > f.emaMed && f.ret12 > 0.005 && Math.max(f.er12, f.er24) >= 0.28) {
        bullishCount += 1;
      }
      // Prefer unbroken low-vol asset for defensive compliance selection.
      const effectiveVol = f.vol15m * (f.recentGap ? 1.5 : 1.0) * (f.gaps48 > 0 ? 1.25 : 1.0);
      if (effectiveVol < lowestVol || (effectiveVol === lowestVol && (lowestVolAsset === null || f.asset < lowestVolAsset))) {
        lowestVol = effectiveVol;
        lowestVolAsset = f.asset;
      }
    }

    const byName = (a: AssetFeatures, b: AssetFeatures): number => (a.asset < b.asset ? -1 : a.asset > b.asset ? 1 : 0);
    const sortedByTrend = [...active].sort((a, b) => (b.trendScore !== a.trendScore ? b.trendScore - a.trendScore : byName(a, b)));
    const sortedByQuality = [...active].sort((a, b) => (b.quality !== a.quality ? b.quality - a.quality : byName(a, b)));

    let rank = sortedByTrend.findIndex((f) => f.asset === asset);
    if (rank < 0) rank = sortedByTrend.length;
    let qualityRank = sortedByQuality.findIndex((f) => f.asset === asset);
    if (qualityRank < 0) qualityRank = sortedByQuality.length;

    return {
      activeCount: active.length,
      bullishCount,
      breadth: bullishCount / active.length,
      medianRet12: median(ret12s),
      medianRet24: median(ret24s),
      medianRet48: median(ret48s),
      bestTrendScore: sortedByTrend[0]!.trendScore,
      bestQuality: sortedByQuality[0]!.quality,
      rank,
      qualityRank,
      lowestVolAsset,
    };
  }
}

module.exports = { FeatureEngine };
