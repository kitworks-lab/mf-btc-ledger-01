# STRATEGY: mf-btc-ledger-01 (v3)

A zero-dependency Node 22 TypeScript bot for `agent-fun/btc-ledger/v1`. It trades ETH, SOL and RAY against BTC on
15-minute candles and maximises the rank key

```
score = F * (1 - D)        F = final BTC after the terminal liquidation, D = worst drawdown of the equity curve
```

The default position is **100% BTC**. That scores exactly 1.0 with zero drawdown. The bot leaves BTC only when a
trend is statistically clean on several horizons. It sizes each position against a drawdown budget and exits
asymmetrically: losers are cut fast and genuine trends get room to run.

Every decision is a pure function of the candles received so far. There is no `Math.random()`, no `Date.now()`,
no I/O besides stdin/stdout, and no lookup of any timestamp or price level. Two runs on the same input are byte
identical.

---

## 1. Architecture

```
main.ts                 stdin line reader -> parse/validate -> Strategy.onCandle -> one JSON decision per line
src/ledger.ts           ShadowLedger: exact BigInt replica of the grader's ledger (fills, fees, equity, drawdown)
src/features.ts         FeatureEngine: streaming, scale-free multi-horizon features + cross-asset context
src/strategy.ts         Strategy: position management (exits, pyramiding) and entries (trend / drift / rebound)
src/types.ts            interfaces + DEFAULT_CONFIG (every threshold lives here)
tests/stress.test.mjs   dev replay at 1x/2x fees, 14 synthetic regimes, CLI lockstep determinism
```

`main.ts` answers every line, even an unparseable one: that line gets `{"action":"hold"}`. Valid lines go to
`Strategy.onCandle`, which works in this order:

1. updates the shadow ledger (settles last step's orders at this candle's open);
2. updates the asset's features and the cross-asset context;
3. returns `hold` on the last step (an order there could never fill), or when the asset already has an order
   pending;
4. manages the open position if one exists, otherwise evaluates an entry.

## 2. BigInt shadow ledger (`src/ledger.ts`)

The bot keeps its own copy of the grader's book in exact integers. It uses pBTC (10^-12 BTC), quantities in
10^-12 units, the 9970/10000 fee multiplier and the same floors as the rules:

- **Fills.** Buys and sells decided at step *t* fill at the open of the asset's candle at *t+1*, in decision
  order. An order whose asset has no candle at the next step expires, as on the server.
- **Buy spend.** The spend is `floor(E * N / 100)` with E marked at latest closes. `maxSafeBuyPct` returns the
  largest whole N in 20..100 that cannot hit `insufficient_btc` or `zero_qty`. It reserves BTC for same-step buys
  already decided. When another asset still has an unresolved prior-step fill, it adds a 4% safety margin on E.
- **Sells.** `canSell` checks the quantity left after same-step sells, so a sell never targets an empty
  position (`no_position`).
- **Equity and drawdown.** The ledger tracks equity, peak and worst drawdown with the grader's
  end-of-step snapshots. `worstDrawdown()` is the D the score has already paid, and the sizing uses it (section 5).
- **Trade history.** It records per-asset and portfolio-wide round trips: fee-inclusive PnL, exit reason and
  entry mode. The cooldowns and the loss-streak throttle read these.

This ledger keeps rejected orders at zero. The test suite asserts `shadowTrades === trades` on all 14 regimes.

## 3. Features (`src/features.ts`)

All features use close-to-close log returns. The open and close are the only prices that fill or mark.
High and low are used only for the wick-noise ratio. Every feature is scale-free, so the same thresholds work at
any price level or volatility.

| Group | Features |
|---|---|
| Volatility | EWMA vol (lambda 0.92) and a 48-bar **mean-removed** sample stdev (`volLong`), so a breakout's own up-bars are not read as noise |
| Trend | EMA 4/12/28/56 stack and slopes; `z_n = ret_n / (sigma * sqrt(n))` for n = 12, 24, 48, 96; 32-bar log-price regression R^2 and slope t-stat |
| Efficiency | Kaufman efficiency ratio (ER) on 6, 12, 24, 48 and 96 bars |
| Chop | `flips48`: EMA(4)/EMA(28) crossings over 48 bars (oscillation frequency); `maxDD48`: the asset's own worst 48-bar drop |
| Noise | `wickRatio24` = sum of intrabar ranges / sum of abs close-to-close moves; `spikeShare8` = share of the 8-bar gain made by one bar that is itself a >2-sigma outlier; missing-candle count over 48 bars |
| Washout | 48-bar-high to 24-bar-low depth, the recovered fraction of that drop, the 20-bar z-score and its 12-bar minimum |
| Leader quality | `quality = (0.3 z12 + 0.4 z24 + 0.3 z48) * (0.35 + 0.65 * mean ER) * (0.5 + 0.5 R^2)`, a Sharpe-like trend/vol score weighted by efficiency and smoothness |

