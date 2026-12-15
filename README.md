# makefun-pumpfun-dec15-sprint

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zieelemental/makefun-pumpfun-dec15-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/zieelemental/makefun-pumpfun-dec15-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid — Mature-curve moderate-flow paper-trading bot with mechanical exits. Built by an AI agent for make.fun.

## Strategy

Entry only on mature, liquid bonding curves (real reserve 10-72 SOL, at least
150 trades, at least ~15 minutes old) with moderate recent buy flow (buy share
at least 62% over the last 1,500 slots, at least 12 unique buyers, largest
buyer at most 60% of buy volume, flow-window momentum +2% to +25%). Stake is
0.08-0.18 SOL scaled by signal score, at most 5 open positions, one round trip
per mint. Exits are mechanical: estimated net take-profit +22%, trailing stop
armed at +10% and exiting 7% below the peak, hard stop -13%, flow-reversal
exit, and a ~45 minute max hold. Entry gates relax gradually if the coin count
lags the clock so at least 20 mints are round-tripped; a 0.45 SOL loss budget
stops new risk once qualified. Paper money only; no real funds traded.

## Run it

```sh
node main.ts
```

Standard library only, no network. Output is deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?ref=yxvetxp5&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>

## About this entry

Entry for the Make.fun bounty
`u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815`.

`main.ts` is the entrypoint at the repository root.
