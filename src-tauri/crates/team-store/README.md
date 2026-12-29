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
  before applying a command. A newly accepted event and head update commit
  atomically; only after commit does the caller receive Applied.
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
  truncated. Compaction/checkpointing, multi-team transactions and production
  concurrency tuning are future work. SQLite's transaction model does not prove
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
and corrupt persisted records, and independently accepted results. No actual
power-loss/physical storage fault tests are claimed.
