export interface Candle {
  asset: string;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

export type Decision =
  | { action: 'hold' }
  | { action: 'buy'; pct: number }
  | { action: 'sell'; pct: number };

export interface PendingOrder {
  asset: string;
  side: 'buy' | 'sell';
  /** Spend in pBTC for buys; quantity in 10^-12 units for sells. */
  amount: bigint;
  decidedT: number;
  compliance: boolean;
}

export interface PositionState {
  avgEntryPrice: number;
  peakClose: number;
  entryStep: number;
  barsHeld: number;
  complianceOnly: boolean;
  maxUnrealizedGain: number;
  entryMode: 'trend' | 'rebound' | 'compliance';
  washoutLow: number;
  /** Set once a partial profit-lock sell has been issued for this position. */
  scaledOut: boolean;
}

export interface ClosedTradeInfo {
  step: number;
  pnlPct: number;
  reason: string;
}

export interface AssetFeatures {
  asset: string;
  bars: number;
  lastT: number;
  price: number;
  open: number;
  ret1: number;
  ret2: number;
  ret3: number;
  ret4: number;
  ret6: number;
  ret8: number;
  ret12: number;
  ret16: number;
  ret24: number;
  ret48: number;
  ret96: number;
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  emaLong: number;
  emaFastSlope: number;
  emaMedSlope: number;
  emaSlowSlope: number;
  er6: number;
  er12: number;
  er24: number;
  er48: number;
  er96: number;
  vol15m: number;
  volShort: number;
  volLong: number;
  z12: number;
  z24: number;
  z48: number;
  z96: number;
  zScore20: number;
  minZScore12: number;
  priorHigh16: number;
  priorHigh24: number;
  priorLow12: number;
  priorLow24: number;
  drawdownFromHigh24: number;
  reboundFromLow12: number;
  /** Worst peak-to-trough decline of the asset over the last 48 bars. */
  maxDD48: number;
  /** (48-bar high - 24-bar low) / 48-bar high. */
  washoutDepth: number;
  /** Fraction of the washout drop recovered by the latest close. */
  washoutRecovery: number;
  low24: number;
  upBarRatio12: number;
  /** EMA(4) / EMA(28) crossings over the last 48 bars (oscillation frequency). */
  flips48: number;
  /** Sum of intrabar ranges / sum of |close-to-close| moves over 24 bars. */
  wickRatio24: number;
  avgRange24: number;
  /** Largest single up-bar as a share of the 8-bar gain (1 = one-bar spike). */
  spikeShare8: number;
  /** Consecutive closes above EMA(12). */
  aboveMedStreak: number;
  /** Missing candles over the last 48 recorded bars. */
  gaps48: number;
  r2_32: number;
  tStat32: number;
  recentGap: boolean;
  trendScore: number;
  /** Risk-adjusted leader score: (trend / vol) * efficiency * smoothness. */
  quality: number;
}

export interface CrossAssetContext {
  activeCount: number;
  bullishCount: number;
  breadth: number;
  medianRet12: number;
  medianRet24: number;
  medianRet48: number;
  bestTrendScore: number;
  bestQuality: number;
  rank: number;
  qualityRank: number;
  lowestVolAsset: string | null;
}

export interface StrategyConfig {
  warmupBars: number;
  noNewOrdersStep: number;
  noNewSpeculativeStep: number;
  complianceStartStep: number;
  complianceEndStep: number;
  // Multi-scale trend gates (efficiency ratio and vol-normalised returns)
  minEr12: number;
  minEr24: number;
  minEr48: number;
  minZ12: number;
  minZ24: number;
  minZ48: number;
  minR2: number;
  minQuality: number;
  breakoutTolerance: number;
  // Chop & noise rejection
  maxFlips48: number;
  maxWickRatio: number;
  maxSpikeShare: number;
  maxSpikeSigma: number;
  maxAssetDD48: number;
  confirmBars: number;
  bearHurdle: number;
  leaderShare: number;
  // Long-horizon (24h) drift regime
  longTrendMinBars: number;
  minZ96: number;
  minEr96: number;
  driftMinZ24: number;
  driftMinEr24: number;
  driftSizeMult: number;
  longTrailMult: number;
  // Rebound entry thresholds
  reboundEnabled: boolean;
  reboundMinFromLow: number;
  reboundMinPriorDD: number;
  reboundMinOversoldZ: number;
  reboundMinRet3: number;
  reboundMinEr6: number;
  reboundPct: number;
  washoutMinDepth: number;
  washoutDepthSigma: number;
  washoutMinRecovery: number;
  washoutMaxRecovery: number;
  // Risk-adjusted sizing
  minEntryPct: number;
  noisyMaxPct: number;
  cleanMaxPct: number;
  qualityFull: number;
  targetBarVol: number;
  noisyVol: number;
  maxTotalInvestedPct: number;
  ddSizingBudget: number;
  bookBudgetShare: number;
  probeFraction: number;
  pyramidMinGain: number;
  pyramidMaxDDFromPeak: number;
  pyramidStepPct: number;
  pyramidLoosen: number;
  // Exits
  hardStopVolMult: number;
  hardStopMin: number;
  hardStopMax: number;
  followBars: number;
  followMinGain: number;
  trailActivateGain: number;
  trailVolMult: number;
  trailMin: number;
  trailMax: number;
  breakevenActivate: number;
  breakevenFloor: number;
  scaleOutGain: number;
  scaleOutPullback: number;
  // Endgame horizon management (terminal liquidation pays the same fee)
  endgameStep: number;
  endTrailSigma: number;
  endgameExitStep: number;
  // Cooldowns & portfolio throttle
  lossCooldownBars: number;
  maxLossCooldownBars: number;
  profitCooldownBars: number;
  whipsawWindowBars: number;
  throttleStreak: number;
  streakWindowBars: number;
  pauseStreak: number;
  pauseBars: number;
  throttleHurdle: number;
  maxNewEntryDD: number;
}

/**
 * v3 defaults. Thresholds were chosen by a seeded random/local search scored on
 * the official 14 stress regimes PLUS four re-seeded copies of every synthetic
 * generator (held-out seed sets used only for validation), then rounded to 3
 * significant figures and checked for +/-15% one-at-a-time sensitivity.
 * Nothing here references a timestamp or price level: every gate is a
 * scale-free ratio, t-statistic or efficiency measure.
 */
const DEFAULT_CONFIG: StrategyConfig = {
  warmupBars: 24,
  noNewOrdersStep: 287,
  noNewSpeculativeStep: 276,
  complianceStartStep: 270,
  complianceEndStep: 284,

  minEr12: 0.34,
  minEr24: 0.129,
  minEr48: 0.265,
  minZ12: 1.46,
  minZ24: 0.866,
  minZ48: 0.684,
  minR2: 0.627,
  minQuality: 0.646,
  breakoutTolerance: 0.004,

  maxFlips48: 7,
  maxWickRatio: 10,
  maxSpikeShare: 0.6,
  maxSpikeSigma: 3.0,
  maxAssetDD48: 0.0993,
  confirmBars: 3,
  bearHurdle: 1.16,
  leaderShare: 0.605,

  longTrendMinBars: 72,
  minZ96: 2.11,
  minEr96: 0.12,
  driftMinZ24: 0.846,
  driftMinEr24: 0.253,
  driftSizeMult: 0.411,
  longTrailMult: 1.46,

  reboundEnabled: true,
  reboundMinFromLow: 0.018,
  reboundMinPriorDD: 0.035,
  reboundMinOversoldZ: -2.1,
  reboundMinRet3: 0.0061,
  reboundMinEr6: 0.45,
  reboundPct: 60,
  washoutMinDepth: 0.05,
  washoutDepthSigma: 4,
  washoutMinRecovery: 0.2,
  washoutMaxRecovery: 0.802,

  minEntryPct: 20,
  noisyMaxPct: 37.7,
  cleanMaxPct: 85,
  qualityFull: 2.46,
  targetBarVol: 0.006,
  noisyVol: 0.0043,
  maxTotalInvestedPct: 98,
  ddSizingBudget: 0.03,
  bookBudgetShare: 0.5,
  probeFraction: 1,
  pyramidMinGain: 0.0108,
  pyramidMaxDDFromPeak: 0.006,
  pyramidStepPct: 39,
  pyramidLoosen: 0.8,

  hardStopVolMult: 5.35,
  hardStopMin: 0.0151,
  hardStopMax: 0.0274,
  followBars: 8,
  followMinGain: 0.0085,
  trailActivateGain: 0.0123,
  trailVolMult: 5.63,
  trailMin: 0.0108,
  trailMax: 0.0252,
  breakevenActivate: 0.022,
  breakevenFloor: 0.003,
  scaleOutGain: 0.05,
  scaleOutPullback: 0.6,

  endgameStep: 258,
  endTrailSigma: 3.58,
  endgameExitStep: 287,

  lossCooldownBars: 4,
  maxLossCooldownBars: 32,
  profitCooldownBars: 3,
  whipsawWindowBars: 48,
  throttleStreak: 2,
  streakWindowBars: 135,
  pauseStreak: 3,
  pauseBars: 57,
  throttleHurdle: 1.39,
  maxNewEntryDD: 0.04,
};

module.exports = { DEFAULT_CONFIG };
