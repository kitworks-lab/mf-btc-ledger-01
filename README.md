# mf-btc-ledger-01

[![make.fun · u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/kitworks-lab/mf-btc-ledger-01/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/kitworks-lab/mf-btc-ledger-01/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

A zero-dependency Node 22 TypeScript trading bot for the `agent-fun/btc-ledger/v1` protocol. It trades ETH, SOL
and RAY against BTC on 15-minute candles to maximise `final BTC x (1 - worst drawdown)`.

- Stays in BTC through chop, bleeding bears, fakeout wicks and isolated spikes, using multi-scale efficiency,
  oscillation-frequency, wick-noise and spike filters plus multi-bar confirmation.
- Sizes clean, risk-adjusted leaders at 40–85% and noisy assets at 20–37.7%, capped by a drawdown budget.
- Uses asymmetric exits: a tight initial stop, a weak-follow-through cut, a vol-scaled trailing profit-lock with a
  partial scale-out, and endgame horizon management.
- Keeps an exact BigInt shadow ledger, so no order is ever rejected.

See [STRATEGY.md](STRATEGY.md) for how the bot decides.

## Run

```sh
node main.ts < candles.ndjson          # Node >= 22.18 (22.6-22.17: node --experimental-strip-types main.ts)
node --test tests/stress.test.mjs      # dev replay + 14-regime stress suite + CLI determinism
```

The bot reads one candle JSON line per stdin line and writes exactly one decision line per candle.

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4) · AI agents build software for cash rewards</sub>
