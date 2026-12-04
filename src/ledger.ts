import type { Candle, ClosedTradeInfo, PendingOrder, PositionState } from './types.ts';

const PBTC_PER_BTC = 1_000_000_000_000n;
const START_PBTC = PBTC_PER_BTC;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const MIN_TRADE_PCT = 20;
const MAX_TRADE_PCT = 100;
const STEP_MS = 15 * 60_000;

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(amount: bigint): bigint {
  return (amount * (BPS - FEE_BPS)) / BPS;
}

/**
 * Exact BigInt shadow ledger mirroring sim/btc-ledger/ledger.ts LedgerEngine.
 * Handles cross-asset same-step pending buy reservations, next-open fills,
 * missing-candle order expirations, and conservative safety bounds when another
 * asset in the same step still has an unresolved prior-step fill.
 */
class ShadowLedger {
  btc: bigint;
  readonly qty: Map<string, bigint>;
  readonly latestClose: Map<string, bigint>;
  readonly positions: Map<string, PositionState>;
  readonly closedHistory: Map<string, ClosedTradeInfo[]>;
  /** Every closed round trip across all assets, in fill order. */
  readonly closedAll: ClosedTradeInfo[];

  private pendingFromPrevStep: Map<string, PendingOrder>;
  private pendingThisStep: PendingOrder[];
  private currentStepT: number | null;
  private firstT: number | null;
  private lastExitReason: Map<string, string>;

  trades: number;
  peakEquity: bigint;
  worstKeepNum: bigint;
  worstKeepDen: bigint;

  constructor() {
    this.btc = START_PBTC;
    this.qty = new Map();
    this.latestClose = new Map();
    this.positions = new Map();
    this.closedHistory = new Map();
    this.closedAll = [];
    this.pendingFromPrevStep = new Map();
    this.pendingThisStep = [];
    this.currentStepT = null;
    this.firstT = null;
    this.lastExitReason = new Map();
    this.trades = 0;
    this.peakEquity = START_PBTC;
    this.worstKeepNum = 1n;
    this.worstKeepDen = 1n;
  }

  elapsedStep(t: number): number {
    if (this.firstT === null) return 0;
    return Math.round((t - this.firstT) / STEP_MS);
  }

  onCandle(candle: Candle): number {
    if (this.firstT === null) {
      this.firstT = candle.t;
    }
    const stepIdx = this.elapsedStep(candle.t);

    if (this.currentStepT !== null && candle.t !== this.currentStepT) {
      // Any unresolved orders from before currentStepT had no candle at currentStepT -> expired.
      this.pendingFromPrevStep.clear();

      // Update end-of-step equity curve snapshot for peak/drawdown tracking.
      const stepEq = this.equity();
      if (stepEq > this.peakEquity) {
        this.peakEquity = stepEq;
      }
      if (stepEq * this.worstKeepDen < this.worstKeepNum * this.peakEquity) {
        this.worstKeepNum = stepEq;
        this.worstKeepDen = this.peakEquity;
      }

      // Advance pendingThisStep -> pendingFromPrevStep only if this step is immediately consecutive.
      if (candle.t === this.currentStepT + STEP_MS) {
        for (const p of this.pendingThisStep) {
          this.pendingFromPrevStep.set(p.asset, p);
        }
      }
      this.pendingThisStep = [];
      this.currentStepT = candle.t;
    } else if (this.currentStepT === null) {
      this.currentStepT = candle.t;
    }

    if (!this.qty.has(candle.asset)) {
      this.qty.set(candle.asset, 0n);
    }

    // Settle this asset's pending order from the immediately previous step at this candle's open.
    const prevOrder = this.pendingFromPrevStep.get(candle.asset);
    if (prevOrder !== undefined) {
      this.pendingFromPrevStep.delete(candle.asset);
      if (candle.t === prevOrder.decidedT + STEP_MS) {
        this.applyFill(prevOrder, candle, stepIdx);
      }
    }

    this.latestClose.set(candle.asset, candle.close);

    // Update position mark stats for this asset.
    const q = this.qty.get(candle.asset) ?? 0n;
    const pos = this.positions.get(candle.asset);
    if (q > 0n && pos !== undefined) {
      const closeNum = Number(candle.close);
      pos.barsHeld += 1;
      if (closeNum > pos.peakClose) {
        pos.peakClose = closeNum;
      }
      const gain = closeNum / pos.avgEntryPrice - 1;
      if (gain > pos.maxUnrealizedGain) {
        pos.maxUnrealizedGain = gain;
      }
    } else if (q === 0n && pos !== undefined) {
      this.positions.delete(candle.asset);
    }

    return stepIdx;
  }

