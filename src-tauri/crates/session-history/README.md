# Session history read projection (Rust, independent development)

This standalone MIT-licensed Rust crate is a first app-owned conversation
history read slice, not linked into Tauri, the Next server, a legacy session
store or a model runtime. It can be executed as a genuine bounded stdin ABI:

```sh
cargo fetch --locked --manifest-path src-tauri/crates/session-history/Cargo.toml
cargo test --offline --locked --manifest-path src-tauri/crates/session-history/Cargo.toml
cargo build --offline --locked --manifest-path src-tauri/crates/session-history/Cargo.toml
PI_RUST_SESSION_HISTORY_TEST=1 node --test lib/session-history-rust-parity.test.mjs
```

The Node test uses the actual compiled binary in standard Cargo
`CARGO_TARGET_DIR/debug` (or the crate's target/debug), invokes it with a fixed
argument and subprocess timeout, and compares its synthetic fixture output
with the existing real `lib/session-history-projection.ts`. There is no live
SDK call. Rust tests use the same fixture. No user session file is read.

## Wire v1

One UTF-8 JSON object on stdin, then EOF, with argument
`--history-page-v1`; no input/output path or additional arguments.

- `schemaVersion: 1`, `kind: "session-history-page"`, transport `requestId`
  (ASCII alphanumeric/underscore/dash, 1–64), `sessionId` supplied by the
  isolated caller.
- `entries`: recorded entry objects, *not* session header or JSONL file.
  Each needs nonempty bounded type/id, a timestamp string, and string/null
  parentId. Known fields used for the projection have type checks. Unknown
  entry kinds and nested extension JSON values are retained without semantic
  execution. No rewriting, provider filtering, or recovery of missing text.
- `selection`: `{"kind":"latest"}`, `{"kind":"empty"}` (explicitly empty
  regardless of entries), or `{"kind":"leaf","leafId":"..."}`.
- `tail`: integer 1–1000. Counts user/assistant, compaction and nonempty
  branch summaries, not metadata, tool results or custom entries; raw
  ceiling max(200, tail*6). `wholeTurns` optionally extends backwards to
  an actual anchor by at most 1500 entries, like the TS implementation.
- `excludeLeaf`: older-page query; requires explicit leaf selection and
  `expectedSnapshotSha256` from a prior response. Otherwise expected pin
  may be null/omitted. Stale exact snapshot fails, never rebases.
- Success is `{"status":"reply","requestId":...,"page":{...}}`. Page returns
  internal raw ancestor entries in chronological order, display entry IDs,
  selected/oldest/next-before cursor, hasMore, explicit dangling-parent gap at
  the page boundary, branch-local model and thinking level, exact snapshot
  hash, and executionAuthorized=false. The setting selection includes
  the selected leaf even when excludeLeaf is true, matching the TS API.
  Unknown requested leaf fails (stricter than silently rendering an empty
  page), known missing parent ends pagination without inventing ancestors.
- Snapshot SHA-256 = domain prefix `pi-independent-history-v1\0` followed
  by compact sorted-map JSON of [sessionId, entries]. It binds the entire
  snapshot, including inactive branches and opaque payload; it is not
  authentication, anti-rollback, custody, or authorization. The standalone
  pinned serde_json graph uses sorted maps; changing serialization features
  requires new wire version/compatibility evidence. Cursor is not a bearer
  capability and does not prove that a client previously read that page.
- Errors are bounded fixed `{"status":"rejected","requestId":null|...,"code":...}`
  with no fragment of history or parser diagnostic. Duplicate IDs, duplicate
  JSON keys (including escaped aliases in extensions), malformed structures,
  cycles in any branch, invalid UTF-8, unsafe JSON integer values for JS,
  incorrect/missing continuation pins and resource limit violations fail
  closed. A normal protocol rejection exits 0; incorrect invocation or
  stdio error exits 2. Only the caller supplies data. Clients must close
  stdin/treat transport timeouts as no confirmed response; CLI byte bounds
  are not a wall-clock/interruption guarantee.
- Limits: 4 MiB input; 16,384 entries; 256 KiB canonical entry; 2 MiB
  canonical response; no silent truncation of oversized full page. serde's
  nesting limit remains active. Graph validation is iterative across all
  entries; this is not a proven large-history throughput benchmark.

**Raw entries are internal trusted-boundary evidence**, not safe browser
payload. The old TS consumer still owns UI message normalization (tool
details/images, reasoning previews, signatures, transcript notices,
turn numbering), and provider context/branch mutations and SDK compatibility.
A future integrated read service must apply those existing presentation
rules, maintain extension compatibility and validate real authorized storage,
safety and platform behavior. No production store/worker/model, migration or
execution authority is provided here.
