# Bounded batch prototype: synthetic SQLite benchmark

Measured 2026-12-29 on a shared Linux cloud development environment with
Rust/Cargo 1.101.0 release build, bundled SQLite through locked rusqlite
0.32.1. CPU allocation/topology and storage latency were not independently
isolated (the environment reported 9 available logical processors via
`nproc`); other development tasks may contend for resources.

## Method

The original implementation at `ce09f39a9444bb4302699534b81be48546643100`
was built and measured **before** changing the storage implementation.
Its benchmark used exactly the single-command loop in the final
`examples/batch_bench.rs`. The original release binary was retained, and the
batch benchmark was built with the same lock, compiler, release profile and
bundled SQLite. Both use `synchronous=FULL`, unchanged `BEGIN IMMEDIATE`
and complete history validation/replay per transaction. No cache, checkpoint,
PRAGMA downgrade or migration. Each run starts with a fresh isolated temporary
database, registers fixed unique tasks with sequential revisions, times all
acknowledgements of each logical 16-command group, and verifies final revision
after reopening. Reopen verification and database creation are outside the
timed region. All commands were accepted. No external execution or model call.

We alternated original single-command and optimized batch runs in the order
single/batch, batch/single, single/batch, for both workload sizes. Percentiles
use nearest rank over logical groups within each run (32 groups for the
smaller test, so p99 is the maximum; 128 groups for the larger test).
The following are medians of three per-run values, not individual request
latencies.

| Events | Original events/s | Batch events/s | Throughput ratio | p50 group ms old → new | p95 group ms old → new | p99 group ms old → new | Database bytes |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 512 | 672.03 | 8573.90 | 12.76x | 22.373 → 0.903 | 43.552 → 4.900 | 48.248 → 5.480 | 155648 (both) |
| 2048 | 175.91 | 3368.98 | 19.15x | 76.977 → 4.594 | 248.165 → 9.774 | 586.269 → 13.298 | 585728 (both) |

## Raw alternating comparisons

| Events | Mode | Elapsed seconds | Events/s | p50 ms | p95 ms | p99 ms | DB bytes |
|---:|---|---:|---:|---:|---:|---:|---:|
| 512 | original single | 0.761870 | 672.03 | 21.094 | 43.552 | 47.688 | 155648 |
| 512 | batch | 0.059716 | 8573.90 | 0.903 | 4.900 | 6.642 | 155648 |
| 512 | batch | 0.067829 | 7548.35 | 1.490 | 4.871 | 5.480 | 155648 |
| 512 | original single | 0.723428 | 707.74 | 22.373 | 41.087 | 48.248 | 155648 |
| 512 | original single | 0.976464 | 524.34 | 28.406 | 57.706 | 79.859 | 155648 |
| 512 | batch | 0.053020 | 9656.82 | 0.764 | 5.266 | 5.383 | 155648 |
| 2048 | original single | 11.642646 | 175.91 | 74.898 | 248.165 | 586.269 | 585728 |
| 2048 | batch | 0.611603 | 3348.58 | 4.815 | 9.873 | 13.298 | 585728 |
| 2048 | batch | 0.599502 | 3416.17 | 4.387 | 9.774 | 11.463 | 585728 |
| 2048 | original single | 13.853055 | 147.84 | 82.719 | 292.067 | 739.840 | 585728 |
| 2048 | original single | 10.619708 | 192.85 | 76.977 | 189.692 | 383.262 | 585728 |
| 2048 | batch | 0.607899 | 3368.98 | 4.594 | 9.771 | 15.174 | 585728 |

Pre-change baseline-only warmup, excluded from medians:

| Events | Elapsed seconds | Events/s | p50 ms | p95 ms | p99 ms | DB bytes |
|---:|---:|---:|---:|---:|---:|---:|
| 512 | 0.709139 | 722.00 | 18.482 | 72.627 | 80.139 | 155648 |
| 512 | 0.580636 | 881.79 | 16.619 | 30.993 | 33.354 | 155648 |
| 512 | 0.931292 | 549.77 | 22.812 | 50.496 | 143.013 | 155648 |

## Reproduction and limitations

Use the README commands to repeat both modes on the current implementation.
To reproduce the historical original single binary, use a separate disposable
checkout of the baseline commit; copy `examples/batch_bench.rs` into its
store crate, remove the batch-only branch (retain the exact inner single
loop) and replace the import `MAX_BATCH_COMMANDS` with a local constant 64.
Compile release with `--offline --locked` after the normal dependency fetch,
retain the binary while building the batch version, and alternate runs as
above. Current single mode preserves the fsync/replay-per-command shape but
is not the historical binary.

CPU/resource contention makes three-run throughput and tail statistics
illustrative, not a production capacity guarantee. Ratios include fewer
fsyncs and fewer complete validated replays, not faster model requests.
The benchmark uses one writer and prebuilt ordered commands; it does not
measure buffer-fill wait or independent clients competing for the writer
lock. Two-connection atomicity and idempotency are tested separately.
Longer logs still increase replay cost; trustworthy checkpoint and retention
are required before unbounded history. No live desktop, model or customer
workload has been tested.