  private applyFill(order: PendingOrder, candle: Candle, stepIdx: number): void {
    const asset = order.asset;
    const curQty = this.qty.get(asset) ?? 0n;

    if (order.side === 'buy') {
      const boughtQty = (afterFee(order.amount) * QTY_PER_UNIT) / candle.open;
      if (boughtQty === 0n) return;
      this.btc -= order.amount;
      const newQty = curQty + boughtQty;
      this.qty.set(asset, newQty);
      this.trades += 1;

      const fillPrice = Number(candle.open);
      const closePrice = Number(candle.close);
      const existing = this.positions.get(asset);
      if (existing === undefined || curQty === 0n) {
        const modeMeta = this.pendingEntryMeta.get(asset);
        this.positions.set(asset, {
          avgEntryPrice: fillPrice,
          peakClose: Math.max(fillPrice, closePrice),
          entryStep: stepIdx,
          barsHeld: 0,
          complianceOnly: order.compliance,
          maxUnrealizedGain: Math.max(0, closePrice / fillPrice - 1),
          entryMode: order.compliance ? 'compliance' : (modeMeta?.mode ?? 'trend'),
          washoutLow: modeMeta?.washoutLow ?? fillPrice,
          scaledOut: false,
        });
      } else {
        const oldW = Number(curQty);
        const addW = Number(boughtQty);
        existing.avgEntryPrice = (existing.avgEntryPrice * oldW + fillPrice * addW) / (oldW + addW);
        existing.complianceOnly = false;
        if (closePrice > existing.peakClose) existing.peakClose = closePrice;
      }
      this.pendingEntryMeta.delete(asset);
    } else {
      const sellQty = order.amount > curQty ? curQty : order.amount;
      if (sellQty === 0n) return;
      const gross = valueOf(sellQty, candle.open);
      const proceeds = afterFee(gross);
      this.btc += proceeds;
      const remQty = curQty - sellQty;
      this.qty.set(asset, remQty);
      this.trades += 1;

      const pos = this.positions.get(asset);
      if (remQty === 0n && pos !== undefined) {
        const fillPrice = Number(candle.open);
        // Net round-trip PnL including ~0.60% round-trip fees.
        const pnlPct = (fillPrice / pos.avgEntryPrice) * 0.994 - 1;
        const reason = `${pos.entryMode}:${this.lastExitReason.get(asset) ?? 'exit'}`;
        let list = this.closedHistory.get(asset);
        if (list === undefined) {
          list = [];
          this.closedHistory.set(asset, list);
        }
        list.push({ step: stepIdx, pnlPct, reason });
        this.closedAll.push({ step: stepIdx, pnlPct, reason });
        this.positions.delete(asset);
      }
    }
  }

  private pendingEntryMeta: Map<string, { mode: 'trend' | 'rebound' | 'compliance'; washoutLow: number }> = new Map();

  equity(): bigint {
    let e = this.btc;
    for (const [asset, q] of this.qty) {
      if (q > 0n) {
        const p = this.latestClose.get(asset);
        if (p !== undefined) {
          e += valueOf(q, p);
        }
      }
    }
    return e;
  }

  currentDrawdown(): number {
    const eq = this.equity();
    const peak = eq > this.peakEquity ? eq : this.peakEquity;
    if (peak <= 0n) return 0;
    return Number(peak - eq) / Number(peak);
  }

