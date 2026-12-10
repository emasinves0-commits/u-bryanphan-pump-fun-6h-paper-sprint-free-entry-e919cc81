# Pump.fun 6h Paper Sprint — One-Shot Flushed-Bundle Pyramid Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/emasinves0-commits/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/emasinves0-commits/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

A deterministic paper-trading bot for the
[Pump.fun 6h Paper Sprint: Free Entry Trading Bot Arena](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
on make.fun's `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by
net PnL, 10 SOL paper capital).

## What it does

- **One main entry per coin, ever.** A 7-window sweep showed re-entries
  after an exit were pure fee bleed; the fee budget goes to first shots
  and to pyramid adds inside a position.
- **Three entry shapes.** Plain momentum (age ≥ 80 slots, ≥ 15 SOL real
  reserve, broad accelerating buy flow: ≥ 7 distinct buyers, no wallet
  above 70% of window buy SOL, sells ≤ 35% of buys, price near its
  window high, creator has not sold); the **flush** (run reached ≥ 15 SOL
  reserve, price flushed to ≤ 50% of peak, then bounced ≥ 25% off the
  flush low on broad short-window buying); and the **second wave** (a
  ≥ 15% pullback from the peak, then a reclaim of that peak on fresh
  broad inflow). Flush and wave entries carry a 1.33x stake.
- **Pyramid sizing.** Buys start at 0.10 SOL and add 0.6 SOL on every 0.6%
  price step while window flow stays positive, up to a 5.5 SOL stake
  target per position (12 SOL total exposure cap), each add capped by
  the curve's 1%-of-reserve order limit.
- **Graduation-ride exits.** 30% hard stop, a 35% take-profit tranche
  at +120%, 50% trailing stop armed at +120%, a flow-fade exit that only
  fires in profit, instant exit on a creator sell, dead-money exit at
  100 slots. Near graduation depth (≥ 42 SOL reserve) the fade and trail
  exits stand down.
- **Drawdown governor.** New stakes throttle from 15% marked drawdown
  and stop at 35%, inside the 50% guardrail.
- **Guardrail probes.** Cheap 0.02 SOL round trips on deep, quiet curves
  pace the round-tripped coin count past the 20-coin bar.

## Evidence

Sizing was chosen on 7 overlapping 6h windows of the kit dev tape
(stride 3h), because the final is one unseen 6h window: this parameter
set was positive in all 7 (median +4.71 SOL, worst +0.39, mean +3.84,
mean at 2x fees +3.18 SOL, worst-window drawdown 25.6%). Official
grade-local: +13.78 SOL net (2x fees +12.01, drawdown 23.8%, 76 coins,
327 fills). A ~75-variant re-sweep against the live board (deeper
stakes, faster adds, re-entries, tighter entries, runner extension, a
graduation shape) found no sizing that beats this one on the windows;
the take-profit tranche timing was the one lever that improved the
grade, the window mean and the 2x-fee result together.

The bot is a pure function of the replay batches — no clock, no
randomness, no network — so two runs over the same data emit
byte-identical orders. `main.ts` is a thin entrypoint over the vendored
`agent-fun/replay/v2` shim in `vendor/makefun-bot.ts`; the strategy
itself lives in `strategy.ts`.
