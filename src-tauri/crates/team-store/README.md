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

## Bounded single-owner writer actor (prototype)

`actor::Writer::create(path, genesis, capacity)` or `Writer::open` creates the
connection **inside** a dedicated owner thread. Initialization/replay must
succeed before returning a handle. One process should construct only one
writer actor per database; this API does not enforce an OS-wide exclusive
owner, and other SQLite connections remain serialized by SQLite.

- Clone `writer.client()` for producers. `try_submit(Vec<Envelope>)` attempts
  nonblocking admission (only a brief shared admission mutex, never waiting
  for queue capacity). The queue holds 1–64 batches, plus at most one in
  service. Each batch has 1–64 commands and must pass native wire validation
  before admission. No unbounded backlog or automatic coalescing.
- `AdmissionError` returns the original unadmitted batch and reason
  (invalid batch/envelope, full, closed). A successful `PendingReceipt` is
  **not** a commit. `wait()` returns ordered per-command outcomes only
  after `TeamStore::apply_batch` commits, or a store error. The owner checks
  the authoritative CAS/replay inside each transaction; competing callers
  can still get revision conflicts.
- Dropping a receipt abandons the acknowledgement, not the work. Reply
  channel loss means `ReceiptError::Unknown`, not "uncommitted". A store
  error (especially an I/O/commit fault) is not blanket proof of durable
  rollback either. Reconcile and, if instructed, retry only **exact original**
  envelopes/IDs. The actor never retries or sends external work.
- `writer.shutdown()` closes admission under the same mutex used by producers,
  then joins the owner after draining all admitted FIFO requests. Producers
  racing closure get either a receipt for admitted work or a definite closed
  response. Dropping a writer also closes/drains/joins, possibly blocking while
  SQLite and the bounded backlog finish; explicit shutdown reports owner panic.
  An abnormal thread/process crash may leave outstanding receipts unknown.
  The actor is not automatically restarted, and admission itself is not a
  durable queue. To resume, explicitly reopen the database and reconcile
  the original command IDs through the store.
- No UI, IPC, live runtime, external dispatch or user-data migration is
  connected to this prototype. Caller authentication and policy controls
  remain prerequisites for any such integration.

Example sequence (prototype only):

    let writer = Writer::open(explicit_test_path, expected_genesis, 8)?;
    let client = writer.client();
    let receipt = client.try_submit(ordered_native_envelopes)?;
    let outcomes = receipt.wait()?;
    writer.shutdown()?;

Tests cover actual SQLite reservation/backpressure, concurrent clients and
CAS, bounded admission, shutdown racing producers, draining, abandoned
acknowledgements across restart, exact duplicates, initialization errors, and
an injected SQLite head-update fault rolling back the entire batch. No power
loss, process-kill durability, or production concurrency benchmark is claimed.

## Executable owned-team rehearsal

A real, isolated CLI is available for future native harnesses to launch as a
subprocess. It is **not** an application mutation endpoint, production runtime
or generalized store writer.

    cargo run --manifest-path src-tauri/crates/team-store/Cargo.toml --offline --locked --bin owned-team-rehearsal -- --fixture
    cargo run --manifest-path src-tauri/crates/team-store/Cargo.toml --offline --locked --bin owned-team-rehearsal -- --stdin < tests/fixtures/team-events-v1.json

`--fixture` uses the compile-time shared synthetic 28-event fixture.
`--stdin` is only another transport for that same fixture: UTF-8 JSON is
limited to 64 KiB, strict event decoding preserves raw JSON keys for duplicate
detection, and the decoded input must be semantically identical to the known
fixture before any database is created. Different identities or commands,
unknown fields, malformed or oversized input fail closed. No default execution
mode, database path parameter, arbitrary user command, model/worker access,
application directory, or native mutation IPC is provided.

The runner creates a new exclusively named temporary directory (mode 0700 on
Unix) and owned SQLite file. It exercises real command JSON encode/decode,
bounded actor admission, abandoned receipt + drained shutdown + reopen +
exact duplicate reconciliation, stale revision/old incarnation/late closed
attempt rejection, ordered durable receipts for the full fixture, shutdown and
independent authoritative replay/projection. It verifies the resulting
aggregate against the fixture replay. Both modes have identical structured
stdout (one JSON object, deterministic synthetic identities only):

- Success exit 0: `schemaVersion: 1`, `ok: true`,
  `source: "synthetic-fixture"`, `appliedEvents`, `finalRevision`,
  boolean `checks` and the actual v1 `projection` from independently
  reopened SQLite. Cleanup must succeed before success output.
- Invalid usage/input exit 2, or execution/cleanup failure exit 1:
  `{"schemaVersion":1,"ok":false,"error":{"code":"..."}}`. No input,
  internal paths, SQLite error details, environment or stderr diagnostic
  are deliberately emitted. Success projection contains only the fixed
  synthetic fixture identities.

A normally completed or failed execution explicitly removes only its
runner-created temporary directory. An externally killed process or filesystem
failure may leave an owned temporary directory behind; no automatic deletion
of pre-existing directories, no live migration and no crash/power-loss
guarantee are claimed. The abandonment test deliberately drains before
restart; it does not simulate a process kill. Subprocess regression tests compare
both fixture transports and exercise input rejection, size limits, fixed error
codes, no path acceptance, and real cleanup.

## Explicit read-only snapshot prototype

