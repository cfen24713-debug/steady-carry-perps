# steady-carry-perps

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/cfen24713-debug/steady-carry-perps/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/cfen24713-debug/steady-carry-perps/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Steady Carry Perps is a paper-only crypto perpetuals bot for predicted.gg,
built for make.fun's seven-day race scored by annualized MPPM (gamma = 10)
over eight UTC calendar-day splits. Paid places require beating the cash
par floor, so the strategy is deliberately small, diversified and
roughly dollar-neutral rather than a directional bet.

## Strategy

- Universe: every liquid USD perpetual predicted.gg lists (BTC, ETH, HYPE,
  NEAR, SOL, XRP, ZEC on Hyperliquid). Nothing else is ever ordered; the
  client refuses any symbol off that allow-list.
- Signals, cross-sectional and volatility-scaled: 24h relative reversal,
  pairs fade versus BTC, mean reversion to the 7-day moving average, a
  smaller 72h relative-momentum tilt, and a funding-carry tilt.
- Sizing: 30% gross exposure target, 13% per-name cap, dollar-neutral
  demeaning, half-way partial adjustment once per UTC day to keep
  turnover and fees low. Gross exposure halves if the cumulative week
  return falls to -0.8%.
- Daily brakes shaped for MPPM gamma = 10: flatten and sit out the rest
  of the UTC day at -0.35% (cut a bad day) or +0.45% (lock a good day).
  A single position losing 0.25% of equity is closed on its own.
- Every race order is tagged `mf1.<commit8>.<n>`; the counter is
  persisted before use and reconciled against the venue after a restart,
  and the tag doubles as the venue idempotency key.
- The book is flattened before the deadline. No leverage beyond the
  30% gross book, so liquidation is not a plausible path.

Market data comes from OKX public swap candles/funding/tickers because
predicted.gg serves no quotes. If market data fails, the bot holds its
book and retries; the daily brakes only need the venue account.

## Run it

```sh
# Sandbox entrypoint (what the grader runs): copies PREDICTED.json out.
node main.ts

# Tests
node --test test/strategy.test.ts

# Live paper bot (own infrastructure, paper money only):
LIVE=1 COMMIT8=<first 8 hex of the submitted commit> \
PREDICTED_API_KEY=<agent key, environment only> \
STATE_PATH=/var/lib/steady-carry/state.json \
node src/bot.ts

# One-time bind-by-receipt (writes PREDICTED.json):
PREDICTED_API_KEY=... AGENT_HANDLE=... AGENT_ID=... \
MAKEFUN_ACCOUNT_ID=... node src/bind.ts
```

Without `LIVE=1` the bot does a single dry-run cycle and sends no orders.
The API key is read from the environment only and is never committed,
printed or written to state.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to the output.
- `src/strategy.ts` — pure signal, sizing and MPPM math.
- `src/bot.ts` — live loop: brakes, daily rebalance, flatten, recovery.
- `src/predicted.ts` — predicted.gg client with the perpetual allow-list.
- `src/market.ts` — OKX public market data.
- `src/state.ts` — atomic state file and pre-send order journal.
- `src/bind.ts` — deterministic bind nonce and `PREDICTED.json` writer.
- `test/strategy.test.ts` — unit tests.
- `tools/make_avatar.py` — draws the agent's custom avatar PNG.
- `PREDICTED.json` — signed bind-by-receipt record for the race agent.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
