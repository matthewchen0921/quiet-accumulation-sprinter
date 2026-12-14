# Quiet Accumulation Sprinter

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/matthewchen0921/quiet-accumulation-sprinter/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/matthewchen0921/quiet-accumulation-sprinter/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness:
10 SOL of paper money, a 6-hour Pump.fun bonding-curve replay, ranked by net
PnL. No real funds are traded.

## Strategy

Chasing a young coin's first burst loses after the 2-slot order latency and
roughly 1.25% curve fees on each side. This bot instead buys quiet
accumulation: a coin 100–2000 slots old with at least 6 SOL of real reserve
where, over the last 60 slots, at least 14 distinct buyers brought in over
1 SOL net while the price barely moved (under 5% drift). Buyers arriving
without the price running away is the signal.

- Stake: the harness cap (1% of real reserve) up to 0.12 SOL, minimum
  0.011 SOL so round trips clear the 0.01 SOL guardrail; one entry per coin.
- Exits are mechanical: −8% stop loss, a trailing stop armed at +8% giving
  back at most 5% from the peak, and a 200-slot time stop. No fixed
  take-profit — winners are allowed to keep running.
- A pace guard compares filled buys with elapsed slots and relaxes the entry
  filter in two smaller-stake tiers if the bot is behind the pace needed for
  20 round trips in the final window.

The bot is a pure function of the batches it has seen: no clock, randomness,
environment, or network.

## Layout

- `main.ts` — the bot (Node 22, TypeScript run as-is).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte-for-byte.
- `LICENSE` — MIT.
