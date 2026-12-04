import type {
  AssetFeatures,
  Candle,
  CrossAssetContext,
  Decision,
  PositionState,
  StrategyConfig,
} from './types.ts';

const { FeatureEngine } = require('./features.ts') as {
  FeatureEngine: new () => {
    update(candle: Candle): AssetFeatures;
    crossAssetContext(asset: string, minWarmupBars: number): CrossAssetContext;
  };
};
const { MAX_TRADE_PCT, MIN_TRADE_PCT, ShadowLedger } = require('./ledger.ts') as {
  MAX_TRADE_PCT: number;
  MIN_TRADE_PCT: number;
  ShadowLedger: new () => {
    btc: bigint;
    trades: number;
    positions: Map<string, PositionState>;
    onCandle(candle: Candle): number;
    currentDrawdown(): number;
    worstDrawdown(): number;
    assetQty(asset: string): bigint;
    assetWeightPct(asset: string): number;
    totalInvestedPct(): number;
    hasAnyPendingBuy(): boolean;
    hasPendingOrderFor(asset: string): boolean;
    maxSafeBuyPct(closePrice: bigint): number;
    canSell(asset: string, pct: number, closePrice: bigint): boolean;
    recordBuy(
      asset: string,
      pct: number,
      decidedT: number,
      meta: { compliance: boolean; mode: 'trend' | 'rebound' | 'compliance'; washoutLow: number },
    ): void;
    recordSell(asset: string, pct: number, closePrice: bigint, decidedT: number, reason: string): void;
    lastClosed(asset: string): { step: number; pnlPct: number; reason: string } | null;
    recentLossCount(asset: string, currentStep: number, windowBars: number): number;
    portfolioLossStreak(currentStep: number, windowBars: number): number;
    lastPortfolioLossStep(): number;
  };
};
const { DEFAULT_CONFIG } = require('./types.ts') as { DEFAULT_CONFIG: StrategyConfig };

const HOLD: Decision = { action: 'hold' };