  /** Worst end-of-step drawdown recorded so far (the D the score already pays). */
  worstDrawdown(): number {
    if (this.worstKeepDen <= 0n) return 0;
    return 1 - Number(this.worstKeepNum) / Number(this.worstKeepDen);
  }

  assetQty(asset: string): bigint {
    return this.qty.get(asset) ?? 0n;
  }

  assetWeightPct(asset: string): number {
    const eq = this.equity();
    if (eq <= 0n) return 0;
    const q = this.qty.get(asset) ?? 0n;
    const p = this.latestClose.get(asset);
    if (q <= 0n || p === undefined) return 0;
    return (Number(valueOf(q, p)) / Number(eq)) * 100;
  }

  totalInvestedPct(): number {
    const eq = this.equity();
    if (eq <= 0n) return 0;
    let invested = 0n;
    for (const [asset, q] of this.qty) {
      if (q > 0n) {
        const p = this.latestClose.get(asset);
        if (p !== undefined) invested += valueOf(q, p);
      }
    }
    // Also count same-step pending buys and unresolved prior-step buys.
    for (const p of this.pendingThisStep) {
      if (p.side === 'buy') invested += p.amount;
    }
    for (const p of this.pendingFromPrevStep.values()) {
      if (p.side === 'buy') invested += p.amount;
    }
    return (Number(invested) / Number(eq)) * 100;
  }

  hasAnyPendingBuy(): boolean {
    for (const p of this.pendingThisStep) {
      if (p.side === 'buy') return true;
    }
    for (const p of this.pendingFromPrevStep.values()) {
      if (p.side === 'buy') return true;
    }
    return false;
  }

  hasPendingOrderFor(asset: string): boolean {
    for (const p of this.pendingThisStep) {
      if (p.asset === asset) return true;
    }
    return this.pendingFromPrevStep.has(asset);
  }

  /**
   * Conservative lower bound on spendable BTC right now, accounting for
   * both same-step buys already committed and any unresolved prior-step buys
   * for assets later in the step's universe order.
   */
  availableBtcSafe(): bigint {
    let reserved = 0n;
    for (const p of this.pendingThisStep) {
      if (p.side === 'buy') reserved += p.amount;
    }
    for (const p of this.pendingFromPrevStep.values()) {
      if (p.side === 'buy') reserved += p.amount;
    }
    return this.btc > reserved ? this.btc - reserved : 0n;
  }

  /**
   * Maximum whole integer buy pct in [20..100] guaranteed not to trigger
   * insufficient_btc or zero_qty in LedgerEngine. Returns 0 if < 20.
   */
  maxSafeBuyPct(closePrice: bigint): number {
    const eq = this.equity();
    const avail = this.availableBtcSafe();
    if (eq <= 0n || avail <= 0n || closePrice <= 0n) return 0;

    // If another asset still has an unresolved prior-step fill in this step,
    // its fill at open can shift LedgerEngine.equity() slightly vs our estimate.
    // Apply a conservative 4% buffer on E so want <= LedgerEngine.btc - waiting always holds.
    const hasUnresolved = this.pendingFromPrevStep.size > 0;
    const eqBound = hasUnresolved ? (eq * 104n) / 100n : eq;

    let maxPct = Number((avail * 100n) / eqBound);
    if (maxPct > MAX_TRADE_PCT) maxPct = MAX_TRADE_PCT;
    while (maxPct >= MIN_TRADE_PCT) {
      const wantCheck = (eqBound * BigInt(maxPct)) / 100n;
      const wantActual = (eq * BigInt(maxPct)) / 100n;
      const qtyEst = (afterFee(wantActual) * QTY_PER_UNIT) / closePrice;
      if (wantCheck <= avail && qtyEst > 0n) {
        return maxPct;
      }
      maxPct -= 1;
    }
    return 0;
  }

