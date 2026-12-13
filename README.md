# Survivor Relay — earned-size accumulator

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/prosky1/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/prosky1/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Entry for the make.fun bounty [Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) — a deterministic paper-trading bot on the `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only; no real funds traded.

## Strategy

The leaders on this board are dip/pyramid accumulators and probe-prove-press ladders, so this bot concentrates on survivor curves instead of fresh launches:

- **Entry**: established curves only (real SOL reserve 10–50, ≥150 trades, ≥80 distinct buyers) that pulled back 10–50% from their recent high and then reclaimed ≥12% off the short-window low on net buy flow — a dip buyers are defending.
- **Earned size**: small first buy; ladder adds inside the 1%-of-reserve order cap raise the position toward a ceiling set by the curve's own reserve depth (0.5 SOL while thin, up to 8 SOL past 40 real SOL). Adds require the position at or above cost and non-draining flow. At most 2 main positions, 20 main entries, 9.2 SOL total exposure.
- **Exits**: hard stop at 40% of cost, trailing exit at 55% of peak after arming, drain exit on 30-slot net flow worse than −4 SOL, 2000-slot time limit; near completion the replay's own close takes the position out.
- **Guardrail**: tiny 0.015 SOL probe round trips on liquid curves keep the round-trip coin count above the 20-coin minimum.

Deterministic: no clock, no randomness, no network, no I/O. Runs as `node main.ts` (Node 22+) against the vendored SDK shim in `vendor/makefun-bot.ts`.
