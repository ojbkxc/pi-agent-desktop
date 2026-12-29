# team-store (isolated transaction prototype)

Not linked into the Tauri desktop, runtime, IPC, or existing session data. This
crate is a storage experiment: one explicit team/incarnation per SQLite file;
no default file location, migration, network, external worker dispatch, or
second live writer. Authorization, genuine host evidence and independent review
are responsibilities of a future authenticated adapter. Tests use isolated
temporary databases only.

## Invariants

- The caller supplies an explicit genesis (team ID, incarnation ID, capacity).
  Create uses a new exclusive file, never truncates an existing path; open
  requires the expected identity, application ID and schema version. On Unix
  create requests mode 0600. An interrupted initialization remains an unusable
  file for explicit operator cleanup; it is not silently reinitialized.
- The SQLite implementation uses a bundled rusqlite 0.32.1 build, FULL
  synchronous mode and an immediate write transaction. It reads the existing
  head and validates the complete accepted event log through the domain replay
  before applying a command or batch. Newly accepted events and the head
  update commit atomically; only after commit does the caller receive Applied.
- `apply_batch(Vec<Envelope>)` accepts 1–64 commands per transaction, in caller
  order. It replays bounded history once, prepares one insert statement and
  updates the head once by comparing the original revision. Every new
  command must state the revision preceding its transition; exact duplicate
  envelopes may be mixed in, including duplicates within a batch, and retain
  their original revision without advancing the head. Any later command,
  encoding, SQL, CAS or history-limit failure aborts the entire transaction.
  No partial outcomes are returned. Retry uncertain commits only with the
  exact original envelopes and command IDs. The existing single-command
  `apply` uses the same path with a single input.
- Retries use the original command envelope (including expected revision). The
  domain checks the same command ID and exact envelope, returning its original
  revision as Duplicate. Reuse with different payload is rejected. Failures
  leave no accepted event or head advance.
- Reopening validates contiguous revisions, stored command IDs against wire
  payloads and domain transitions. Missing tails, corrupt events, identity
  conflicts and oversized histories fail closed. It does not infer completion
  from reported results or transport state, nor perform any side effects on
  replay.
- Read/replay is bounded to 8192 events, 64 KiB per event and 16 MiB cumulative
  JSON payload, with capacity <= 65535. Oversized logs are rejected, not
  truncated. A batch does not relax these log limits, cache a prior replay, or
  weaken synchronous FULL. Compaction/checkpointing, multi-team transactions,
  admission scheduling and production concurrency tuning are future work. SQLite's transaction model does not prove
  resistance to arbitrary local edits producing a different valid log or
  filesystem/driver failures outside SQLite's guarantees. No encryption or
  secure export/import is implemented. Do not point this prototype at
  untrusted or live databases.

## Independent verification

Declared Rust MSRV 1.85.0. Dependency lock is separate from the desktop lock.

    cargo fetch --manifest-path src-tauri/crates/team-store/Cargo.toml --locked
    cargo test --manifest-path src-tauri/crates/team-store/Cargo.toml --offline --locked
    cargo fmt --manifest-path src-tauri/crates/team-store/Cargo.toml -- --check

The tests exercise real bundled SQLite transactions, two independent
connections with concurrent requests, crash-window rollback injected between
event append and head update, close/reopen replay, wrong identity, oversized
and corrupt persisted records, independently accepted results, mixed and
within-batch duplicate retries, concurrent atomic batches, exact concurrent
batch retries, rollback of later insert/head failures, stale revision and
payload conflict rollback, and the 8192-event boundary. No actual
power-loss/physical storage fault tests are claimed.

## Reproducible synthetic benchmark

    cargo run --release --offline --locked --manifest-path src-tauri/crates/team-store/Cargo.toml --example batch_bench -- single 512 16
    cargo run --release --offline --locked --manifest-path src-tauri/crates/team-store/Cargo.toml --example batch_bench -- batch 512 16
    cargo run --release --offline --locked --manifest-path src-tauri/crates/team-store/Cargo.toml --example batch_bench -- single 2048 16
    cargo run --release --offline --locked --manifest-path src-tauri/crates/team-store/Cargo.toml --example batch_bench -- batch 2048 16

Both modes create a fresh temporary database, use the same fixed synthetic
RegisterTask workload and FULL synchronous policy, measure the time to receive
all acknowledgements for each logical group of commands, and verify reopened
revision before reporting. File size excludes transient journals; no model,
network, scheduler, or customer data is involved. Single mode uses a
transaction per command; batch mode uses one transaction per group. A future
adapter must explicitly assemble batches; accumulating a batch may add queue
wait, and independent commands with different expected revisions cannot be
automatically coalesced. This benchmark does not measure that wait, contention
from concurrent independent writers, full desktop performance, or power loss.

See [measured results and method](BENCHMARK.md) for the historical baseline and
three alternating comparisons.