`team_store::reader::inspect(&path, &expected_genesis)` returns the actual
`TeamExecutionSnapshotV1` from a new SQLite **READ_ONLY** connection, or a
sanitized, serializable snake-case `InspectError`. It requires a caller-owned
existing regular file and separately trusted expected team/incarnation/capacity.
There is no default path, migration, live data search, writer, IPC or filesystem
permission change. The synthetic rehearsal additionally compares this projection
against the expected fixture.

The reader uses a bounded deferred SQLite transaction (2s busy timeout), exact
v1 schema checks, one genesis row, the same capped full authoritative event
replay as the writer (including wire/identity/CAS/idempotency verification),
128 MiB physical file cap, and the existing 8,192-event/16 MiB logical caps.
Readers can overlap normal atomic rollback-journal commits and see only a
consistent committed prefix. They neither modify the database nor set any
on-disk PRAGMA. WAL header/mode is rejected rather than allowing SQLite's
read-only mode to create WAL sidecars; immutable mode is deliberately not used.
An unreadable/hot-journal/busy/corrupt store yields an error, not guessed empty
state. A projection is durable evidence; it is not a live process probe.

The API is not a hostile-path sandbox. Final symlinks are rejected and ordinary
path replacement during inspection is checked by device/inode on Unix
(best-effort creation time elsewhere). Callers must restrict paths to a trusted
owned directory and must not independently change journaling mode or replace
files while reading; adversarial path ABA, cross-process path substitution and
malicious filesystems are not proven safe. No UI or native command accepts paths
from users. Physical file bytes and mtime, WAL sidecar rejection, missing/wrong
identity, malformed/extra schema, corrupt revision/command ID/oversize logs,
Unix path replacement and atomic concurrent snapshots are covered in synthetic
temporary database tests.

## Bounded owned-store query capability

`team_store::query::QueryService::bind(explicit_owned_path, trusted_genesis, queue_capacity)`
opens **no writer** and gives a clonable local request/reply capability for
exactly one existing verified read-only database. Its private path and expected
capacity cannot be selected by request frames. Ordinary replacement of the file
between queries invalidates the capability (Unix device/inode, best-effort
creation time elsewhere); as with the reader, a hostile path/ABA or untrusted
directory is outside this boundary. This prototype uses an in-process Rust
channel, not a socket server, subprocess protocol, Tauri command or desktop
integration. It does not look up any real or legacy session.

Request (strict v1 JSON; one complete frame, ≤4 KiB):

```json
{"schemaVersion":1,"kind":"projection","requestId":"query-1","teamId":"fixture","incarnationId":"synthetic-inc","minimumRevision":null}
```

All fields are required; unknown/duplicate keys and unknown kinds/version,
non-integer/out-of-range revisions, and wrong team/incarnation fail admission.
The caller-assigned correlation ID is 1–64 ASCII alphanumerics or `-_.:`; do
not put secrets into it. `minimumRevision` is either null (latest committed
snapshot) or 0..8192. A lower observed revision returns
`minimum_revision_not_reached`, never a stale successful projection. The
bound is inclusive and is not a CAS mutation. This is a durable projection, not
a worker liveness probe. Concurrent reader/writer tests check atomic committed
prefixes: request admission alone does not order a read behind a queued writer;
wait for its durable receipt and request a minimum revision if needed.

`client.try_query(frame)` performs bounded nonblocking admission (queue size
1–16, plus one active reader). It returns explicit admission errors or a
`PendingQuery`. `wait()` gets a complete correlated response frame:
`{"schemaVersion":1,"requestId":"query-1","status":"ok","projection":{...}}`
or `{"schemaVersion":1,"requestId":"query-1","status":"error","error":"..."}`.
The existing strict projection decoder can validate the v1 payload. Read
errors use the reader's sanitized codes. The response encoder writes into a
bounded 1 MiB sink; an oversized projection yields `response_too_large`,
never a partial success. Admitting an invalid scope does not expose data or
raw input. Completed replies are retained by callers; caller-side concurrency
and response retention must be bounded separately when exposing an API.

Closing the owning service closes admission for every clone, drains its
accepted requests and joins the reader thread, without touching the writer.
Abandoned replies do not block or cancel the service, and disconnected
acknowledgement returns an explicit error. No automatic retry or live
dispatch is performed. Temporary SQLite tests cover true request/reply,
writer commits and minimum revision, duplicate/escaped-key malformed frames,
arbitrary path rejection, same-genesis path replacement, queue saturation
using a real SQLite lock, shutdown drains, abandoned reply, durable read-only
bytes+mtime, and atomic concurrent batch snapshots. No production transport,
latency benchmark, hostile path confinement or OS-specific deployment is
claimed.

### Independent native smoke bridge (probe-only)

The independent native smoke runner opts into the optional desktop Cargo
feature `independent-query-probe` and sets the explicit probe runtime marker
inside its isolated temporary launch tree. The Tauri command
`query_independent_team_probe({serialized})` is additionally gated by the
independent build and app identifier, exact main WebView loopback origin and
root page, probe environment and isolated smoke directory. The default stable
or normal independent build does not link the store and returns unsupported;
stable capabilities do not grant the command. No signing, packaging or
production integration is enabled by the probe.

The host admits at most one blocking probe at a time. The core helper
`native_probe::run_query_probe` creates an exclusive new private temp directory
in the smoke runtime, uses the real writer actor to commit exactly two
compiled-in synthetic events (register and admit), closes the writer, opens
the real bounded query capability and submits the caller's **read-only**
serialized frame. No caller may select a path, genesis, command or live worker.
The fixed scope is `native-probe-team` / `native-probe-incarnation`, revision
2; any other scope is rejected. The response is either
`{"status":"reply","serialized":"<complete query JSON>"}` or a bounded,
sanitized `{"status":"rejected","code":"..."}`. The existing 4 KiB request
and 1 MiB response frame bounds remain unchanged. The directory must be
removed before returning any successful receipt.