function clamp(x: number, lo: number, hi: number): number {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

/** Entry hurdle context shared by the trend and rebound gates. */
interface Hurdle {
  /** Multiplier (>= 1) applied to every trend threshold. */
  mult: number;
  /** Portfolio loss streak at decision time. */
  streak: number;
  /** Live drawdown of the shadow equity curve. */
  curDD: number;
}

/**
 * v3 multi-regime, drawdown-budgeted BTC-numeraire strategy.
 * Optimises Final BTC * (1 - Worst Drawdown) by:
 *   1. Staying in BTC (score 1.0, zero drawdown) through chop, alt-bleed bears,
 *      fakeout wicks and isolated spikes: every entry must clear multi-scale
 *      efficiency, oscillation-frequency, wick-noise and spike filters plus a
 *      multi-bar confirmation.
 *   2. Sizing by risk-adjusted leader quality ((trend / vol) * efficiency *
 *      smoothness) and inverse volatility: noisy assets 20-35%, clean leaders
 *      up to 85% while drawdown headroom is ample.
 *   3. Asymmetric exits: tight initial stop and weak-follow-through exit,
 *      generous vol-scaled trailing stop once a trend proves itself.
 *   4. Whipsaw protection: escalating per-asset cooldowns and a portfolio
 *      loss-streak throttle that shrinks size to 20% and then pauses entries.
 *   5. Guaranteeing trades >= 1 via a minimal late-window round trip.
 */
class Strategy {
  readonly config: StrategyConfig;
  readonly ledger: InstanceType<typeof ShadowLedger>;
  readonly features: InstanceType<typeof FeatureEngine>;

  constructor(config: Partial<StrategyConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.ledger = new ShadowLedger();
    this.features = new FeatureEngine();
  }

  onCandle(candle: Candle): Decision {
    const stepIdx = this.ledger.onCandle(candle);
    const feat = this.features.update(candle);
    const ctx = this.features.crossAssetContext(candle.asset, this.config.warmupBars);

    // Never emit an order on the final step (prevents after_end rejection).
    if (stepIdx >= this.config.noNewOrdersStep) {
      return HOLD;
    }

    // Do not stack multiple orders on the same asset within one step.
    if (this.ledger.hasPendingOrderFor(candle.asset)) {
      return HOLD;
    }

    const qty = this.ledger.assetQty(candle.asset);
    const pos = this.ledger.positions.get(candle.asset);

    if (qty > 0n && pos !== undefined) {
      return this.managePosition(candle, stepIdx, feat, ctx, pos);
    }

    return this.evaluateEntry(candle, stepIdx, feat, ctx);
  }

  // ---------------------------------------------------------------------------
  // Position management: asymmetric exits
  // ---------------------------------------------------------------------------

  private managePosition(
    candle: Candle,
    stepIdx: number,
    feat: AssetFeatures,
    ctx: CrossAssetContext,
    pos: PositionState,
  ): Decision {
    const c = this.config;
    // Immediately unwind a compliance-only trade once it has held for 1 bar.
    if (pos.complianceOnly && pos.barsHeld >= 1) {
      return this.submitSell(candle, 100, 'compliance_exit');
    }

    const entryP = pos.avgEntryPrice;
    const curP = feat.price;
    const unrealized = curP / entryP - 1;
    const peakGain = pos.peakClose / entryP - 1;
    const ddFromPeak = pos.peakClose > 0 ? 1 - curP / pos.peakClose : 0;
    const sigma = Math.max(feat.vol15m, feat.volLong, 0.0020);

    // 1. Volatility-scaled initial stop-loss (caps the per-trade hit to D).
    const hardStop = clamp(c.hardStopVolMult * sigma, c.hardStopMin, c.hardStopMax);
    if (unrealized <= -hardStop) {
      return this.submitSell(candle, 100, 'hard_stop');
    }

    // Rebound trades also protect the recent washout low tightly.
    if (pos.entryMode === 'rebound' && curP < pos.washoutLow * 0.996) {
      return this.submitSell(candle, 100, 'rebound_low_stop');
    }

    // 1b. Endgame horizon management. The terminal liquidation charges the
    //     same 0.3% fee as a voluntary sell, so exiting early near the end of
    //     the window costs no extra fee: it only trades the little remaining
    //     drift for protection of D. Exit outright from `endgameExitStep`,
    //     and before that ride a tight sigma-scaled trail from `endgameStep`.
    if (stepIdx >= c.endgameExitStep) {
      return this.submitSell(candle, 100, 'endgame_exit');
    }
    if (stepIdx >= c.endgameStep && ddFromPeak >= c.endTrailSigma * sigma && pos.barsHeld >= 1) {
      return this.submitSell(candle, 100, 'endgame_trail');
    }

    // 2. Weak follow-through: a genuine breakout pays quickly; one that has
    //    not printed a meaningful gain within `followBars` and is now under
    //    water is cut at half the hard-stop distance.
    if (
      pos.barsHeld >= c.followBars &&
      pos.maxUnrealizedGain < c.followMinGain + 0.5 * sigma &&
      unrealized < -0.5 * hardStop
    ) {
      return this.submitSell(candle, 100, 'weak_follow_through');
    }

    // 3. Trailing profit-lock and breakeven ratchet (bank profits into BTC).
    if (peakGain >= c.trailActivateGain) {
      let trailDist = clamp(c.trailVolMult * sigma, c.trailMin, c.trailMax);
      if (peakGain >= 0.045) {
        trailDist *= 0.85;
      }
      if (feat.emaFast < feat.emaMed && feat.ret4 < 0) {
        trailDist *= 0.72;
      }
      // Ride genuine multi-hour trends: give the trail more room while the
      // 24h (96-bar) trend is still statistically intact.
      if (this.isLongTrend(feat)) {
        trailDist *= c.longTrailMult;
      }
      if (ddFromPeak >= trailDist) {
        return this.submitSell(candle, 100, 'trailing_stop');
      }
      // Partial profit-lock: after a large open gain, bank half on the first
      // meaningful pullback so only the remainder rides the full trail. This
      // halves the giveback that feeds D while keeping trend exposure.
      if (
        !pos.scaledOut &&
        peakGain >= c.scaleOutGain &&
        ddFromPeak >= c.scaleOutPullback * trailDist
      ) {
        const half = Math.floor(this.ledger.assetWeightPct(candle.asset) / 2);
        if (half >= MIN_TRADE_PCT) {
          pos.scaledOut = true;
          return this.submitSell(candle, half, 'scale_out');
        }
      }
      if (peakGain >= c.breakevenActivate && unrealized <= c.breakevenFloor) {
        return this.submitSell(candle, 100, 'breakeven_stop');
      }
    }

    // 4. Failed breakout / stalled entry time-stop.
    if (
      pos.barsHeld >= 6 &&
      unrealized < -0.004 &&
      feat.emaFast < feat.emaMed &&
      feat.ret6 < -0.004
    ) {
      return this.submitSell(candle, 100, 'failed_breakout');
    }

    // 5. Structural trend breakdown exit (avoid premature exit on 1-bar noise).
    if (
      pos.barsHeld >= 3 &&
      !(this.isLongTrend(feat) && unrealized > 0 && ddFromPeak < 0.02) &&
      feat.emaFast < feat.emaSlow &&
      feat.ret8 < -0.006 &&
      feat.ret12 < 0 &&
      (ddFromPeak >= 0.012 || unrealized < 0)
    ) {
      return this.submitSell(candle, 100, 'trend_breakdown');
    }

    // 6. Selective pyramiding into a smooth, proven winner when underweight.
    if (
      stepIdx < c.noNewSpeculativeStep &&
      pos.entryMode !== 'compliance' &&
      pos.barsHeld >= 4 &&
      unrealized >= c.pyramidMinGain &&
      ddFromPeak <= c.pyramidMaxDDFromPeak &&
      this.ledger.portfolioLossStreak(stepIdx, c.streakWindowBars) < c.throttleStreak &&
      this.passesNoiseFilters(feat) &&
      feat.maxDD48 <= c.maxAssetDD48 &&
      this.isTrendIntact(feat, ctx)
    ) {
      // Target weight already includes the drawdown-budget cap.
      const cap = this.targetWeight(feat, ctx, this.ledger.currentDrawdown());
      const curWeight = this.ledger.assetWeightPct(candle.asset);
      const roomAsset = Math.floor(cap - curWeight);
      const roomTotal = Math.floor(c.maxTotalInvestedPct - this.ledger.totalInvestedPct());
      const addPct = Math.min(roomAsset, roomTotal, c.pyramidStepPct);
      if (addPct >= MIN_TRADE_PCT) {
        return this.submitBuy(candle, addPct, {
          compliance: false,
          mode: 'trend',
          washoutLow: feat.priorLow12,
        });
      }
    }

    return HOLD;
  }

  // ---------------------------------------------------------------------------
  // Entries
  // ---------------------------------------------------------------------------

  private evaluateEntry(
    candle: Candle,
    stepIdx: number,
    feat: AssetFeatures,
    ctx: CrossAssetContext,
  ): Decision {
    const c = this.config;
    // Late-window compliance safeguard: guarantee trades >= 1 even in a 72h bear/flat market.
    if (
      this.ledger.trades === 0 &&
      !this.ledger.hasAnyPendingBuy() &&
      this.ledger.totalInvestedPct() < 1 &&
      stepIdx >= c.complianceStartStep &&
      stepIdx <= c.complianceEndStep
    ) {
      const isPreferred =
        ctx.lowestVolAsset === null ||
        ctx.lowestVolAsset === candle.asset ||
        stepIdx >= c.complianceStartStep + 6;
      if (isPreferred) {
        return this.submitBuy(candle, MIN_TRADE_PCT, {
          compliance: true,
          mode: 'compliance',
          washoutLow: feat.price,
        });
      }
    }

    if (feat.bars < c.warmupBars) return HOLD;
    if (stepIdx >= c.noNewSpeculativeStep) return HOLD;

    // Escalating per-asset cooldown after an exit (doubles per recent loss).
    const recentLosses = this.ledger.recentLossCount(candle.asset, stepIdx, c.whipsawWindowBars);
    const lastClosed = this.ledger.lastClosed(candle.asset);
    if (lastClosed !== null) {
      const elapsed = stepIdx - lastClosed.step;
      const isLoss = lastClosed.pnlPct < -0.002;
      const required = isLoss
        ? Math.min(c.maxLossCooldownBars, c.lossCooldownBars * 2 ** Math.max(0, recentLosses - 1))
        : c.profitCooldownBars;
      if (elapsed < required) return HOLD;
    }

    // Portfolio-wide consecutive-loss throttle: pause entries after a run of stop-outs.
    const streak = this.ledger.portfolioLossStreak(stepIdx, c.streakWindowBars);
    if (streak >= c.pauseStreak) {
      const sinceLoss = stepIdx - this.ledger.lastPortfolioLossStep();
      if (sinceLoss < c.pauseBars) return HOLD;
    }

    if (!this.passesNoiseFilters(feat)) return HOLD;
    const deepAssetDrop = feat.maxDD48 > c.maxAssetDD48;

    const curDD = this.ledger.currentDrawdown();
    let mult = 1;
    if (streak >= c.throttleStreak) mult *= c.throttleHurdle;
    if (recentLosses >= 1) mult *= 1.15;
    if (curDD >= c.maxNewEntryDD) mult *= 1.35;
    const hurdle: Hurdle = { mult, streak, curDD };

    // Regime A: structural, multi-scale confirmed trend.
    if (!deepAssetDrop && this.isTrendQualified(feat, ctx, hurdle)) {
      const pct = this.computeTrendSize(feat, ctx, hurdle);
      if (pct >= MIN_TRADE_PCT) {
        return this.submitBuy(candle, pct, {
          compliance: false,
          mode: 'trend',
          washoutLow: feat.priorLow12,
        });
      }
      return HOLD;
    }

    // Regime A2: slow, persistent 24h drift (probe size, pyramids if it pays).
    if (!deepAssetDrop && this.isDriftQualified(feat, ctx, hurdle)) {
      const pct = Math.min(
        this.computeTrendSize(feat, ctx, hurdle),
        Math.max(MIN_TRADE_PCT, Math.round(this.targetWeight(feat, ctx, curDD) * c.driftSizeMult)),
      );
      if (pct >= MIN_TRADE_PCT) {
        return this.submitBuy(candle, pct, {
          compliance: false,
          mode: 'trend',
          washoutLow: feat.priorLow12,
        });
      }
      return HOLD;
    }

    // Regime B: confirmed post-washout V-reversal.
    if (c.reboundEnabled && this.isReboundQualified(feat, recentLosses, hurdle)) {
      const pct = this.computeReboundSize(feat, hurdle);
      if (pct >= MIN_TRADE_PCT) {
        return this.submitBuy(candle, pct, {
          compliance: false,
          mode: 'rebound',
          washoutLow: feat.priorLow12,
        });
      }
    }

    return HOLD;
  }

  /** Spike, wick-noise, chop-frequency and data-gap rejection. */
  private passesNoiseFilters(feat: AssetFeatures): boolean {
    const c = this.config;
    const sigma = Math.max(feat.vol15m, feat.volLong);
    // Isolated vertical spike bar: never chase it.
    if (feat.ret1 > c.maxSpikeSigma * sigma) return false;
    // The recent gain must be spread over several bars, not one spike.
    if (feat.spikeShare8 > c.maxSpikeShare) return false;
    // Intrabar ranges dwarfing net closes = fakeout wicks / noise.
    if (feat.wickRatio24 > c.maxWickRatio) return false;
    // Oscillating fast/slow EMA = range-bound chop.
    if (feat.flips48 > c.maxFlips48) return false;
    return true;
  }

  private isTrendQualified(feat: AssetFeatures, ctx: CrossAssetContext, h: Hurdle): boolean {
    const c = this.config;
    // EMA structure: fast > medium > slow, medium and slow both rising.
    if (feat.emaFast <= feat.emaMed || feat.emaMed <= feat.emaSlow) return false;
    if (feat.emaMedSlope <= 0 || feat.emaSlowSlope <= 0) return false;

    // Bear-regime hurdle: a rally against a falling 24h (96-bar) backdrop must be stronger.
    let m = h.mult;
    const longView = feat.bars > 60;
    if (longView && feat.ret96 < 0) m *= c.bearHurdle;

    // Multi-scale efficiency: the move must be clean on medium AND slow windows.
    if (feat.er12 < c.minEr12 * m) return false;
    if (feat.er24 < c.minEr24 * m) return false;
    if (longView && feat.er48 < c.minEr48 * m) return false;

    // Multi-horizon volatility-normalised momentum.
    if (feat.z12 < c.minZ12 * m) return false;
    if (feat.z24 < c.minZ24 * m) return false;
    if (longView && feat.z48 < c.minZ48 * m) return false;
    if (feat.r2_32 < c.minR2) return false;
    if (feat.quality < c.minQuality * m) return false;

    // Sustained multi-bar confirmation: price expanding at its 4h ceiling and
    // closing above the medium EMA for several consecutive bars.
    if (feat.price < feat.priorHigh16 * (1 - c.breakoutTolerance)) return false;
    if (feat.aboveMedStreak < c.confirmBars) return false;

    // Leader selection by risk-adjusted quality.
    return ctx.qualityRank === 0 || feat.quality >= ctx.bestQuality * c.leaderShare;
  }

  /**
   * Add-on condition for a position that is already proving itself: EMA stack
   * intact, still efficient on the 24-bar window and still a leader. Looser
   * than a fresh entry because the open profit is itself evidence.
   */
  private isTrendIntact(feat: AssetFeatures, ctx: CrossAssetContext): boolean {
    const c = this.config;
    if (feat.emaFast <= feat.emaMed || feat.emaMed <= feat.emaSlow) return false;
    if (feat.emaSlowSlope <= 0 || feat.z24 <= 0) return false;
    if (feat.er24 < c.minEr24 * c.pyramidLoosen) return false;
    if (feat.quality < c.minQuality * c.pyramidLoosen) return false;
    return ctx.qualityRank === 0 || feat.quality >= ctx.bestQuality * c.leaderShare;
  }

  /** 24h (96-bar) trend is statistically significant, efficient and above its long EMA. */
  private isLongTrend(feat: AssetFeatures): boolean {
    const c = this.config;
    return (
      feat.bars > c.longTrendMinBars &&
      feat.z96 >= c.minZ96 &&
      feat.er96 >= c.minEr96 &&
      feat.price > feat.emaLong &&
      feat.emaSlow > feat.emaLong
    );
  }

  /** Slow-drift path: weaker short-term evidence, but backed by the long trend. */
  private isDriftQualified(feat: AssetFeatures, ctx: CrossAssetContext, h: Hurdle): boolean {
    const c = this.config;
    if (!this.isLongTrend(feat)) return false;
    if (feat.emaFast <= feat.emaMed || feat.emaMed <= feat.emaSlow) return false;
    if (feat.emaMedSlope <= 0) return false;
    const m = h.mult;
    if (feat.z24 < c.driftMinZ24 * m || feat.z12 < 0) return false;
    if (feat.er24 < c.driftMinEr24 * m) return false;
    if (feat.price < feat.priorHigh24 * (1 - c.breakoutTolerance)) return false;
    if (feat.aboveMedStreak < c.confirmBars) return false;
    return ctx.qualityRank === 0 || feat.quality >= ctx.bestQuality * c.leaderShare;
  }

  private isReboundQualified(feat: AssetFeatures, recentLosses: number, h: Hurdle): boolean {
    const c = this.config;
    if (recentLosses >= 1 || h.streak >= c.throttleStreak || h.curDD >= c.maxNewEntryDD) return false;
    if (feat.bars < 24) return false;

    // Must have experienced a genuine prior washout (not ordinary chop):
    // either a fresh oversold z-score extreme, or a capitulation-grade 48-bar
    // drop (>= washoutDepthSigma standard deviations of 48-bar noise) that is
    // now partly, but not yet fully, recovered.
    const freshOversold =
      feat.minZScore12 <= c.reboundMinOversoldZ &&
      (feat.drawdownFromHigh24 >= c.reboundMinPriorDD || feat.ret24 <= -0.025) &&
      feat.reboundFromLow12 >= c.reboundMinFromLow;
    const capitulation =
      feat.washoutDepth >= Math.max(c.washoutMinDepth, c.washoutDepthSigma * feat.volLong * Math.sqrt(48)) &&
      feat.washoutRecovery >= c.washoutMinRecovery &&
      feat.washoutRecovery <= c.washoutMaxRecovery;
    if (!freshOversold && !capitulation) return false;

    // Confirmed multi-bar stabilisation and upward reclaim (no falling knives).
    if (feat.price <= feat.emaFast || feat.emaFastSlope <= 0) return false;
    if (feat.ret3 < c.reboundMinRet3 || feat.ret1 <= 0) return false;
    if (feat.er6 < c.reboundMinEr6) return false;
    if (feat.aboveMedStreak < 2) return false;

    return true;
  }

  // ---------------------------------------------------------------------------
  // Sizing
  // ---------------------------------------------------------------------------

  /**
   * Target portfolio weight (%) for an asset: inverse-volatility and quality
   * scaled between the noisy cap (20-35%) and the clean-leader cap (40-85%),
   * shrunk by the live drawdown so the D term of F * (1 - D) stays bounded.
   */
  private targetWeight(feat: AssetFeatures, ctx: CrossAssetContext, curDD: number): number {
    const c = this.config;
    // Mean-removed 48-bar volatility: a clean breakout's own up-bars must
    // not be mistaken for noise.
    const sigma = Math.max(feat.volLong, 0.0015);
    const conv = clamp((feat.quality - c.minQuality) / Math.max(1e-9, c.qualityFull - c.minQuality), 0, 1);
    const volScale = clamp(c.targetBarVol / sigma, 0.5, 1.25);
    const noisy = sigma >= c.noisyVol || feat.gaps48 > 1 || feat.wickRatio24 > 0.8 * c.maxWickRatio;
    const cap = noisy ? c.noisyMaxPct : c.cleanMaxPct;
    const lo = noisy ? MIN_TRADE_PCT : 40;
    let w = (lo + (cap - lo) * conv) * volScale;
    // Share the book when more than one asset qualifies as a leader.
    if (ctx.bullishCount >= 2 && ctx.qualityRank > 0) w *= 0.75;
    return clamp(Math.min(w, this.drawdownBudgetPct(feat, curDD)), MIN_TRADE_PCT, cap);
  }

  /**
   * Drawdown-budget cap (%): the score pays only the WORST drawdown, so a new
   * position may risk, at its initial stop, the room left between the live
   * drawdown and max(ddSizingBudget, worst drawdown already paid). Exposure is
   * cut only where a stop-out would actually deepen D.
   */
  private drawdownBudgetPct(feat: AssetFeatures, curDD: number): number {
    const c = this.config;
    const sigma = Math.max(feat.vol15m, feat.volLong, 0.0020);
    const stopDist = clamp(c.hardStopVolMult * sigma, c.hardStopMin, c.hardStopMax) + 0.006;
    const budget = Math.max(c.ddSizingBudget, this.ledger.worstDrawdown());
    const room = Math.max(budget - curDD, 0.25 * c.ddSizingBudget);
    // The budget covers the whole book: other open (or pending) exposure
    // consumes it first.
    const others = this.ledger.totalInvestedPct() - this.ledger.assetWeightPct(feat.asset);
    return Math.max(0, (100 * room) / stopDist - c.bookBudgetShare * others);
  }

  private computeTrendSize(feat: AssetFeatures, ctx: CrossAssetContext, h: Hurdle): number {
    const c = this.config;
    let w = this.targetWeight(feat, ctx, h.curDD);
    // Probe-then-confirm: open at a fraction of the target weight scaled by
    // conviction; the pyramid tops it up only once the trade is in profit and
    // the trend still qualifies. Random-walk false positives then cost a
    // probe, while genuine trends still reach full weight.
    const conv = clamp((feat.quality - c.minQuality) / Math.max(1e-9, c.qualityFull - c.minQuality), 0, 1);
    w *= c.probeFraction + (1 - c.probeFraction) * conv;
    // Loss-streak throttle: minimum size until the book proves itself again.
    if (h.streak >= c.throttleStreak) w = c.minEntryPct;
    const roomTotal = Math.floor(c.maxTotalInvestedPct - this.ledger.totalInvestedPct());
    return Math.min(Math.round(w), roomTotal, MAX_TRADE_PCT);
  }

  private computeReboundSize(feat: AssetFeatures, h: Hurdle): number {
    const c = this.config;
    const sigma = Math.max(feat.vol15m, 0.0025);
    const volScale = clamp(c.targetBarVol / sigma, 0.6, 1.1);
    const roomTotal = Math.floor(c.maxTotalInvestedPct - this.ledger.totalInvestedPct());
    const desired = Math.round(Math.min(c.reboundPct * volScale, this.drawdownBudgetPct(feat, h.curDD)));
    return Math.min(desired, c.noisyMaxPct, roomTotal, MAX_TRADE_PCT);
  }

  private submitBuy(
    candle: Candle,
    desiredPct: number,
    meta: { compliance: boolean; mode: 'trend' | 'rebound' | 'compliance'; washoutLow: number },
  ): Decision {
    const maxSafe = this.ledger.maxSafeBuyPct(candle.close);
    const pct = Math.min(Math.floor(desiredPct), maxSafe);
    if (pct < MIN_TRADE_PCT) return HOLD;
    this.ledger.recordBuy(candle.asset, pct, candle.t, meta);
    return { action: 'buy', pct };
  }

  private submitSell(candle: Candle, desiredPct: number, reason: string): Decision {
    const pct = clamp(Math.floor(desiredPct), MIN_TRADE_PCT, MAX_TRADE_PCT);
    if (!this.ledger.canSell(candle.asset, pct, candle.close)) return HOLD;
    this.ledger.recordSell(candle.asset, pct, candle.close, candle.t, reason);
    return { action: 'sell', pct };
  }
}

module.exports = { Strategy };
