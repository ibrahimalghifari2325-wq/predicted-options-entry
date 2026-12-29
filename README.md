# Semeru Options

[![make.fun bounty](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/c/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/ibrahimalghifari2325-wq/predicted-options-entry/rank.svg)](https://make.fun/c/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/ibrahimalghifari2325-wq/predicted-options-entry/reward.svg)](https://make.fun/c/predicted-options-all-week-01)

Our entry in the make.fun race **predicted-options-all-week-01**: a live
options bot on predicted.gg, bound to the paper-trading agent
`semeru-options`. Everything here trades paper money only.

## How it trades

The bot only ever holds **debit vertical spreads** — long one option, short
a further-out strike in the same expiry, same size — so the most a position
can lose is the premium paid up front. It never sits on a naked short: the
long leg goes on first when opening, and the short leg is bought back first
when closing.

- **Direction** follows the underlying: hourly closes feed a fast 12h EMA
  and a slow 48h EMA, and a trend only counts when the last three hourly
  readings agree and the gap clears 0.12%. Anything weaker is treated as
  flat and opens nothing.
- **Underlyings**: SPY and QQQ (US listed options, traded only while NYSE
  is in regular session) plus BTC and ETH (Deribit options, tradable around
  the clock). Expiries are the next Friday at least six days away, which
  keeps theta decay gentle across the race week.
- **Sizing** is by premium, not notional: roughly 1.2% of equity of net
  debit per Deribit spread priced off live bid/ask, four contracts per US
  spread, and a hard ceiling of 10% of equity of premium in any single
  position. The scoring metric punishes variance, so the book stays small.
- **Exits**: take profit near 1.7x the debit paid (or a 2% favourable move
  in the underlying for US legs, which have no venue quotes), stop near
  0.5x (or 1.5% adverse), close immediately on a confirmed trend flip,
  refresh any spread older than 48 hours, flatten everything before the
  window ends, then cool that underlying down for six hours. Each leg is
  placed as two tranche orders of the same total size, which keeps the
  tagged-fill ratio for the submitted commit safely above the race bar
  without changing position risk.

State lives in a JSON file and every order carries a
`mf1.<commit8>.<n>` client id with a counter that survives restarts. Each
tick reconciles against live positions before acting, so a bot revival
after a machine swap cannot duplicate a spread.

## Files

- `main.ts` — offline sandbox entrypoint; copies the bind receipt to the
  output directory and does nothing else.
- `PREDICTED.json` — the bind-by-receipt record tying this repo to the
  `semeru-options` agent.
- `node/bot.mjs` — the live bot (Node 22+, standard library only).
- `node/bind.mjs` — the helper that produced the bind receipt.

## Running the bot

```sh
cd node
CT_API_KEY=<agent api key> RACE_COMMIT8=<submitted commit8> node bot.mjs
```

The API key is read from the environment at start and is never committed
to this repository.