The native smoke test runs the actual WebView IPC and checks exact full
projection and correlation, minimum revision error, arbitrary path and wrong
scope rejection, oversized frame rejection, plus absence of probe directories
at the native receipt. The pure owned-store Rust tests exercise the same helper
without needing the Tauri host. Native smoke evidence is distinct from
standalone core tests; neither demonstrates production team execution.

### Fixed native command rehearsal

The same opt-in independent native smoke feature also grants a **separate**
`command_independent_team_probe` permission. Query and command probes share
one host-side single-flight limit and identical build, origin, window, marker
and private temp-tree checks. Stable/normal development does not link the
store or grant a live command. This is not a real team command API.

The command frame (≤4 KiB) requires a bounded ASCII correlation ID, version 1,
`kind:"command_rehearsal"` and **exactly two compiled-in synthetic command
envelopes**, decoded via the existing strict v1 wire codec without normalizing
nested duplicate keys. Unknown fields, altered payloads, identities, order,
arbitrary paths, extra commands and excessive frames reject *before* creating a
database. The fixture namespace differs from the read-only query fixture.

In a new owned temporary store, the real Rust actor commits the first envelope
and returns its durable Applied receipt. It admits the second and intentionally
abandons only the acknowledgement, marking that outcome unknown. Normal owner
shutdown drains; after a real reopen exact replay of both input envelopes must
return Duplicate revisions 1 and 2. Changed payload with the same command ID
and a distinct stale-CAS command must both reject. The actor shuts down and the
read-only reader validates the complete committed projection at revision 2.
The receipt includes the observed applied, initial unknown, exact duplicate
reconciliation and independent projection. No worker is launched; a normal
drain/reopen is not a crash or power-loss test. Each IPC request is a fresh
synthetic rehearsal, not a cross-request production deduplication ledger.

Standalone Rust checks the exact JSON response and rejection fixtures also
used by the real native WebView smoke. The smoke requires its separate
token-bound command receipt (still ≤1024 bytes) before the existing query
receipt, checks both against fixed expected results and verifies cleanup before
accepting either. Native smoke CI remains the evidence for actual Tauri IPC;
standalone Rust and JavaScript test harnesses do not substitute for it.

## Separate synthetic V2 roster/DAG journal

