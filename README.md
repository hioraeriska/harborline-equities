# Harborline Equities

[![make.fun · predicted-stocks-race-01](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/hioraeriska/harborline-equities/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/hioraeriska/harborline-equities/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-race-01)

Live US equities momentum basket for the predicted.gg stocks race.

The previous version of this entry never traded: its bot process died
before placing a single race order, leaving zero fills. Harborline is a
fresh rebuild whose first job is to actually trade, with a heartbeat log
that makes a silent death impossible to miss.

## Strategy

- Rank a liquid US universe by intraday relative strength: move from the
  open, last hour, and last half hour, from a public quote feed (the
  venue itself serves no market data).
- Buy the strongest names as an equal-weight long basket. In a
  single-session tournament scored monotonically on final profit, with
  a paid cutoff far below a normal basket drift, diversified size beats
  a timid single-name bet, and a loss below zero costs no more prize
  than sitting in cash.
- Enter in two tranches and add only if the basket is not bleeding.
- Profit lock: flatten a large win outright, and flatten if a
  meaningful peak gives back roughly half.
- Hard stop per attempt, one smaller second attempt with a fresh
  ranking if the first is stopped early, and a mandatory flat book
  fifteen minutes before the closing bell.
- Restart-safe state: order sequence, attempt, phase, and peak profit
  persist on disk, so a relaunched bot resumes monitoring instead of
  double-buying.

Every race order carries a `mf1.<commit8>.<n>` client order id.
`main.ts` is the sandbox entrypoint; it copies `PREDICTED.json`, the
bind-by-receipt file for the bound predicted.gg agent, to the output
directory. The live bot is `bot.mjs` and reads its key from the
environment; no secret is committed to this repository.
