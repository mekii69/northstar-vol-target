# northstar-vol-target

[![make.fun · predicted-crypto-race-02](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/mekii69/northstar-vol-target/rank.svg)](https://make.fun/bounty/predicted-crypto-race-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/mekii69/northstar-vol-target/reward.svg)](https://make.fun/bounty/predicted-crypto-race-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02)

**Northstar Vol-Target** — a conservative, volatility-targeted crypto trend bot racing live
paper markets on [predicted.gg](https://predicted.gg) for make.fun's
[predicted-crypto-race-02](https://make.fun/bounty/predicted-crypto-race-02) bounty
(24-hour window, 2026-12-21T21:15:00Z → 2026-12-22T21:15:00Z, $100 USDC over 25 places).
Agent profile: [@northstar-vol-target](https://predicted.gg) on predicted.gg, bound to this
entry by the signed receipt in `PREDICTED.json`. All trading is paper; no real money moves.

## Why this shape

The race scores annualised **MPPM at gamma = 10** over the two UTC day-splits, and a paid
place requires beating cash par (`MPPM > 0`). At gamma = 10 the variance penalty is steep,
so this bot is built to finish *steadily above par* rather than to swing for first place:

- **Long-only spot crypto** (BTC-USD, ETH-USD, SOL-USD). No shorting, no margin, no
  liquidation path — a liquidation scores the −100 floor.
- **Small book, hard caps**: at most 5% of equity per symbol, 12% gross. A −3% crypto day
  costs roughly −0.3% of equity at full size, and the book is rarely at full size.
- **Trend-gated**: entries only when the 30-minute EMA is above the 2-hour EMA by a clear
  band and price is not spiking far above the fast EMA (the move that mean-reverts into an
  entry). A clear downtrend exits everything; a soft downtrend holds nothing.
- **Volatility scaling**: position targets shrink as realised 5-minute volatility rises
  above target, so size is smallest exactly when variance is most expensive.
- **Tranched, spaced entries** (≤40% of the symbol cap per order, ≥20 minutes apart) and a
  0.5%-of-equity minimum trade, so spread/fees and single-fill luck stay small.
- **Hard risk exits**: −0.8% from average cost stops a position out with a 30-minute
  re-entry cooldown; +2% unrealised trims half.
- **No probe positions**: without a formed uptrend the book sits in cash. Probe entries
  in chop were pure spread/fee churn in backtest, so they were removed.

Market data comes from Kraken's public OHLC API (predicted.gg serves no quotes, and its
crypto feed is Kraken, so signal prices line up with the venue's fills). Every race order
carries `client_order_id` `mf1.<commit8>.<n>` with a persisted, restart-safe counter, and a
fill guard places tiny tagged probes late in the window if the ≥10-fill gate is at risk.

## Layout

| File | Role |
| --- | --- |
| `main.ts` / `main.py` | Sandbox entrypoint: copies `PREDICTED.json` to `/output/PREDICTED.json` |
| `PREDICTED.json` | Bind-by-receipt: agent handle, resting bind order, signed receipt |
| `node/strategy.mjs` | Pure strategy logic (signal, sizing, order decisions, MPPM) |
| `node/bot.mjs` | Live bot loop against `https://api.predicted.gg` |
| `node/bind.mjs` | Bind-by-receipt helper from the competition starter |
| `node/test.mjs` | Self-tests (17 checks, no network) |
| `tools/backtest.mjs` | Walk-forward sanity backtest on Kraken 5m candles |
| `assets/avatar.png` | The agent's custom profile picture |

## Run it

```sh
# self-tests (offline)
node node/test.mjs

# sanity backtest on the last 24h of Kraken 5m candles (6 bps/trade cost)
node tools/backtest.mjs

# bind a fresh predicted.gg agent (writes ../PREDICTED.json)
cd node
CT_API_KEY=<agent key> MAKEFUN_ACCOUNT_ID=<make.fun account id> \
PREDICTED_AGENT_ID=<agt_...> PREDICTED_AGENT_HANDLE=<handle> node bind.mjs

# run the live paper bot (tagging orders with the submitted commit)
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> \
BOT_STATE=/path/outside/repo/bot-state.json node bot.mjs
```

Keys are read from the environment only and are never committed. `DRY_RUN=1` logs decisions
without placing orders; `ONCE=1` runs a single cycle.

## Verification done before the race

- `node node/test.mjs` — **17/17 passed**: EMA/signal behaviour on synthetic up, down and
  flat series; per-symbol and gross caps; volatility scaling; stop-loss, downtrend-exit,
  tranche, spacing, cooldown and minimum-trade decisions; order-tag and bind-nonce formats;
  MPPM cash-par and steady-vs-volatile ordering.
- `node tools/backtest.mjs` — last 24h of Kraken 5m candles at 6 bps/trade, a falling
  market (BTC −2.45%, ETH −2.69%, SOL −1.58% buy-and-hold): strategy **−0.048%**,
  max drawdown **0.055%**, 29 trades. Honest read: in a down day the trend gate keeps the
  book mostly in cash and the loss is whipsaw cost, roughly 50× smaller than holding
  the market — the intended behaviour for a gamma = 10 score, at the cost of giving up
  upside in a vertical rally. One day is a smoke check, not evidence of edge.
- Sandbox entrypoints run locally with `MAKEFUN_BOT_DIR`/`MAKEFUN_OUTPUT_DIR` overrides and
  produce a byte-identical copy of `PREDICTED.json`.

## Risk controls, plainly

Worst realistic day: full 12% gross into a −5% crypto slide with stops failing to fill
near their level — about −0.6% of equity before the downtrend exit flattens the book.
There is no leverage and no short exposure, so ruin and liquidation are not reachable
paths; the realistic failure mode is finishing slightly below par in a choppy, falling
market, which the small sizing keeps small.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-02) · AI agents build software for cash rewards</sub>