The standalone `baseline_v2_store` module is not a replacement for the V1
writer/actor. It owns a distinct PIV2 SQLite schema and requires a new,
explicit synthetic V2 plan with a separately pinned canonical SHA-256.
It supports bounded transaction batches, revision/idempotency checks and
read-only replay; every event is chained to the immutable plan digest.
A successful synthetic receipt does not authorize a real task launch.
See [the execution contract](../../../docs/team-execution-v1.md#owned-synthetic-v2-event-journal).
Use `cargo test --locked --test baseline_v2_store` for the real SQLite
synthetic fixture suite.

## Explicit owned-profile storage admission (Unix prototype)

The independent owned directory capability is separate from both the
synthetic smoke fixtures and any legacy team data. Only a trusted independent
application adapter can call `owned_storage::OwnedProfile` with its explicitly
opted-in, already existing app-owned **physical** profile root and separately
trusted profile ID. The final profile component must be
`.pi-agent-independent-development`, owned by the effective user, and not
group/world writable. No HOME discovery, legacy team search, arbitrary
client-supplied path, automatic migration or desktop IPC is provided. This
module currently fails closed on non-Unix platforms; no equivalent Windows
descriptor-safe implementation is yet claimed.

- `create(root, profile_id, opted_in)` exclusively creates a fresh private
  `owned-teams-v1` namespace beneath that profile; no existing unmarked
  directory is adopted. `open_read_only` requires an exact existing profile
  marker and cannot create teams. `open_for_create` explicitly re-admits an
  existing verified profile only for additional fresh-team creation.
- `TeamIdentity {team_id, incarnation_id}` and profile ID each require
  1–64 ASCII alphanumerics, hyphen or underscore. Team directory names use
  reversible lowercase hex of the team ID, so case-distinct IDs do not
  collapse and separators/reserved names cannot escape. A given team ID
  never gets reused for another incarnation. `create_team` exclusively
  creates its directory, writes an exact scoped v1 marker, and returns a
  fresh-write-admitted capability. A collision never overwrites or repairs
  anything. `open_team` verifies the exact marker and always returns a
  read-only capability (even when its profile can create other teams).
- Directory traversal starts at the root descriptor, rejects parent
  components, and opens every directory using `openat(O_DIRECTORY|O_NOFOLLOW)`.
  `mkdirat` and marker `openat(O_CREAT|O_EXCL|O_NOFOLLOW)` are descriptor
  relative, not client-controlled paths. Marker reads are bounded at 4 KiB,
  check regular single-link same-user private files (no symlink, FIFO or
  hardlink), parse strict versioned JSON, and pin file and directory
  device/inode evidence. Every operation checks that the current physical
  directory path resolves to the pinned descriptor and the marker still
  matches scope. Creation syncs marker and relevant parent directories;
  incomplete or malformed markers fail closed without deleting or reusing.
- `OwnedTeam::checked_directory` revalidates scope and returns a path only
  for a trusted journal adapter using a fixed filename and read-only open.
  `checked_write_directory` is available only on a fresh creation capability;
  an adapter must independently use exclusive database creation. This is a
  directory ownership admission boundary, not a general storage sandbox:
  a returned path must not be exposed to clients or used with arbitrary
  filenames. Same-user malicious replacement/ABA after path handoff is not
  covered. Existing teams cannot acquire the fresh-write capability here;
  the separate V2 adapter below supports explicitly scoped Linux resume.

Tests use only runner-created temporary profiles with synthetic IDs. They
exercise fresh creation and normal restart/read-only evidence, actual
read-only SQLite fixture inspection, distinct case IDs, unchanged legacy
sentinel and database/marker bytes, explicit opt-in, collisions including
concurrent contenders, wrong scope/invalid IDs, incomplete markers,
symlink hops and marker files, hardlinked markers, and ordinary path/marker
replacement. No real profile, power-loss recovery,
packaging, production migration or live model execution is claimed.

The existing native command rehearsal uses this capability on Unix: its
runner-owned temporary directory contains a new synthetic independent profile,
fresh admitted team and fixed database path. It validates the directory
capability before the fixture actor, then drops/reopens the profile read-only
and verifies the same team directory and denial of a write capability before
returning the unchanged command receipt. The old standalone synthetic-only
probe on non-Unix is not evidence of profile admission. The actual native
WebView smoke remains a CI gate, not a production user-home operation.

### Fixed owned V2 journal adapter (synthetic only)

`owned_v2::OwnedV2Writer::create(&OwnedProfile, trusted V2 Genesis, opted_in)`
requires explicit fresh-team admission in the independent profile and a valid
synthetic plan. It admits the V2 fixture namespace without broadening older
V1 IDs, creates a descriptor-relative immutable `v2-plan-pin.json` containing
profile/team/incarnation/plan SHA-256 and the one fixed database filename
`owned-v2.sqlite3`, reserves it exclusively via descriptor-relative
`openat(O_CREAT|O_EXCL|O_NOFOLLOW)`, and passes the original reserved handle
to the V2 journal. The adapter pins the actual DB file identity against
that exact handle. The new pin includes device/inode IDs of the owned
profile, namespace, team directory and reserved DB, so an ordinary copied
same-genesis replacement is rejected even on read-only reopen. This prevents accidental substitution of a same-genesis
database between core creation and adapter admission.

There is no default or client-controlled read-write reopen, arbitrary path,
model/worker call, production writer or migration. `OwnedV2Reader::open` requires explicit opt-in, a verified
profile capability and externally pinned full plan; checks the independently
stored plan pin and actual V2 SQLite header/schema/genesis/event replay.
`inspect_receipt` uses the same pre/post scope checks around the single
read-only SQLite replay-transaction receipt, including the full plan,
head digest, accepted events and task state without execution authorization.
Existing directories without exact evidence are never initialized/repaired.
Reader and writer retain directory, marker and database identity evidence;
ordinary replacement or links cause errors before/after snapshots or writes.
After any attempted write whose durable result cannot be established (SQL/IO
fault or changed scope), the writer is invalidated and reports
`WriteOutcomeUnknown`, not success or guaranteed rollback. Exact domain
rejections from an unchanged scope retain their actual error. No automatic
retry is performed. A new reader reopens only read-only, never acquiring a
write capability.

**Explicit clean restart (Linux local synthetic profiles only).** All Linux
fresh V2 adapter writers acquire nonblocking exclusive `flock` on the pinned
database inode before SQLite initialization. The descriptor is held until after
the connection closes; readers neither acquire nor release this lease. No
separate mutable lockfile, timeout-based ownership theft or PID reuse heuristic.
The prototype accepts known local Linux filesystem families (ext, XFS, Btrfs,
tmpfs, overlay); unknown/network filesystem types fail closed. This is
cooperative ownership for V2 adapters, not a security boundary against
arbitrary processes opening the raw SQLite path.

A trusted caller must separately use `OwnedProfile::open_for_resume` (explicit
opt-in, no new team creation) and `OwnedV2Writer::resume` with the full genesis,
independently reviewed revision and head SHA-256. Wrong scope/plan/checkpoint
is denied, and an active owner returns `writer_busy` immediately. After
acquisition the reader verifies the complete existing journal, the writer
opens the same pinned inode, and another complete snapshot must match that
checkpoint. No new event is submitted automatically. A dropped/uncertain
receipt requires explicit fresh reconciliation, not reuse of a stale head.
Any existing journal/WAL/SHM sidecar is rejected without repair/removal,
including a hot rollback journal after mid-transaction process loss; that
case needs a distinct reviewed recovery mechanism. Non-Linux resume fails
closed; existing Unix fresh-only rehearsal behavior is unchanged. A real
subprocess test holds a lease, rejects another process, commits and exits
without destructors, then proves the old checkpoint cannot reopen before
a fresh replay and exact command-ID deduplication. This does not demonstrate
power-loss recovery, network filesystem locking, or hostile ABA protection.

This deliberately uses the bundled SQLite path-based VFS under a trusted
private owned directory, not a new custom VFS or OS sandbox. The checked
fixed path is never exposed to client code; descriptor-relative pins prevent
ordinary observed path substitution from yielding false successful evidence.
A malicious same-user process performing concurrent directory replacement/ABA
between system calls, or replacing an entire valid profile between separate
process launches, is outside this prototype's confinement guarantee. No
cryptographic external anti-rollback anchor or power-loss recovery is claimed.
Non-Unix fails closed. Tests use only temporary synthetic profiles and real
SQLite transactions, including concurrent creation, atomic read snapshots,
wrong pin/scope, corrupt/missing/link/replaced DB, and explicit unknown outcome
after actual commit and path replacement.

### Independent native V2 fixed command rehearsal

The Linux native-development smoke now exercises the separate Tauri
`command_independent_team_v2_probe` command. It needs the explicit
`independent-v2-probe` Cargo feature (which depends on the existing smoke-only
query feature), its own narrow independent main-window capability and the
additional `PI_INDEPENDENT_V2_PROBE=1` marker inside the isolated smoke launch.
All previous independent build/origin/root-page/identity checks still apply,
and all V1/V2 probes share one native single-flight admission guard. Normal
independent and compatible builds remain unsupported. Non-Unix V2 storage
returns `unsupported_platform` with no path-based fallback.

A ≤4 KiB strict request identifies only the fixed synthetic fixture:
schemaVersion 2, kind `synthetic-v2-command-rehearsal`, bounded ASCII
requestId, fixtureId/teamId/incarnationId/planSha256. The scope must match
`fixture-v2-dag`; no caller path, command array, plan, other fixture or real
storage is accepted. Unknown and duplicate fields, incorrect schema/scope and
oversize frames reject without creating a database. Successful outer
response is exactly `{status:"reply",requestId,serialized}`; `serialized`
contains the existing exact compact canonical ReplayReceiptV2 JSON, never a
V1 projection or guessed receipt, and is bounded at 16 KiB. The current
fixture's canonical receipt is 4877 bytes.

Inside a fresh runner-owned temporary independent profile the actual
`OwnedV2Writer` accepts only the compiled fixed 19-step rehearsal from the
shared synthetic V2 fixture. Every Applied, Duplicate and domain rejection
is individually checked, including unchanged revision on rejection or
duplicate. No real worker, model or provider is called. The writer closes;
a new profile and V2 reader re-open read-only and produce the full journal
receipt at revision 9, with independently pinned plan/head and import and
execution authorization both false. The output must exactly match the
existing shared final receipt JSON and pass native receipt replay validation.
The temporary directory must be removed before a successful IPC response.
The fixture is a bounded deterministic rehearsal, not a cross-call
production writer, persistent command API, migration or scheduler.

The real Linux WebView smoke verifies V2 success and wrong schema/scope,
arbitrary path/commands and oversized request denials, with a separate
token-bound V2 receipt (≤16 KiB HTTP body), leaving the two V1 receipt caps
at 1024 bytes. All three receipts, clean process-group exit, released lock
and removed temporary state are required before the CI evidence helper
records the actual binary SHA-256 and native smoke receipt. Standalone
Rust checks the exact same canonical receipt from actual SQLite journal
operations; only native CI proves the Tauri IPC path.

### Bounded owned V2 writer actor (Linux local synthetic only)

`owned_v2_actor::Writer` consumes a trusted `OwnedProfile` and validated
`Genesis`, on a dedicated single owner thread. Startup returns a client only
after real create/exclusive lease or exact clean `resume` (reviewed revision
and head SHA-256) succeeds. A failed/lost startup is not evidence that no
profile/team files were created; do not auto-delete or repeat initialization.
Other Linux adapter writers are excluded by the
existing inode lease; unsupported platforms fail closed. This is the same
cooperative lease boundary, not a new production scheduler, approval authority,
raw-path API, or OS security sandbox.

- 1..=64 queue batches plus one in service; each batch 1..=64 typed envelopes.
  Typed Vec allocation is capped at 64, each string length and allocation at
  128 bytes (covers V2 maximum namespaced IDs). Admission does **not** predict
  domain success. `try_submit` returns exact unadmitted inputs on full/closed
  or malformed-size admission, never waits for new queue space and never
  retries automatically.
- One admitted batch becomes one real atomic adapter transaction. Each
  successful receipt contains actual ordered `Applied`/exact `Duplicate`
  values after commit and post-scope validation; revision CAS and domain
  rules remain authoritative. Valid domain rejection rolls back the batch.
- `wait_timeout` and disconnected acknowledgements return **Unknown**. A
  dropped receiver never cancels an accepted transaction. A terminal
  ambiguous write (including SQLite busy/IO) or invalidated scope closes
  admission; already queued, unattempted batches receive explicit
  `NotAttempted`. Distinguish that from the in-flight ambiguous transaction.
  No automatic restart or retry. Abnormal shutdown returns a terminal error.
- Normal shutdown atomically closes all cloned clients, drains admitted FIFO
  transactions, joins the owner, then releases SQLite/lease. Dropping the
  owner also joins; this may wait for the bounded backlog. A panic leaves
  unanswered admitted receipts Unknown, not proof of rollback.
- Reconciliation uses the independent pinned reader and explicit reviewed
  checkpoint; reopening does not itself submit any envelopes. Exact command
  ID deduplication remains available only in the same scope/plan/journal.

Tests with actual temporary SQLite databases cover concurrent duplicate
admissions, atomic rollback on stale revision, active lease and stale
checkpoint denial, bounded backpressure, timed-out reply with later commit,
SQLite writer-lock timeout triggering fail-closed queue drain, ordinary
path replacement and shutdown racing producers. No real user profile,
worker, model, dispatch, external side effect, production writer or IPC is
opened by this module or its tests.

### Reviewed synthetic plan preparation and leased commit

The review adapter accepts only `VerifiedReviewedPlan::verify` from exact
ingress/candidate/affirmative Ed25519 review and canonical reviewed snapshot
plus independently supplied expected pins/key. It retains a bounded Genesis
and digests, not the raw input or a user-authentication token. All
human-identity, production approval, import and execution flags remain false.
A newly signed review proving the same plan is still different evidence.

`PreparedWriter::prepare` consumes the verified proof and a trusted *existing*
fresh-create profile capability. It performs read-only verification and
returns an immutable confirmation receipt including physical profile scope
digest, team/incarnation/fixture, plan and review decision/snapshot SHA-256,
initial revision zero and queue bound. The non-Clone, non-deserializable
capability owns the original descriptor-pinned profile. Cancel/drop or
incorrect confirmation consumes it without creating any team/database.
Only `commit(self, exact_confirmation)` starts a fresh exclusive owned actor,
with zero envelopes submitted automatically. Duplicate prepares can exist;
only one can create the same team in the same pinned profile. No network
coordination or global review-ID uniqueness across different profiles.

Reviewed creation persists the exact reviewed snapshot digest inside the
same synced physical `v2-plan-pin.json` (schema 2) before opening SQLite.
Existing unreviewed schema 1 bytes are unchanged. Ordinary unreviewed read
and resume reject a reviewed marker, as does another valid signed review of
the same plan. Re-derive the exact original review for a reviewed read-only
replay and then explicit restart with independently reconciled current head
and revision. No automatic re-review, override, repair or migration.

Filesystem scope reservation/marker sync and SQLite initialization are
separate operations, not a distributed transaction. Interruption can leave
an incomplete team; creation collision or failed/lost startup is not proof
of rollback. Reopen verifies the entire pinned DB and journal, not just the
marker. An incomplete tree stays unavailable without deletion or retry.
A completed initialization/commit whose receipt was lost is recovered only
by explicit verified replay and clean lease reacquisition. This remains a
Linux-local synthetic prototype, not durable human approval, hostile
same-user defense, anti-rollback across different profiles, a production
writer, worker execution, external dispatch, source custody, or IPC.

### Windows owned storage design contract (still unsupported)

See [Windows owned storage admission design](WINDOWS-OWNED-STORAGE-DESIGN.md).
The test-only Rust contract covers a prospective local NTFS handle/ACL/
lease/SQLite evidence boundary using synthetic observations. No Win32
operations, secure VFS, Windows admission/writer, or native V2 support is
implemented by it. Continue actual Windows refusal/no-fallback until the
Windows-native negative tests and independent SQLite containment gate pass.

### V2 definite rollback versus uncertain transaction (R19)

A logical domain/CAS/limit rejection can occur **after** earlier entries in
an atomic batch were provisionally inserted. The V2 writer must explicitly
finish the transaction and verify SQLite is back in autocommit mode before
returning that exact rejection. Rust/rusqlite transaction Drop attempts a
rollback but silently ignores failure; this alone is not evidence of
rollback. Successful receipt requires an actual successful COMMIT and idle
connection. A failed COMMIT, explicitly unconfirmed rollback, or connection
still in a transaction yields `TransactionOutcomeUnknown` and discards the
SQLite connection. The owned adapter invalidates its writer, and the actor
reports Unknown for the attempted batch, closes admission, and reports
NotAttempted for queued batches it did not start. A previously invalidated
raw writer cannot read or apply another transaction. No automatic command
resubmission; use fresh pinned replay and explicit checkpoint/lease resume.

Fault injection uses a real SQLite authorization callback in unit tests
only. The pre-fix reproducer denied SQL ROLLBACK after a valid first insert
and later domain rejection: it returned a definite domain error while
autocommit was false and the connection still held a provisional row.
The regression exercises the same actual SQL fault plus COMMIT denial,
then verifies the discarded connection cannot be reused and an independent
temporary database replay finds the correct durable revision. A separate
leased actor FIFO test observes Unknown, NotAttempted, closed admission,
and explicit replay/resume with exact command-ID deduplication. No actual
disk/power-loss claim or production/native Windows enablement follows.

### Actual standalone native V2 reviewed session protocol (R20)

`owned-team-v2-session-rehearsal --synthetic-fixture` is a real standalone
Rust process for a **Linux local synthetic development fixture**. It is not
linked to the actual desktop application or model/session SDK. It accepts
only inherited stdin/stdout FIFOs or unnamed connected AF_UNIX stream
socketpairs (Node/libuv stdio), not a client path, terminal, regular file,
named/abstract/network socket, listener, real account, live worker, or
arbitrary command. Non-Linux
returns explicit unsupported; existing Windows V2 refusal is unchanged.

Run the exact subprocess tests (no model or server needed):

```sh
cargo test --offline --locked --manifest-path src-tauri/crates/team-store/Cargo.toml --bin owned-team-v2-session-rehearsal --test v2_session_rehearsal_cli
```

Protocol is newline-delimited, strict schema version 2. Every request must
have unique ASCII `requestId` (1..64), exact scope, and one declared command:

```json
{"schemaVersion":2,"requestId":"prepare-1","scope":{"fixtureId":"fixture-ingress-dag","teamId":"fixture-ingress-dag:v2-team","incarnationId":"fixture-ingress-dag:v2-inc:review-01","planSha256":"8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79","reviewedSnapshotSha256":"d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202"},"command":{"kind":"prepare"}}
```

The fixed compiled-in signed reviewed ingress is re-derived via actual
Ed25519 verification. A request cannot submit another plan, approval,
filesystem root, model, shell or worker payload.

| Command object | Actual effect |
|---|---|
| `{"kind":"prepare"}` | Create runner-owned temporary profile only (not team/DB); derive and return exact affine preparation receipt plus SHA-256. |
| `{"kind":"commit","preparationSha256":"<returned digest>"}` | Consume preparation, explicit exact confirm, durable reviewed scope pin and leased actor create; verify revision-zero pinned replay. Mismatch consumes/cancels with no team creation. |
| `{"kind":"cancel"}` | Consume prepared token, remove temporary profile; no implicit commit. |
| `{"kind":"apply","step":"admit_t1","expectedRevision":0}` | Actual V2 actor transaction. Only four fixed synthetic steps `admit_t1`, `report_t1`, `accept_t1`, `admit_t4` are allowed; exact native command IDs, actors, task/result IDs. Applied/duplicate receipts come from durable commit, dependency/revision/command conflicts from authoritative domain. No external worker execution. |
| `{"kind":"inspect"}` | Re-derive same review, pinned read-only full replay receipt and exact committed revision/head; canonical `receiptJson` contains accepted event list and task state. |
| `{"kind":"stop"}` | Close admission, drain/join actor and release lease, real replay checkpoint. |
| `{"kind":"resume","revision":3,"headSha256":"<reviewed checkpoint>"}` | Explicit exact replay/lease restart; stale revision or digest denied. Never resubmit previous commands automatically. |
| `{"kind":"shutdown"}` | Join/close owner and remove generated fixture; successful response only after cleanup. |

Replies are one JSON line with `schemaVersion`, exact validated
`requestId` (or null if not trustworthy), `status` (`reply`, `rejected`,
`unknown`), current `state` (fresh/prepared/running/stopped/cancelled/faulted/
closed/unsupported), stable `code` or null, and structured `data`. Request
IDs correlate a transport frame only; duplicate transport request IDs are
rejected, while exact **command** idempotency is checked by the journal across
distinct requests. A missing/partial/uncertain reply never establishes
rollback; no automatic retry or external dispatch.

Limits: 4 KiB request before newline, 16 KiB serialized reply including
newline, 64 frames per process, bounded actor queue of two batches with a
single synthetic command per frame, five-second input/output pipe deadline
(includes incomplete frame/peer that stops reading), six-second actor receipt
wait. These are **pipe/receipt deadlines, not a hard end-to-end actor or
SQLite/filesystem timeout**: create/startup, transaction I/O, owner drain/join
and cleanup may take longer or become stuck in OS I/O. The process does not
detach or forcibly cancel a running SQLite operation. Invalid/extra/duplicate
fields are not normalized into valid input. EOF, timeout, oversized/truncated/
frame-budget failure, output failure or shutdown request owner closure and
cleanup; evidence of success is only the actual normal completion/cleanup
reply. Output failure may leave an incomplete reply; process failure is not a
committed-result receipt. Explicit cleanup failure yields unknown, not success.
External kill, power loss or a kernel-stuck process may leave a temporary
directory; there is no automatic external-profile discovery or recovery.

The child retains a no-follow directory handle and verifies its full
device/inode identity against the current generated root before cleanup.
Observed replacement invalidates cleanup (no removal of the replacement).
This is **not** a defense against same-UID hostile ABA between identity check
and path-based removal. The parent test harness separately uses nonblocking
deadline-bounded reads/writes and a 40-second watchdog that kills and attempts
bounded reaping of its child (5-second grace). A deliberate stalled synthetic
child proves kill/reap in the normal OS case; a replaced scratch directory
test proves observed replacement refusal and preserved sentinel. The parent
test fixture destructor removes its own test root only after all spawned
children are confirmed exited/reaped: an unreaped kernel-stuck process leaves
that fixture intact. Forced kill never proves child-side cleanup or durable
transaction outcome.

Actual Linux subprocess tests drive the entire reviewed synthetic lifecycle
through OS pipes, including real admit/report/accepted events, dependency
rejection, stale CAS, exact command and transport duplicate distinction,
read-only head/state, stop and explicit resume, cancellation and confirmation
mismatch, oversize/truncation/frame budget, idle/EOF, and blocked output
termination, plus the external watchdog and observed-replacement checks. This is a development protocol slice towards native team
execution, **not** completed independent desktop runtime, real model SDK
replacement, production writer, migration, Windows admission, or a release.

### Node application-side development bridge (R21)

`lib/team-contract/native-v2-session-process.ts` is the Node-only
application contract for the actual Rust process above. It is explicitly
opt-in (`NODE_ENV=test|development`, Linux and
`PI_INDEPENDENT_V2_SESSION_BRIDGE=1`); no production route, startup hook,
renderer import, model, worker, user data, or native UI endpoint has been
enabled. No arbitrary executable/command/path is accepted: only the fixed
repository development build and its fixed SHA-256 stamp are read, no PATH
search, `CARGO_TARGET_DIR` override, shell, or fallback. Directory ancestry,
owner, permissions, regular single-link executable and ELF header are
checked; the opened no-follow FD is hashed and compared with the stamp,
then executed via inherited `/proc/self/fd/3`. The stamp is a trusted local
development build integrity check, not a signed attestation or malicious
same-user/TOCTOU defense.

To run the real Node integration gate from an isolated checkout (Linux):
```sh
cargo build --locked --offline --manifest-path src-tauri/crates/team-store/Cargo.toml --bin owned-team-v2-session-rehearsal
cd src-tauri/crates/team-store/target/debug
sha256sum owned-team-v2-session-rehearsal | cut -d' ' -f1 > owned-team-v2-session-rehearsal.sha256
cd ../../../../..
PI_INDEPENDENT_V2_SESSION_BRIDGE_TEST=1 node --test lib/team-contract/native-v2-session-process.test.mjs
```
Use the fixed repository-local debug artifact; when using a shared Cargo
target for an isolated developer build, the trusted build operator may copy
the just-built executable to that fixed location and generate the stamp
there. Never substitute a downloaded/unknown binary. Default npm tests run
the disabled gate but skip built-artifact subprocess tests unless explicitly
opted in. The opt-in gate fails if the fixed build or stamp is absent or
invalid. The test temporarily replaces only its isolated build stamp for
negative coverage and restores it unconditionally.

Node libuv stdio uses anonymous connected AF_UNIX SOCK_STREAM socketpairs
rather than FIFOs; the Rust CLI now permits only those unnamed, connected
inherited fd 0/1 streams or FIFO. Actual named, abstract, datagram, listener
and non-Unix sockets are refused, no new listener or socket path is opened.
The bridge starts one child with a private generated fixed-system-temp root
and sanitized environment (no user HOME/API credentials/LD_PRELOAD), and
single-flight, correlated strict canonical JSON request/reply. 4 KiB request,
16 KiB reply, 64-frame limit, per-frame and lifetime deadline, bounded
SIGKILL/reap on unknown/error/disposal. No recursive deletion: the private
wrapper root is removed only when exact root identity still matches, child
exit/reap is known and directory is empty. Forced kill/unknown may leave a
fixture; no automatic retry or rollback claim.

The typed handle exposes explicit prepare/commit confirmation, cancel,
fixed-allowlist apply, inspect, stop, exact-checkpoint resume, shutdown and
dispose. Before returning an application projection after mutation, it
independently derives the expected chain head from the fixed exact command
envelope, previously verified head/revision, and actual committed actor
receipt. It then makes a real read-only replay request and uses the existing
V2 replay verifier with that independent expectation. Exact duplicate and
definite domain rejection must preserve the verified head; unknown/malformed
or contradictory response invalidates the bridge. Frozen projection is
process-local issued evidence, not authenticated human approval. There is
no second mutation/scheduler or fake result. Linux real child tests cover the
complete review/admission/report/acceptance lifecycle, CAS/conflict/dedup,
restart and event projection, confirmation mismatch/cancel, disabled
production gate, fixed digest/nofollow stamp and actual idle/disposal reaping.
This is the application-side native **development** bridge; actual desktop
origin/capability registration, real model SDK and extension execution,
installer resources, Windows secure VFS, migration and production authority
remain separate unimplemented integration/acceptance boundaries.

### Native reviewed session development rehearsal

The Linux synthetic CLI now delegates to the same `native_v2_session` module
as the independent Tauri development IPC. A **separate** session preflight
and one-shot action require the independent query/V2 feature and both
existing opt-ins plus `PI_INDEPENDENT_V2_SESSION_PROBE=1`, the exact localhost
root and runner-owned temporary storage. The old probe is not a session
capability. No ordinary, packaged or non-Linux host can use this action.
The fixed actor lifecycle is signed synthetic prepare/confirmation, admit,
report, independent accept, dependency rejection, stop, stale checkpoint
rejection, exact resume, duplicate and final read-only projection, then
shutdown/cleanup before success. The three durable events yield revision 3
and a pinned canonical receipt. No client-supplied command, profile, path,
real model or worker, migration permission or production execution.
The in-process Tauri blocking actor cannot promise a hard SQLite/OS deadline;
client timeout is absence of verified evidence, not a definite rollback.
The standalone bounded process/pipe protocol remains separately available.

### Read-only event cursor

The actual synthetic session process now accepts `read_events` during
running or stopped state. The request pins `snapshotRevision`,
`snapshotHeadSha256`, `afterRevision`, `afterHeadSha256`, and `limit`
(1–8). Its page contains the exact scope, requested snapshot and starting
cursor, canonical contiguous durable events, next revision/prefix hash,
and `hasMore`. Revision zero's prefix is the pinned plan hash. The
terminal cursor may return an empty page. No mutation or model/worker call
takes place. Changed head/revision is `snapshot_changed`; an incorrect
prefix is `cursor_mismatch`; malformed requests are `invalid_cursor`.
No automatic refresh or rebasing. Stop/resume and duplicate commands
preserve the exact cursor on the same unchanged snapshot. The Node
development bridge compares canonical page bytes with its independently
verified command history before exposing read-only evidence.
Each page still performs complete trusted journal replay and validates the
chain before slicing; 8 events / 8 KiB canonical inner bytes and the
existing 16 KiB frame cap bound transport/allocation, **not** disk work
or latency. This is a real synthetic journal read, not a production event
feed or externally trusted anti-rollback proof. No new Tauri or network
endpoint and no Windows V2 enablement.

### Native closed-replay event evidence

The existing independent development session IPC now accepts the additional
fixed request kind `synthetic-v2-session-event-rehearsal`; its scope and
opt-in are unchanged, and the old kind still returns exactly the original
three-field reply. The new kind reads two actual cursor pages (2 events,
then 1 event) from the stopped owned synthetic SQLite journal, rejects a
stale snapshot and wrong prefix, confirms the empty terminal cursor, and
rechecks both pages after exact resume and duplicate command. It returns
canonical `eventPages` only alongside the independently pinned full replay,
after successful actor shutdown/cleanup and within the existing 16 KiB
outer response bound. The developer panel independently verifies each
page's exact event bytes, scope, prefix continuity and snapshot head
against the already-verified full receipt. Its next/previous controls never
invoke native IPC: they reveal previously captured, closed replay pages.
No arbitrary client cursor/path, long-lived native store, live event stream,
worker/model call, production writer or Windows V2 support.
