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

## Explicit independent development context GET (R26)

The existing `GET /api/sessions/:id/context` can select the Rust history
path by appending `rustHistory=1` **only** when the Linux independent-dev
launcher opts in with `PI_INDEPENDENT_RUST_SESSION_HISTORY=1` and both
independent markers, dedicated root and dev/test runtime are present.
The request must target exact independent loopback origin
`http://127.0.0.1:30142`. This is not a default path for the existing UI.
Ordinary context GETs in both editions remain unchanged. Requests explicitly
selecting a disabled Rust path fail, never fall through to a different reader.
The opt-in is only forwarded by the independent dev environment builder.
Production, packaged and non-Linux runtimes are denied.

Prepare a verified **local development** build in the app launch checkout:

```sh
cargo build --offline --locked --manifest-path src-tauri/crates/session-history/Cargo.toml
# If sharing a Cargo target cache, copy (do not hardlink) its executable:
mkdir -p src-tauri/crates/session-history/target/debug
install -m 0755 "$CARGO_TARGET_DIR/debug/session-history" src-tauri/crates/session-history/target/debug/session-history
(cd src-tauri/crates/session-history/target/debug && sha256sum session-history | cut -d' ' -f1 > session-history.sha256)
PI_RUST_SESSION_HISTORY_ROUTE_TEST=1 node --test app/api/sessions/rust-history-route.test.mjs
```

Without a shared target, use an ordinary fresh single-link executable from
Cargo and stamp it (Cargo can create a hardlink to its deps output, so replace
with an ordinary copy if needed). Runtime never accepts a caller/env path,
uses the fixed checkout cwd/segments, verifies owner, nofollow links, regular
single-link executable, ELF header, file identity and SHA-256 stamp, and
executes the pinned open fd on Linux. The stamp is local integrity evidence,
not a signed build, sandbox or protection against hostile same-UID mutation.
Dev target output is excluded from Next standalone tracing/packaging.

The path resolves the existing authorized session ID and only reads ordinary
owner-controlled **persisted v3** compact JSONL underneath the independent
profile's sessions directory. No live wrapper, legacy migration, SDK manager
fallback, or write/read repair. It rejects malformed, torn, duplicate-key,
unsafe-integer, oversized (16 MiB) or linked source; descriptor identity and
source digest pin the captured bytes, including header, all branches and
opaque content. The capture is not a filesystem lock or hostile same-UID
sandbox. It does not promise a latest snapshot after capture.

The child sees only opaque IDs and settings tokens, branch graph, minimal
role/summary/extension anchor flags and per-entry/source digests. Raw prompt,
system/tool text, extension payloads, actual model names, paths, secrets,
environment, and original user content are not sent. The response must
match its scope, snapshot and issued entries; transition-time independent
TS parity validation rejects mismatch and never replaces a failed Rust page.
Only then does existing TS display conversion format the original selected
entries (including current tool/media/turn rules). No provider dispatch.

The opted-in response adds `historySource:"rust-independent-v3"` and
`historySnapshot`. An older-page request with `before` must explicitly give
that `historySnapshot`, e.g. `rustHistory=1&before=...&historySnapshot=...`.
Changed source (even inactive branch) returns 409. Invalid/unsupported source,
artifact, abort, byte/response mismatch and timeout return a fixed error with
no success page or TS fallback. Child stdin/output are bounded, no shell or
inherited env, 10s process deadline with SIGKILL and 3s bounded close wait;
no claim of hard disk/OS I/O deadlines or a confirmed reap when close is lost.
No raw stderr/exception or original history is logged by this adapter.
The actual route test uses only generated synthetic files and a locally
built pinned Rust artifact. Live/legacy history, non-Linux support, packaging
and replacement of the existing UI/history source remain separate work.

## Explicit developer history viewer (R27)

In the independent development workbench, a selected persisted conversation
with a known active leaf and no active run exposes **Rust history (developer)**
beside its existing title/context area. The button appears only for the
independent-development browser marker at the exact independent loopback
origin. Opening it is an explicit read action; it does not auto-probe, alter
the ordinary conversation/composer, or start an agent. The server still
requires the R26 explicit Linux dev opt-in and pinned artifact; disabled,
legacy or live sources are explained without a normal-history fallback.

The separate modal requests `rustHistory=1` with the selected session and
leaf, exact page size and whole-turn option. Opted-in responses include
`historySessionId` to correlate session scope along with returned leaf,
before cursor, exact snapshot and source marker. Every response is validated
before rendering the original display messages. An older request carries
the exact returned snapshot and raw oldest cursor; mismatched, duplicate,
stale or foreign evidence is refused. Recently loaded same-snapshot pages
are cached locally (at most 3, 24 MiB encoded aggregate budget) for newer
navigation without another request. A new snapshot requires explicit
reload; stale pages remain visibly prior evidence, not mixed with a changed
source. Closing the dialog, moving to another session/leaf, opening a run
or leaving the page cancels/discards the scoped request.

Existing read-only message views render the captured page without mutation,
fork, model-switch, live navigation or composer callbacks. The viewer
requests complete bounded display data (no deferred thinking/media flags
or live-detail session handle), rather than silently fetching new ordinary
history data. The independent API's raw lens/input protections remain intact.
This is a separately opted-in developer disclosure, not the default chat
history renderer, real live execution, legacy conversion or production.

The representative actual browser test uses generated synthetic v3 and
legacy files, an exclusively bound localhost fixture server and the real
context handler/verified Rust binary:

```sh
# same verified artifact preparation as above; install Chromium in CI
PI_RUST_SESSION_HISTORY_ROUTE_TEST=1 node e2e/rust-history-preview.mjs
```

It requires independent port 30142 free (never reuses an existing service),
uses an ephemeral second fixture origin to verify the browser gate, blocks
external traffic, and checks explicit first read, exact older pin,
cached navigation, stale refusal/reload, delayed old-scope discard, foreign
response rejection, legacy and disabled errors, and source bytes unchanged
apart from an explicit test append.

### Development-only display budget

The original pure Rust display_budget planner suggests presentation-only folds of older, explicitly completed known plain-text assistant units. It pins the entire source snapshot (including other branches), exact selected ancestry and policy, retains one canonical reference for every selected entry, keeps the user anchor, recent turns, and mixed/unknown/tool/approval records protected, and reports an unmet canonical-source-byte budget honestly. It neither summarizes nor changes source, hides content, reconstructs a provider context, or authorizes anything. No CLI, API, storage, model or production hook is added; any future renderer must check pending decisions independently and require explicit user fold choice.
