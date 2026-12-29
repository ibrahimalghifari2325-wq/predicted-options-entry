# Semeru Options — predicted options bot

[![make.fun bounty](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/c/predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/ibrahimalghifari2325-wq/predicted-options-entry/rank.svg)](https://make.fun/c/predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/ibrahimalghifari2325-wq/predicted-options-entry/reward.svg)](https://make.fun/c/predicted-options-all-week-01)

Entry for the make.fun bounty **Race a live US stocks and crypto options bot
on predicted.gg for a week** (`predicted-options-all-week-01`). The bound
predicted.gg agent is **Semeru Options** (`semeru-options`), paper trading
only — no real money moves.

## Strategy

Defined-risk debit vertical spreads that follow the underlying trend, sized
by premium budget instead of notional:

- Direction from the underlying itself: EMA(12h) vs EMA(48h) on hourly closes
  from predicted.gg's own asset history, confirmed by the same raw direction
  at the last three hourly evaluations; a weak gap under 0.12% is flat.
- Each position is a debit vertical — long the near-ATM option in the trend
  direction, short the strike ~2% (US) / ~3% (Deribit) beyond it, same
  expiry (next Friday at least six days out, to keep theta small), equal
  size. The long leg is always bought first and the short leg bought back
  first on exit, so the bot never holds a naked short option: worst case per
  spread is the net debit paid.
- Premium budget about 1.2% of equity per Deribit spread (sized from live
  Deribit bid/ask), a fixed 4 contracts per US underlying, gross premium far
  under a 10%-per-position cap. MPPM(gamma=10) punishes variance, so the book
  stays small and defined-risk rather than leveraged.
- Exits: take profit at 1.7x debit (Deribit marks) or a 2% favourable
  underlying move (US, where the venue serves no option quotes); stop at
  0.5x debit or a 1.5% adverse move; close on a confirmed trend flip; flatten
  before the window closes; 12-hour cooldown after a close.
- US listed legs (SPY, QQQ) trade only inside the NYSE regular session;
  Deribit legs (BTC, ETH) trade around the clock.

## Layout

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` to the output dir.
- `PREDICTED.json` — bind-by-receipt record for the agent.
- `node/bot.mjs` — the live trading bot (Node 22+, standard library only).
- `node/bind.mjs` — bind-by-receipt helper that produced `PREDICTED.json`.

## Run

```sh
cd node
CT_API_KEY=<agent api key> RACE_COMMIT8=<submitted commit8> node bot.mjs
```

The API key comes from the environment only; it is never committed.
