# Predicted Crypto Race 01 — grid-lite BTC strategy

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/an9str0m/predicted-crypto-race-01/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/an9str0m/predicted-crypto-race-01/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

Entry for the make.fun competition
[predicted-crypto-race-01](https://make.fun/bounty/predicted-crypto-race-01):
a 24-hour paper-trading race on [predicted.gg](https://predicted.gg)
(window: 2026-12-22 21:00 JST → 2026-12-23 21:00 JST). Paper only — no real
money moves.

## Strategy

`main.ts` runs a low-drawdown "grid-lite" book on BTC-USD spot:

- one small resting limit buy below the live quote and, while holding a
  slice, one resting limit sell the same distance above it — fills happen on
  dips and rallies, buying below and selling above the placement quote;
- every order is tagged `mf1.<commit8>.<n>` (100% tag rate), position is
  capped at 0.03 BTC against the $100,000 paper equity, and the resting
  offset tightens automatically if fills fall behind the pace needed for 10
  fills inside the window;
- in the last 10 minutes the bot cancels resting orders and flattens.

Market data is self-supplied (Coinbase Exchange public ticker, Binance
fallback; `QUOTE_URL` can override). Live trading requires both
`PREDICTED_API_KEY` and `--live`; otherwise the bot only logs intentions.
The API key is never stored in this repository.

Running the file also copies `PREDICTED.json` to `/output/PREDICTED.json`
(the make.fun entry-point contract). `PREDICTED.json` binds this repository
to the predicted.gg agent by a signed venue receipt.

## Run

    BOT_COMMIT8=<head-commit-8> PREDICTED_API_KEY=<key> node main.ts --live

License: MIT (see `LICENSE`).