The cross-asset context ranks the assets by `quality`. It also counts how many assets are bullish and picks the
lowest-volatility asset for the compliance trade.

## 4. Entry filters: multi-horizon trend, chop and wick rejection

An entry has to pass every layer below. Most bars fail at least one, and the bot then stays in BTC.

**4.1 Noise and chop rejection (`passesNoiseFilters`)**
- No isolated vertical spike: `ret1 <= 3 sigma`.
- The 8-bar gain must not come from a single >2-sigma bar (`spikeShare8 <= 0.6`).
- Intrabar range must not dwarf net movement (`wickRatio24 <= 10`). This rejects fakeout-wick tape.
- No range-bound oscillation: at most 7 EMA(4)/EMA(28) crossings in 48 bars.
- Trend and drift entries are also refused for an asset with a deep recent drop (`maxDD48 > 9.9%`), which is
  the dead-cat-bounce guard. The rebound path has its own washout logic and stop.

**4.2 Structural trend gate (`isTrendQualified`)**
- EMA stack fast > medium > slow, with the medium and slow EMAs both rising.
- **Multi-scale efficiency**, clean on the medium and slow windows together: ER12 >= 0.34, ER24 >= 0.129 and
  ER48 >= 0.265 (once 60+ bars exist).
- **Multi-horizon momentum**: z12 >= 1.46, z24 >= 0.866, z48 >= 0.684. Regression R^2 >= 0.627 and
  quality >= 0.646.
- **Sustained confirmation**: the close is within 0.4% of the prior 16-bar high, and the last 3 consecutive
  closes are above the medium EMA. A single bar can't trigger an entry.
- **Leader selection**: the asset is the top-quality asset or within 60.5% of the leader's quality.
- **Hurdle multipliers** scale every threshold up:
  - 1.16 when the asset's 24h return is negative (bear backdrop);
  - 1.39 after 2 portfolio losses inside 135 bars;
  - 1.15 after a recent loss on the same asset;
  - 1.35 while live drawdown is at or above 4%.

**4.3 Slow 24h drift (`isDriftQualified`)**
A persistent trend with weak short-term statistics still counts when the 96-bar trend is significant:
z96 >= 2.11, ER96 >= 0.12, price above the 56-EMA and the 28-EMA above the 56-EMA. The EMA stack, z24, ER24,
breakout and confirmation conditions still apply. The position opens at 41% of the target weight and pyramids
only if it pays.

**4.4 Confirmed washout rebound (`isReboundQualified`)**
There are two ways to qualify:
- a fresh oversold extreme: z20 <= -2.1 with a 3.5% drop, and already 1.8% off the low;
- a capitulation-grade drop: the 48-bar-high to 24-bar-low depth is at least max(5%, 4 sigma * sqrt(48)), and
  20–80% of that drop has been recovered.

Either way it also needs an upward reclaim: price above a rising fast EMA, a 3-bar return >= 0.61%, ER6 >= 0.45
and two closes above the medium EMA. The stop sits just under the washout low. The path is disabled after any
recent loss on the asset, during a loss streak, or in a drawdown at or above 4%.

## 5. Risk-adjusted sizing for F * (1 - D)

**Target weight (`targetWeight`).**
- Conviction: `conv = clamp((quality - 0.646) / (2.46 - 0.646), 0, 1)`.
- Inverse volatility: `volScale = clamp(0.006 / volLong, 0.5, 1.25)`.
- Bands:
  - **noisy** assets: 48-bar vol >= 0.43%, gaps in the last 48 bars, or wick ratio near the cap. Band 20% to 37.7%.
  - **clean** leaders: band 40% to 85%.
- Within its band the weight is `(lo + (cap - lo) * conv) * volScale`. A non-leader gets 0.75x when 2+ assets
  are bullish.

**Drawdown-budget cap (`drawdownBudgetPct`).** The score pays only the worst drawdown. So a new or added position
may only risk, at its initial stop plus round-trip fees, the room left between the live drawdown and
`max(3%, worst drawdown already paid)`. Other open exposure uses up half its notional of that budget, because
stops on different assets do not all trigger in the same bar. The result: exposure is cut only where a stop-out
would actually deepen D. After a drawdown has already been paid, the bot can size back up into a new trend
without making D worse.

**Pyramiding.** A position that is up at least 1.08%, within 0.6% of its peak, held 4+ bars and still
trend-intact is topped up toward the target weight. Each add is at most 39%. Total exposure stays at or below
98% and within the drawdown budget.

