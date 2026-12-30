# Independent app-owned conversation run lifecycle (synthetic R28)

The independent version has a read-only Rust conversation history core. This
crate is the next, separate **run lifecycle evidence** foundation: explicit
admission, observed host-start evidence, cancellation intent, uncertain
outcome and independently supplied terminal reconciliation. It is not a Pi
SDK wrapper, model executor, scheduler, live provider, production worker,
or a replacement for the existing run path. No real account, prompt,
session history, user database or arbitrary path is used.

## Actual executable and acceptance

The CLI accepts exactly `--synthetic-run-lifecycle`. It creates a fresh
private generated directory under the system temporary parent on Unix,
reserves a fresh SQLite file, runs the fixed synthetic lifecycle, closes
and actually reopens the persisted journal at uncertainty and settlement,
checks exact duplicate and blocked admission behavior, then removes only
its own fixture DB/directory and emits a structured projection. No caller
command, executable, DB path, HOME or provider data. Other arguments exit
2; non-Unix returns explicit `store_unavailable` without opening a DB. A
failure does not emit verified projection evidence.

```sh
cargo fetch --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
cargo fmt --manifest-path src-tauri/crates/session-runtime/Cargo.toml -- --check
cargo test --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
cargo build --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
PI_RUST_SESSION_RUNTIME_TEST=1 node --test lib/session-runtime-rust-rehearsal.test.mjs
```

The Node test invokes the real compiled fixed executable in Cargo's target
directory with a watchdog/byte cap, independently computes the exact
canonical Rust event hash chain from the shared v1 fixture
`tests/fixtures/session-runtime-lifecycle-v1.json`, and compares the actual
post-reopen terminal projection. It is not a second TS run scheduler.
Dependencies are locked, standalone minimum Rust 1.85 (actual local toolchain
1.101; CI validates the promised MSRV). Neither desktop Cargo graph nor
packaged binaries are changed.

## Semantics and interoperability

- V1 command envelope binds exact session/incarnation, distinct run/attempt
  IDs, transport request ID, expected committed revision and typed command.
  Admission binds only the input SHA-256, never raw prompt/model/session data.
  IDs use bounded ASCII, revision max 2048. Strict command decoder rejects
  invalid wire, duplicate/unknown fields/commands, excess bytes and invalid
  identity. Exact duplicate request is acknowledged at its original revision
  before CAS; changed envelope with same ID is conflict, not automatic retry.
- Admission is intent; no claim of execution, streaming or provider start.
  Host-start requires distinct reported evidence. Cancellation is intent,
  not termination. Late start after cancellation preserves cancel intent;
  actual completion may race cancellation and must not be falsely marked
  cancelled. Unknown outcomes keep the active run in `uncertain`; another
  admission is blocked until an explicit reconciliation with distinct
  terminal evidence. Reconciliation is only allowed from uncertainty;
  ordinary settlement is not. Completed requires observed start,
  cancelled requires cancel intent, not_started requires no observed start.
  Exact attempt identity is mandatory and stale attempt or reused run/attempt
  or evidence IDs reject. All event evidence IDs are synthetic caller-supplied
  here; they do not authenticate a host, prove external settlement or give
  execution authority. A future worker adapter must verify real receipt
  provenance, cancellation/reconciliation and model/tool execution itself.
- Projection separates active run phase, host-start observation, cancel
  intent and last terminal settlement. It never infers busy/streaming from
  loaded wrapper state and does not change the existing TS
  `lib/agent-run-state.ts` behavior. Existing TS worker/session port can
  eventually implement this versioned boundary after explicit custody and
  lifecycle migration, not run a second active scheduler beside Pi.

## Actual persistence and boundaries

- Private generated fixture only. SQLite DELETE journal, synchronous FULL,
  bounded busy timeout, expected app ID/version, exact schema, strict tables,
  regular non-hardlinked original inode check and bounded database/log/row
  dimensions. Every transaction replays all accepted canonical events,
  verifies contiguous revisions, exact request IDs, valid transitions,
  scope and domain-separated head chain against stored genesis. The chain
  starts from canonical scope and includes exact event bytes; it detects
  accidental replacement, not authentication or external anti-rollback.
  No cache hides corruption. This is not a hostile same-UID filesystem/VFS
  capability or general database opener. CLI never accepts a path.
- BEGIN IMMEDIATE serializes competing SQLite writers: exact revision CAS
  and durable duplicate semantics. Append + head/revision update in one
  transaction; any work failure requires checked rollback. Successful
  receipt only after checked commit and idle connection. Actual COMMIT
  denial and UPDATE+ROLLBACK denial after provisional INSERT tests classify
  outcome unknown, destroy that connection, and require explicit reopen
  and trusted replay. No blind retry, no definite rejection if rollback
  wasn't confirmed. Reopen's exact duplicate check can resolve uncertainty
  only on a known authorized scope/journal.
- Limits: 2,048 events, 8 KiB canonical event/command cap, 4 MiB log,
  16 MiB DB, 2s SQLite busy timeout. Full integrity replay per transaction
  is intentionally conservative and not a high-throughput benchmark.
  Not a hard disk/OS deadline, power-loss proof, cross-process lease/service
  or production secure-storage admission. Current Unix fixture path/root
  checks are not a hostile directory race sandbox. Non-Unix stays fail-closed.

The next actual runtime layer should consume real observed worker receipts
through an explicitly authorized single-owner lifecycle service, not treat
these deterministic synthetic evidence IDs as a model call or settled live run.
