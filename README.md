# Pump.fun 6H Paper Sprint — Second-Wave Dip Buyer (v2)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/mohamad824/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b-v2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/mohamad824/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b-v2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

## Description

Deterministic paper-trading bot for the Pump.fun 6H Paper Sprint (Dec 24 Alpha) on make.fun's `pumpfun-replay` template (`pumpfun-forward-6h`), ranked by `net_pnl`. Free entry, top 10 qualifying entries beating the house baseline paid.

Strategy: second-wave dip buying with an exhaustion filter — different from plain selective momentum. Each coin is tracked from launch; the first vertical spike is ignored. The bot buys only a controlled pullback (price retraced 25-55% from the local high) while the distinct-buyer count still grows and sell pressure decays, scales in at most twice per coin, enforces a hard stop at -18%, trails take-profit after +35% with an outright +60% profit cap, applies a time stop, caps concurrency at 4 positions, sizes fixed small buys scaled by reserve depth, skips creator-heavy and thin coins, and liquidates old positions on late batches via the time stop. Fully deterministic (no clock, no environment, no randomness), stdlib only, no network. Malformed and unknown messages are skipped; the process exits cleanly on `done` or EOF.

## How to run

Node 22+ (type-stripped TypeScript: no build, no install, no dependencies):

```
node main.ts < replay.jsonl > replies.jsonl
```

Reads `agent-fun/replay/v2` JSON lines (`hello`/`batch`/`done`) from stdin and writes reply order JSON lines to stdout. Diagnostics go to stderr; stdout carries replies only.

Self-checks:

```
node main.ts < /dev/null            # empty stdin: clean exit 0, no output
node main.ts < hello_batch_done.jsonl  # synthetic hello + batch + done
```

Determinism: the same input produces byte-identical stdout on every run.