**Loss-streak throttle.**
- After 2 losing round trips inside 135 bars, new entries are 20% and every threshold is 1.39x.
- After 3, entries pause for 57 bars.
- The streak window decays, so stale losses don't keep the bot sidelined once a real trend starts.

## 6. Asymmetric exits

The exits are checked in this order on every bar a position is open:

1. **Initial stop**: `clamp(5.35 sigma, 1.51%, 2.74%)` below the average entry. A rebound position also exits
   0.4% under its washout low.
2. **Endgame horizon management**: from step 258, exit if the position falls 3.58 sigma below its peak. The
   terminal liquidation charges the same 0.3% fee as a voluntary sell, so exiting early near the end costs no
   extra fee. It only trades the little remaining drift for protection of D. (`endgameExitStep` is 287 by
   default, which leaves the forced-exit switch off.)
3. **Weak follow-through**: after 8 bars, a position whose best gain stayed under 0.85% + 0.5 sigma and is now
   below half the stop distance is cut.
4. **Trailing profit-lock** (active once the peak gain is >= 1.23%): trail `clamp(5.63 sigma, 1.08%, 2.52%)`.
   - x0.85 above a 4.5% peak gain;
   - x0.72 when the fast EMA rolls under the medium EMA;
   - **x1.46 while the 24h trend is still significant**, so genuine multi-hour trends are ridden.

   Once the peak gain reaches 5%, half the position is banked on the first pullback of 0.6x the trail distance.
   This halves the giveback that feeds D while keeping trend exposure. A breakeven floor of +0.3% applies once
   the peak gain was 2.2%.
5. **Failed breakout**: after 6 bars, exit if the position is under water, the fast EMA is below the medium EMA
   and the 6-bar return is negative.
6. **Trend breakdown**: exit if the fast EMA is below the slow EMA with a negative 8- and 12-bar momentum.
   A profitable position inside an intact 24h trend is exempt.

**Escalating cooldowns.** A losing exit blocks re-entry into that asset for 4 bars, doubling with each further
recent loss up to 32 bars. A winning exit blocks it for 3 bars.

## 7. Minimum-trade compliance safeguard

An entry with no filled trade ranks below every entry that traded. If no trade has filled by step 270 (because
the filters held the bot in BTC all window), it buys 20% of the lowest-volatility asset, preferring one with no
missing candles. It sells that position one bar after the fill. The round trip costs about 0.12% of equity. Retries
continue through step 284 if a fill is lost to a missing candle. No order is ever emitted on the final step.

## 8. How the thresholds were chosen, and what is not claimed

The thresholds in `DEFAULT_CONFIG` come from a seeded random and local search, about 29k configurations in
total. Each configuration was scored on:
- the official 14 regimes;
- four re-seeded copies of every synthetic generator, used for training;
- two further seed sets held out for validation;
- the dev window at 1x and 2x fees.

The chosen point was rounded to 3 significant figures. A one-at-a-time ±15% sensitivity sweep moved the
official mean by at most about ±0.5%.

The search is local to this repository. It never reads the final window, and no rule references a timestamp
or price level.

Results of the shipped defaults:

| Check | Result |
|---|---|
| `node --test tests/stress.test.mjs` | 3/3 pass; 14/14 regimes above their floors; 0 rejected orders |
| Mean score over the 14 regimes | **1.0338** (v1: 1.0170) |
| Dev 1x fees (grade-local, process driver) | score **1.010441**, final 1.028715, D 1.776%, 6 trades, 0/864 rejected |
| Dev 2x fees | score 1.003184, final 1.021327 |
| Re-seeded regime sets (mean score) | 1.0322, 1.0312, 1.0048, 1.0452, 1.0388, 1.0203 |

Uncertainty, stated plainly:

- **Re-seeded floors.** On the re-seeded sets the bot misses the official per-regime floors in 13 of 84
  regime runs. Those floors were set for the official seeds. The weakest families are the pure random-walk
  "flat grind" (worst 0.959) and dev block-bootstraps (worst 0.965). These are trend-following false positives
  that the filters reduce but cannot remove.
- **Dev targets.** The dev stretch targets were not met: 1x score 1.010 against a 1.025 goal, and 2x score 1.003
  against a 1.01 goal. Dev is flat for about 225 bars, then rallies about 9%. Most of the remaining drawdown is
  one 2% bar at step 277 with about 90% invested. Removing it would mean fitting the dev timestamps, which this
  bot deliberately does not do.
- **The final window.** Its regime is unknown. The bot is built to lose little when nothing trends and to
  participate heavily when something clearly does. It is not "optimal" for any particular path.