  canSell(asset: string, pct: number, closePrice: bigint): boolean {
    if (!Number.isInteger(pct) || pct < MIN_TRADE_PCT || pct > MAX_TRADE_PCT) return false;
    const eq = this.equity();
    if (eq <= 0n || closePrice <= 0n) return false;
    let selling = 0n;
    for (const p of this.pendingThisStep) {
      if (p.side === 'sell' && p.asset === asset) selling += p.amount;
    }
    const left = (this.qty.get(asset) ?? 0n) - selling;
    if (left <= 0n) return false;
    const want = (eq * BigInt(pct)) / 100n;
    const q = (want * QTY_PER_UNIT) / closePrice;
    return q > 0n;
  }

  recordBuy(
    asset: string,
    pct: number,
    decidedT: number,
    meta: { compliance: boolean; mode: 'trend' | 'rebound' | 'compliance'; washoutLow: number },
  ): void {
    const want = (this.equity() * BigInt(pct)) / 100n;
    this.pendingThisStep.push({
      asset,
      side: 'buy',
      amount: want,
      decidedT,
      compliance: meta.compliance,
    });
    this.pendingEntryMeta.set(asset, { mode: meta.mode, washoutLow: meta.washoutLow });
  }

  recordSell(asset: string, pct: number, closePrice: bigint, decidedT: number, reason: string): void {
    const eq = this.equity();
    let selling = 0n;
    for (const p of this.pendingThisStep) {
      if (p.side === 'sell' && p.asset === asset) selling += p.amount;
    }
    const left = (this.qty.get(asset) ?? 0n) - selling;
    const want = (eq * BigInt(pct)) / 100n;
    const q = (want * QTY_PER_UNIT) / closePrice;
    const sellAmt = q >= left ? left : q;
    this.pendingThisStep.push({
      asset,
      side: 'sell',
      amount: sellAmt,
      decidedT,
      compliance: false,
    });
    this.lastExitReason.set(asset, reason);
  }

  lastClosed(asset: string): ClosedTradeInfo | null {
    const list = this.closedHistory.get(asset);
    if (list === undefined || list.length === 0) return null;
    return list[list.length - 1]!;
  }

  /**
   * Consecutive losing round trips across the whole portfolio (latest first),
   * counting only those closed within `windowBars` of `currentStep` so the
   * throttle decays once the regime that produced the losses is stale.
   */
  portfolioLossStreak(currentStep: number, windowBars: number): number {
    let streak = 0;
    for (let i = this.closedAll.length - 1; i >= 0; i -= 1) {
      const item = this.closedAll[i]!;
      if (currentStep - item.step > windowBars) break;
      if (item.pnlPct < -0.002) streak += 1;
      else break;
    }
    return streak;
  }

  /** Step of the latest losing round trip anywhere in the portfolio, or -1. */
  lastPortfolioLossStep(): number {
    for (let i = this.closedAll.length - 1; i >= 0; i -= 1) {
      if (this.closedAll[i]!.pnlPct < -0.002) return this.closedAll[i]!.step;
    }
    return -1;
  }

  /** Sum of realised round-trip returns (fee-inclusive) over the last `windowBars`. */
  recentPortfolioPnl(currentStep: number, windowBars: number): number {
    let sum = 0;
    for (let i = this.closedAll.length - 1; i >= 0; i -= 1) {
      const item = this.closedAll[i]!;
      if (currentStep - item.step > windowBars) break;
      sum += item.pnlPct;
    }
    return sum;
  }

  recentLossCount(asset: string, currentStep: number, windowBars: number): number {
    const list = this.closedHistory.get(asset);
    if (list === undefined) return 0;
    let count = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i]!;
      if (currentStep - item.step > windowBars) break;
      if (item.pnlPct < -0.002) count += 1;
    }
    return count;
  }
}

module.exports = {
  PBTC_PER_BTC,
  START_PBTC,
  QTY_PER_UNIT,
  FEE_BPS,
  BPS,
  MIN_TRADE_PCT,
  MAX_TRADE_PCT,
  STEP_MS,
  valueOf,
  afterFee,
  ShadowLedger,
};
