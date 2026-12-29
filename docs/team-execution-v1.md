# Owned team execution contract (v1)

This is a read-model and migration contract for the independent desktop track,
not a new write API/scheduler. The existing built-in team engine remains the
only live writer. TS and the optional Rust wire codec decode the v1 projection; the
independent development native bridge checks its format only. It grants no authority
to execute commands, write state, or accept a task. No production mutation IPC is exposed.

## Projection

Authoritative wire shape: `lib/team-contract/worker-projection.ts`.
The version is an integer, exactly `1`; unknown enum names, missing fields,
invalid identity and duplicated attempt rows are rejected. IDs are opaque
strings, not translated names. An owned revision is a safe non-negative
integer and requires an incarnation; a legacy view has `revision: null` and
must not be used as a compare-and-swap token. The team ID must come from its
owning caller. Attempt IDs never come from display labels or a model turn ID.

A worker row associates worker, task, assignment and attempt identities;
several attempts may refer to one worker. Legacy rows with `attemptId: null`
are only assignment/roster observations, not registered attempts in the Rust
scheduler. The projection does not compute available concurrency.

Four independent axes:

| Field | States | What it establishes |
| --- | --- | --- |
| delivery | unknown, pending, sent, not_sent, uncertain | transport/admission outcome; sent need not mean executed |
| host | unknown, alive, unreachable, exited | actual host observation; lost contact is not confirmed exit |
| activity | unknown, idle, working, blocked | worker activity; an idle turn is not task completion |
| acceptance | unknown, pending, accepted, rejected | independent decision on a specific reported result |

`resultId` is an identified reported result, not a claim of success.
`reviewerId` is required for accepted/rejected, must differ from the worker,
and has to match the same attempt and result in the domain. The decoder
checks the structure and identity relationships only; it does not authenticate
the reviewer or turn reported JSON into authorization. Pending review requires
a result ID. No result is inferred from delivery, host exit or activity.

`tests/fixtures/team-execution-v1.json` is a language-neutral fixture decoded by both TS and Rust. The optional Rust wire
codec checks strict fields and identity relationships and round-trips the fixture.

The native command/event codec has a separate fixture,
`tests/fixtures/team-events-v1.json`: 28 accepted events covering all ten
command kinds, replayed through the actual Rust aggregate and structurally
round-tripped by TypeScript.
`tests/fixtures/team-event-wire-cases-v1.json` contains raw positive and
negative JSON vectors for both decoders. TS entry points are
`decodeTeamEnvelopeJson`, `decodeTeamEventJson` and their encode equivalents
in `lib/team-contract/event-wire.ts`. Use raw-text decoding at boundaries,
not a previously parsed object: JSON.parse by itself loses duplicate fields.
The decoder checks the original JSON for duplicate names (including escaped
equivalent names) and malformed surrogate strings. All levels have exact
fields, schemaVersion 1, native non-null IDs (UTF-8 byte length at most 256,
no Unicode controls or boundary whitespace/BOM), and safe nonnegative
revisions. An accepted event revision must be expectedRevision + 1, so the
command revision must be below Number.MAX_SAFE_INTEGER. The TS raw input
boundary additionally limits JSON to 64 KiB and depth 32 to bound parsing;
this is consistent with the prototype store's per-event size budget, while
bare Rust codec callers must supply their own input-size limits.

Passing either codec checks structure and static identity/revision coherence,
not whether a proposed command is authorized or an event belongs in a
particular aggregate history. In particular, static enum validation may accept
a pending delivery value or a candidate reviewer equal to the worker; only
the Rust state machine and authenticated actor/evidence boundary can accept
or reject actual transitions.

## Domain boundary, not yet a wire mutation API

The default, std-only Rust lane owns typed command/event/state transitions. The optional
wire feature encodes and decodes versioned event and command envelopes. The command
envelope concept is team identity, incarnation identity, expected revision,
command identity, and command payload. Separate transitions are required for:

- Register task, admit a task/assignment/attempt/worker.
- Record delivery receipt (sent, definitely not sent, or uncertain).
- Observe host liveness and worker activity independently.
- Report a result, then review the specific result with a distinct reviewer.
- Request cancellation and explicitly reconcile uncertain attempts.

Events record the transition actually accepted by the domain, not the caller's
intended side effect. Revision advances only on committed transitions.
Command/event serialization has a strict, bounded identity/version/revision contract.
A live permission and persistence boundary is still required before it can mutate
the current engine or schedule an external effect. Neither this projection nor an event from an
old host is permission to automatically send, retry, accept, release a slot,
or change a model. No second writer or fallback runtime.

## Legacy read-only adapter

`lib/team-contract/legacy-projection.ts` consumes structural subsets of
current engine config/plan/ticket/dispatch evidence. The config ID is the
identity authority; plan-only members require an actual ID. Ambiguous
duplicate or unresolved identities block projection rather than returning
successful empty rows. Legacy `clientRequestId` identifies a command, not a
worker execution attempt, so no attempt ID is manufactured from it.

The assignment receipt maps to delivery only when ticket ID, assignment ID
and recipient all agree. Multiple records cannot identify a current attempt.
A prepared-only intent cannot create a worker assignment in the projection.
The legacy host/lifecycle and assignment terminal status do not prove fresh
liveness or worker-reported activity. Legacy `accepted.jsonl` lacks a
task/attempt/result/reviewer binding, so it is not transferred into an
independent accepted decision. These fields remain unknown, even where the
legacy workbench displays a historical member-level acceptance.

The adapter is pure and has no file/network access; its inputs must be supplied
by an authorized reader. Corruption must not be caught by such a reader and
silently converted to valid empty data. The second slice exposes the projection with a read-only server endpoint.

### GET /api/teams/:team/execution

Use the exact team directory slug (or original name, which must match config);
the returned teamId is always the canonical slug. The route checks the same
trusted-source gate as existing team operations. It reads only that team's
config, plan and ticket/dispatch metadata; it never reads session, mailbox,
model credential or acceptance files. A legacy plan's incarnation must
match the team generation hash. Legacy data with no plan has a null
incarnation.

HTTP 200 returns the v1 projection directly; 403 means untrusted source,
404 is missing/unmatched identity, and 503 (execution_snapshot_unavailable)
means corrupt/inconsistent/oversized evidence or a concurrent read failure.
All responses are no-store. The caller should request on disclosure/manual
refresh rather than background-polling this read model. The reader bounds
individual files (4 MiB), aggregate read size (16 MiB), and the ticket
directory entry count (2048); it refuses linked metadata and rechecks
file/directory fingerprints without taking write locks. This is not a
transactional snapshot and cannot authorize mutation or free a scheduler
slot. No attempt/result is reconstructed from old files.

## Design references

Pi (`d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb`),
`packages/coding-agent/docs/rpc.md`, Run lifecycle: a low-level
`agent_end` occurs before retries, compaction, or follow-up work can settle.
Even `agent_settled` settles a session turn, not independent task acceptance.

Orca (`816325ec9236003c93ab441cb6477c73f08cd2b0`),
`src/shared/orchestration-session-workers.ts`: separate dispatch records,
agent-reported activity and a host's liveness verdict; no assumption that
contact loss means an exited worker. We use our own domain and wire names;
no reference source or private code is imported.

## Legacy migration dry-run (offline planning only)

`lib/team-contract/migration-plan.ts` assesses identity-only metadata from
an already-authorized offline reader. It does not call the live execution
endpoint, discover data on disk, create a database, emit native events,
schedule a worker, or alter either edition. No automatic migration path exists.

Input binds an independently expected team/incarnation to a v1 legacy
projection and the captured config/plan/ticket/dispatch metadata. The capture
must identify the legacy plan revision, ticket-list revision/generation and
a frozen-backup manifest digest. It also identifies the ticket-list marker
(deleted lists are blocked) and explicit lifecycle/acceptance inventory
counts. A separate offline verification declaration must match the same
capture and declare completeness, source quiescence and no pending dispatch.
The pure planner compares these fields and reprojects metadata against the
supplied read model. It does **not** hash the original backup or authenticate
the verifier; `matching-declaration` means the supplied fields match, not
that migration has been authorized.

The deterministic report is versioned v1. `blocked` has machine-readable
reason codes and no baseline. `baseline-review-required` can only list
canonical roster IDs and untouched task IDs/dependencies when the source is
a draft or review-pending plan with no parent-plan or approved/launch history, no ticket
assignments, no lifecycle/acceptance/dispatch records, a valid acyclic
identity graph, and matching offline declaration. It transfers no task
owner, prompts, model, credentials, result, permission, session, or worktree
configuration. Plan and runtime ticket IDs are independent legacy namespaces;
duplicate IDs or cross-source dependency references are blocked rather than
merging them opportunistically. Missing versions/identity, duplicate
assignment IDs, stale projection, unverified quiescence, historical or
ambiguous dispatch, corrupted input, and incomplete inventory all block.
The planner bounds inventory rows (8192) and graph edges (32768).

Execution history is always `not-migratable` on this legacy path. Old
assignment IDs and dispatch commands do not establish native attempt IDs;
old acceptance/member records do not prove independent attempt-result
acceptance; idle, unavailable, or persisted terminal states do not establish
host exit. Missing native revisions and logs cannot be replaced by plan
revisions. No fake RegisterTask/AdmitAttempt/approval events are generated.

Even a baseline-review-required report is only a proposal. The user must
explicitly approve a later offline import. That future importer must obtain
an independent frozen backup with verified digest and generation, recheck
source inactivity and identity immediately before import, select a separate
new destination, verify trial replay/backup/rollback, and never mutate the
original sessions or open a parallel active scheduler. It may construct a
new empty-domain baseline from explicitly reviewed metadata, not replay
fabricated old execution events. `importAuthorized` is always false in this
prototype.

Fixture: `tests/fixtures/legacy-migration-v1.json` (synthetic identity/task
metadata; no live user data).

### Signed staging file dry-run

The next slice provides `assessStagedMigration(options)` in
`lib/team-contract/staged-migration.ts` (server-only function, no live route or
CLI side effects). It accepts an explicit, existing, canonical absolute
`.../pi-team-migration-staging-v1` directory and a single safe bundle
directory name. No home/default source, current team/session directory,
database destination or importer is accepted. An authorized offline exporter
must prepare this isolated staging area; this function never creates it.

The staging v1 directory contains **exactly** these five files:

- `manifest.json`: `{schemaVersion:1,kind:"legacy-migration-staging-bundle",source,files}`,
  with exactly three file records `{name,byteLength,sha256}` for
  `metadata.json`, `projection.json`, and `freeze.json`.
- `manifest.sig`: 64 raw bytes, detached Ed25519 signature over the exact
  manifest bytes.
- `metadata.json`: the public metadata-only v1 planner shape (identity,
  plan/task/ticket/dispatch metadata and explicit history counts; no prompts,
  session paths, result bodies or credential fields).
- `projection.json`: the existing strict v1 legacy worker projection.
- `freeze.json`: `schemaVersion:1` plus the planner's
  `offline-frozen-backup` verification declaration (source, evidenceId,
  verifierId, completeMetadata, sourceQuiescent, noPendingDispatch).

All JSON files must be UTF-8 compact JSON.stringify output exactly, without
BOM/newline/whitespace outside the encoding. This deliberately simple staging
format rejects duplicate/escape-equivalent keys and malformed Unicode instead
of silently collapsing them. The `source` inside the manifest, freeze and
metadata contains teamId, incarnationId, planRevision, ticketRevision,
ticketGeneration, but **not** manifestSha256. The reader computes the digest
of the signed manifest bytes and injects it into the existing planner capture;
otherwise a manifest hash embedded in a file covered by that manifest would
form a circular digest.

The caller separately supplies the expected manifest SHA-256, expected source
team/incarnation, and independently obtained trusted Ed25519 public key PEM
and verifier ID. Never accept a key or trust pin merely because the bundle
itself supplied it. The key is public; no private key/password is requested.
The reader verifies the expected manifest hash, detached signature, exact
payload inventory/length/hash, signer/source binding, and signed freeze
declaration before invoking the actual pure migration planner. Missing or
mismatched signatures, freeze evidence, digest, metadata, unknown leaves or
source identity produce a blocked report with a stable reason code. Even
valid signed bytes may be blocked by the planner (e.g. unresolved activity).

Directory enumeration stops at the first unexpected entry. Only fixed names
are opened, linked directories/files and multiply linked files are rejected,
and each read is bounded (4 MiB metadata/projection, 64 KiB manifest/freeze,
64-byte signature, under 9 MiB aggregate per pass). The reader checks the
opened file handle identity, rechecks file/directory stamps and hashes at the
end, and discards changed evidence. No lockfiles or source writes are made.
This is not a filesystem transaction or proof against an adversary who
controls the operating system; do not operate on a live/mutable source.

The fixture test generates a new in-memory Ed25519 keypair over synthetic
metadata, uses a temporary isolated directory, and verifies real file-level
integrity, signature, path, size and concurrent-change checks. No actual owner
archive, account or session is read. A valid report says
`verified-against-supplied-key` and `signed-declaration`: it cannot by itself
establish the external signer trust or the historical truth of quiescence,
and `importAuthorized` remains false. Offline source re-verification, backup,
destination selection and explicit user review/confirmation are still required
before any future import.

### Synthetic baseline registration rehearsal (no native replay or import)

`lib/team-contract/baseline-rehearsal.ts` turns only a clean, verified staging
report into a **synthetic fixture** registration-input draft for human review.
The staging verifier registers successful baseline reports in a private
in-process WeakMap after its final file checks, then freezes the complete
report. The rehearsal can obtain the exact captured baseline and signer/freeze
evidence identity from this provenance. A deserialized report, copied flags,
mutable look-alike object, or signed but blocked assessment cannot establish that
provenance. It is deliberately process-local, not a cryptographic token for
transferring approval or proof of external signer authority.

The caller must explicitly specify `mode: "synthetic-fixture-only"`, a
`fixture-...` identifier, the independently pinned source team/incarnation
and manifest digest matching the verified report, and a proposed synthetic
target with initial revision 0 and capacity 1. Source identifiers must be
`<fixtureId>-source-team` and `<fixtureId>-source-inc-<token>`; target
identifiers must be `<fixtureId>:rehearsal-team` and
`<fixtureId>:rehearsal-inc:<new-token>`. They cannot equal the source
identity. No target path is accepted. Target identity freshness is only a
synthetic proposal, not an allocation or database existence check.

The draft preserves auditable source IDs and stable synthetic roster/task
mappings. Dependencies are remapped and ordered topologically; duplicate IDs,
unknown/cross-source dependencies, cycles and inventory bounds block the draft.
Only v1 `register_task` command envelopes for individually synthetic tasks are
generated. Their expected revisions start at zero and advance contiguously;
command/task IDs are unique and every dependency is registered earlier in the
proposed sequence. The existing strict TS event-wire codec checks each envelope.
This is *registration input sequence validation*, not native aggregate replay,
committed event creation, or persistence. It generates no Event, AdmitAttempt,
delivery, host, result, acceptance, launch, approval or execution data.

The current Rust RegisterTask command accepts only a task ID; worker-roster
metadata and dependency edges are **not** enforced by that command and remain
explicit unsupported-native metadata. We do not claim a complete migration
or that these drafts alone preserve all original behavior. The report exposes
these gaps, requires explicit user confirmation, and always has
`importAuthorized: false` and `executionAuthorized: false`.

`verifySyntheticBaselineRehearsal(report, request, candidate)` reconstructs
the deterministic draft from the original verified report and compares the
candidate's exact own-data shape. Missing/extra fields, altered command
revision, wrong team/incarnation, duplicated commands, unknown IDs and
fabricated replay success are rejected; the verifier never executes a
getter/serializer on candidate properties or any command. Even a valid
comparison is not consent to import. Real offline import, independent backup
verification, destination allocation, native roster/dependency support and
user approval remain separate future work.

Tests use only synthetic staging metadata and ephemeral test signatures;
`tests/fixtures/synthetic-baseline-rehearsal-v1.json` fixes the deterministic
mapping. No owner dataset, actual session/store, task launch or target file
is read or changed by the rehearsal.

#### Native parity for the synthetic registration subset

`tests/fixtures/synthetic-baseline-native-parity-v1.json` pins the synthetic
staging manifest hash, a distinct synthetic target incarnation, retained
roster/dependency metadata and the exact generated registration drafts. The
TS parity test independently signs the synthetic staging metadata, verifies
the report, derives the draft, and compares it with this fixture. It does not
claim actual native execution.

The Rust integration test `baseline_native_parity` validates this **known
fixture only** and admits its RegisterTask subset to a newly created isolated
temporary SQLite store. It compares genuine committed receipts with the draft
and persisted wire events, replays those events through the real aggregate,
reopens the store, and checks the read-only reader's projection. The expected
revision advances to three, but the native worker/attempt set is empty; the
retained roster and dependency graph are not registered or enforced by this
primitive. A fresh baseline check rejects nonempty destinations, duplicate
drafts and commands outside the registration subset. A separately reset
synthetic incarnation cannot consume the old fixture's envelopes. Byte checks
also verify that read-only inspection and attempted identity-conflicting open
do not modify the original temporary database.

This is a test-only cross-language comparison; there is no new CLI command,
production route, runtime actor change or migration/import path. The fixture
has migrationReady/importAuthorized/executionAuthorized all false. Native
task registration parity does not establish complete migration readiness.

### Synthetic-only admission boundary (v2 report, v1 event log unchanged)

The offline TS `describeSyntheticBaselineAdmission` derives an explicit v2
input from the original in-process verified staging report, never from a
caller-edited rehearsal plan. The standalone Rust
`team_store::baseline_admission::assess` validates a separate trusted synthetic
fixture ID, source manifest pin, target incarnation/genesis, complete roster
and task mapping, topological edges and exact v1 register-only command
sequence. It reads the explicit caller-owned synthetic destination through
the existing SQLite read-only verifier; a nonempty, missing, mismatched or
invalid destination cannot become a fresh-target report. The assessment is
bounded to 4 MiB input, 8,192 roster rows, and 64 registrations (one
experimental-store batch), and performs no writes or launch.

V1 has no roster registration or dependency-gated scheduling command. Any
proposed roster entry or dependency edge therefore blocks the native metadata
assessment; the original metadata is retained in the report rather than
dropping it to manufacture successful migration. Even when the supplied
metadata is empty, `registrationSubsetSupported` describes only the supplied
structural subset. The native reader has not authenticated the signed staging
bytes, proved metadata completeness or frozen the destination. Accordingly
every successful assessment has `status: blocked`, `importAuthorized: false`
and `executionAuthorized: false`; the observed empty revision is not a lease,
reservation or permission. No live path or import command is exposed.
The shared synthetic parity test exercises these conditions against actual
temporary SQLite stores, including unchanged bytes and absence of created
sidecars. This does not evolve the domain wire, migrate user data, or claim
support for roster/dependency semantics.

### Isolated V2 roster and DAG domain (synthetic fixture only)

The independent `team_domain::baseline_v2` is a new schema, **not** an
extension of V1 event bytes, replay, database, actor, or desktop runtime.
An explicitly authored `synthetic-team-plan-v2` supplies a new synthetic
team/incarnation, exactly one lead, separate worker/reviewer roles, task
owners, bounded concurrency, and full dependency edges. Legacy roster IDs
do not imply permissions or owners; the V1 migration assessment remains
blocked and does not generate such a plan. The complete validated plan is
immutable, with duplicate members/tasks/dependencies, unknown owners/edges,
cross namespaces and cycles rejected. Bounds: 256 members, 1,024 tasks,
8,192 edges/events, 1–64 concurrent admissions.

V2's domain-only `admit_task` checks lead role, pending state, ownership,
worker/capacity availability and every dependency's **accepted** result.
`report_result` requires the declared owner and a prior admission;
`accept_result` / `reject_result` require a separate declared reviewer and
that exact reported result. Reported/idle/unknown/rejected is not accepted.
A rejected result does not release dependent tasks or automatically retry.
Commands use explicit revision, actor, team/incarnation and idempotency
identity; replay requires equality between the recorded full immutable plan
and independently supplied expected plan, plus exact accepted event revisions,
not mutable metadata. Future storage must actually pin and persist that plan.

Shared fixture `synthetic-team-plan-v2.json` proves TS object-contract parity
and native Rust applied/denied/duplicate decision transitions with review,
rejection, dependency, conflict and replay assertions. TS validates decoded
objects only, never raw ambiguous JSON or running authorization. Native
roster roles and synthetic report records are a **domain simulation**, not
authenticated users, host activity, physical worker dispatch or a live
scheduler. No SQLite writer, IPC, migration, worker launcher or V1 behavior
changes. Future integration needs authenticated principals, transactional
V2 plan+event persistence, delivery/host reconciliation, and explicit user
authorization; do not migrate legacy execution state into V2 based on this
prototype.

### Owned synthetic V2 event journal

`team_store::baseline_v2_store` persists the distinct V2 aggregate in an
explicit caller-owned, isolated SQLite database. It is **not a migration**.
V2 uses its own SQLite application ID `PIV2`, user version 2, exact
`v2_genesis` / `v2_accepted_events` schema; the V1 ID/schema/event bytes are
unchanged. An application may not pass a legacy/V1 database here. Initial
creation is exclusive (no overwrite), and opening or read-only inspection
requires an externally pinned, independently validated full V2 genesis plan.

Genesis retains the exact bounded compact serde JSON plan, including roster,
roles, owner IDs, dependency edges and array order. SHA-256 of those exact
bytes is the explicit external plan pin. A domain-separated event hash chain
starts at that pin; every committed event stores its cumulative hash and the
head digest is updated with the revision in the same write transaction.
This detects isolated corruption including an otherwise valid changed
event, but is **not a signature, authentication or an external anti-rollback
anchor**. A party able to rewrite the entire database and its chain remains
outside that guarantee. Domain replay still independently checks each
command, including dependencies and exact independent acceptance.

The store uses FULL synchronization, rollback journal DELETE mode, bounded
reads and immediate write transactions. Each batch (1–64 commands) validates
exact schema, expected genesis, replay and current revision before append;
failed later commands roll back earlier inserts, and an exact duplicate
returns the original revision without creating another event. Commit must
finish before receipts return. The read-only inspector rejects missing,
nonregular, changed, WAL, wrong-format, corrupt or unavailable stores instead
of creating or repairing them. On Unix, hard-linked database files are also
rejected. The trusted caller must own the isolated root; this path-based
prototype is not hostile directory confinement. The remainder of the
file-capability integration, live actor ownership, authenticated actors,
worker delivery/host reconciliation and user migration approval are
separate work and not claimed here.

Snapshot loads replay at most 8,192 events, 64 KiB per event, 16 MiB event
payload total, 2 MiB genesis, and a 128 MiB physical DB cap. No production
performance guarantees are made. Tests use the pinned shared TS/Rust
synthetic plan fixture only and temporary SQLite files: actual committed
records/later reopens, dependency acceptance and rejection, transactional
rollback, competing connection CAS, exact retry, V1 isolation, malformed
schema/plan/log/chain, and rehashed-but-invalid events. No worker, model,
legacy user directory, production database or desktop IPC is involved.

### Synthetic V2 replay receipt contract

`baseline_v2_store::inspect_receipt` obtains one verified committed SQLite
read transaction, retaining the accepted event prefix only for this receipt
query (ordinary read/apply does not retain another copy). Versioned
`synthetic-v2-replay-receipt` v2 comprises the full immutable plan; fixture,
team, incarnation and plan SHA-256 journal scope; revision and event-chain
head SHA-256; exact accepted event records; plan-ordered task owner/state
rows and occupied slots. Reported results remain reported unless the prefix
contains the independent matching acceptance; rejection never unblocks a
dependent task. The receipt is read-only evidence and both import/execution
authorization flags are always false. It does not itself attest a profile
directory or authenticate actors: the owned-storage adapter separately
checks its profile capability, and any future transport needs that boundary.

Rust `baseline_v2_receipt::verify_receipt_json` and TS
`verifySyntheticReplayReceiptV2` require the *independently supplied* full
expected genesis plan/pin plus expected committed revision and head digest.
They check exact canonical compact JSON text (ambiguous duplicate/extra
fields and unsupported schema fail), scope, per-event representation, chain,
full V2 replay and derived state. TS uses Web Crypto and only independently
verifies evidence; it does not become a writer/scheduler. Do not take the
expected pins from the receipt being checked or interpret a matching old
head as current. A receipt has no external signature, freshness proof,
actor authentication or anti-rollback anchor.

Shared fixture `synthetic-v2-replay-receipts.json` contains exact compact
receipt bytes and separate pinned heads at revisions 0, 3 (reported but
unreviewed) and 9 (accepted/rejected/blocked). Rust tests create an isolated
SQLite journal and compare the actual committed read receipt byte-for-byte;
TS verifies the same fixed bytes, including complete plan, event chain and
derived state. Both reject a rehashed but domain-invalid dependency bypass,
wrong expected scope/head, and fabricated acceptance. Bounded 20 MiB
receipt text, at most 8,192 events, 64 KiB/event and 16 MiB accepted event
payloads. No IPC endpoint, user file access, migration, real model call or
production deployment is implemented by this contract.

### Fixed synthetic native V2 receipt consumer

The client `native-v2-probe.ts` performs exactly one explicitly requested
`command_independent_team_v2_probe` call. It requires a Tauri invoke bridge
at the exact independent root `http://127.0.0.1:30142/`: no foreign
origin, other port, subpath, query, hash, credentials or nonnative browser.
This is a frontend precheck, not capability authorization: the Rust host
must independently check its native feature, edition, isolated smoke root,
origin and explicit opt-in. A missing/denied command is not proof; there is
no V1 fallback, retry, arbitrary path/command, or auto-polling.

The only request is a bounded schema 2
`synthetic-v2-command-rehearsal` with a fresh Web Crypto UUID and the fixed
fixture/team/incarnation/plan SHA-256. Success must have exactly
`{status:"reply",requestId,serialized}`, with the current outer request ID
and a compact receipt at most 16 KiB. The complete expected plan and final
revision 9/head digest are independently pinned in the consumer, not
copied from the returned JSON. This rejects a correctly correlated but
stale revision 0/3 response, wrong scope, altered DAG/head, V1/unknown
schema, missing/replaced evidence or fabricated acceptance. The existing
TS receipt verifier recomputes the event chain and replay, no second
scheduler logic. Rejected, unsupported, malformed, missing bridge or
timeout/cancelled responses expose only a bounded status/code, never raw
IPC data or exception text. Timeout/abort discards later evidence; it does
not claim the native fixture was physically cancelled.

`selectNativeV2ReceiptView` accepts a frozen process-issued result (not a
caller-created lookalike or persisted/JSON-cloned receipt). Ready state
contains only reviewed synthetic receipt evidence and task-state counts.
This provenance marker is intentionally in-process UI hygiene, not an
external signature or permission; a dependency-injected test bridge
matching the fixture does not prove that the native binary executed.
Future UI must clear old visible evidence on new explicit requests, pass
the original result to the selector, and cancel/discard obsolete requests.
It must label this as **synthetic rehearsal**, not current live team
execution, installed capability or authorization to import/dispatch.

Contract tests exercise the fixed request/scope/correlation against the
same exact committed SQLite fixture bytes verified by Rust, nonnative and
non-root rejection, host denial, bounded malformed/oversized responses,
stale/forged receipts, false authority, process-local result provenance,
and timeout/cancellation. Actual Tauri smoke execution is separately
verified by the native lane; no production UI mount, real tasks or user
files are accessed by this consumer.

### Synthetic V2 plan candidate ingress

The new `baseline_v2_ingress` (Rust) and `baseline-v2-ingress.ts` are pure
data transformations, separate from the signed legacy staging verifier,
V1 admission and owned V2 writer. The versioned compact JSON
`synthetic-v2-plan-ingress` v2 is explicitly fixture-only. The caller
provides independent expected fixture, legacy-shaped source team/incarnation
and source revision, fresh V2 target team/incarnation/initial revision and
concurrency, and exact input SHA-256. The source/target must use the two
separate synthetic namespaces; an expected pin cannot authorize arbitrary
real IDs. The byte digest proves only equality to supplied synthetic input,
not source authenticity, quiescence, ownership or completeness.

An explicit source roster proposes lead/worker/reviewer roles; source tasks
specify owner IDs and dependency IDs and a historical `pending` or
`completed` label. No role, owner, runtime observation, acceptance, attempt
or result is inferred. Additional fields (including runtime/acceptance) and
unknown or in-flight legacy statuses fail closed. Opaque, bounded source IDs
are retained in auditable mappings and sorted by UTF-16 code units for
cross-language determinism; target members and tasks map into new V2 fixture
IDs, without loosening the V2 domain identity guard. Missing/duplicate
members/tasks/owners/dependencies and cycles are rejected by the mapping
and unchanged V2 validation. Input ≤2 MiB, at most 256 members, 1,024 tasks,
8,192 dependency edges; a malformed or mismatched input returns a blocked
report with no partial candidate.

A valid `synthetic-v2-plan-candidate` report has status
`draft-for-review`, complete immutable plan and its canonical SHA-256,
source-to-target role/owner/task/dependency mappings, differences and
explicit blockers. A legacy completion label produces a
`legacy_completion_not_transferred` difference; every proposed task is
**pending** in the fresh V2 domain (revision 0, zero occupied slots). The
source revision never becomes a native execution revision. A matching
candidate is not ready to import or execute: both authority flags are
always false and explicit approval and source/destination verification are
still required. No accepted event, command envelope, result, host evidence
or migration writer is generated.

The independent exact-candidate re-verifiers recompute from the originally
pinned input and compare canonical output bytes (≤4 MiB); edited plan,
digest, mapping, status or authority claims fail. Shared fixture
`synthetic-v2-plan-ingress.json` independently fixes input and candidate
bytes including astral/BMP source IDs, the complete plan and digest. Tests
exercise native `Team::new` with **all tasks pending**, stable plan digest
under source array reorder, missing/duplicate/cyclic edges/roles, wrong
generation, unexpected runtime fields, ambiguous JSON and bounds. This is
a synthetic preparation contract only: no real legacy metadata ingestion,
storage creation, production migration, IPC or worker launch is provided.

### Signed synthetic reviewed-plan snapshot (not execution approval)

`baseline_v2_review` and `baseline-v2-review.ts` add a pure review evidence
contract on top of the exact synthetic candidate ingress. A caller first
supplies the independently pinned ingress and complete candidate bytes
(re-derived, not trusted from a UI flag), then an explicit compact
`synthetic-v2-plan-review-decision` schema 2 statement. It contains the
fixture, full source/target scope and revisions, input/candidate/plan
SHA-256 pins, dedicated synthetic plan-reviewer/evidence/request IDs,
review revision, and exactly one decision: `approve_draft`,
`reject_draft`, or `changes_requested`. Review revision is **not** the
native execution revision. Unknown fields, guessed runtime results, and
substituted or stale decisions fail closed.

An independently supplied expected review context pins the reviewer,
evidence/request IDs, review revision, exact decision SHA-256 and raw
Ed25519 public key. Rust's ring and TS Web Crypto verify the signature
on the domain-separated bytes
`pi-team-v2-reviewed-plan-decision\0` + canonical decision JSON. The key
or expected pins must never be taken from a decision being checked. The
decision digest pin distinguishes even two valid, conflicting synthetic
signatures for the same reviewer/request/revision. This verifies a
statement **against the supplied synthetic key**, not that a real human
signed it, that the key is authorized to approve production, or that a
fresh decision is the latest unless the expected context is trusted.
The test fixture contains only an ephemeral synthetic public key and
signatures (private key discarded); it is not a trusted production key.

An affirmative correctly bound signature yields immutable
`reviewed-draft` snapshot evidence: complete candidate, candidate hash,
signed statement, statement hash, public key hash, signature and all
original migration blockers plus an explicit synthetic-review blocker.
A verified negative decision returns a blocked report with its verified
statement; missing, malformed, unauthorized-by-supplied-context or invalid
signatures return blocked without a candidate or purported reviewer
evidence. In-process TS reports are deeply frozen. Exact snapshot
re-verification re-derives the complete canonical output from the pinned
input, candidate, explicit decision and expected context, refusing any
edited evidence or authority claim. Inputs/decision/snapshot are bounded
(4 MiB candidate, 8 KiB decision, 5 MiB snapshot).

Every report, including a matched affirmative signature, explicitly has
`humanIdentityAuthenticated: false`, `productionApprovalAuthorized: false`,
`importAuthorized: false`, `executionAuthorized: false` and still requires
user confirmation. A draft's historical completion label remains a
difference; native `Team::new` is revision 0, every task pending and no
occupied slots. There is no real approval writer, event, scheduler, task
admission, legacy migration, UI self-approval or IPC. Actual production
approval would require a separately authenticated human and trusted
persisted review-session/revision authority, explicit source/destination
validation and a distinct task execution authorization boundary.

Shared `synthetic-v2-reviewed-plan.json` pins exact Rust/TS report bytes
for independently signed synthetic affirmative, negative and changes
decisions. Tests cover signature/key tampering, stale and contradictory
signed decisions, wrong scope/revisions/pins, forged control fields,
invalid candidates, modified snapshots and pending-only initialization.
Ed25519 verification uses lock-pinned ring 0.17.14 (already present in
the desktop resolver) and Web Crypto; no external signing service or
real user identity is accessed.

### Original-record synthetic migration inventory preview

A verified legacy baseline is still not a faithful V2 draft: the current
`legacy-projection.ts` uses a display-name correlation for its *read model*,
and the clean baseline retains only projected worker IDs and task/dependency
IDs. In the existing synthetic stage fixture, plan member `p-alice` and
config worker `worker-a` have the same display name, so only `worker-a`
is present in the projection, even though the plan task's original
`ownerId` is `p-alice`. A ticket's `createdBy` is not an owner or a worker
assignment. A name-only lead or an omitted plan owner also does not
establish a V2 role. None of these is safe to silently repair by name.

For the **explicit synthetic source namespace only**, the existing staged
verifier now retains a separate sanitized in-memory structural inventory
after its signature, stable file set, exact metadata, projection and clean
baseline checks. A private WeakMap ties that inventory to the original
verified report; JSON clones/lookalikes cannot establish provenance.
Other (non-fixture) staged reports keep the previous baseline-only
behavior. The inventory has original config/plan member IDs separately,
plan/ticket task IDs, original owner/dependency fields, lead claim, plan
and ticket revisions, count declarations and exact JSON pointers in the
signed `metadata.json` document. It retains the SHA-256 of every staged
payload and of the verified supplied signer's public SPKI DER. It never
retains original display names, subjects, ticket creator names, runtime
result bodies, session paths, credentials or file contents beyond these
structural fields. It identifies equal-name/different-ID, same-ID
multi-source, name-only lead, and projection-omitted records explicitly.

`migration-inventory-preview.ts` is a pure synthetic review operation over
that already verified provenance, requiring the complete expected source
capture and generation/revisions/manifest SHA-256, each payload SHA-256,
signer key SHA-256, and a separate scoped review ID/revision. No new
filesystem reads or target creation occur. The result independently
checks original task records against the legacy baseline, preserves
provenance and conflicts, hashes the exact source snapshot (proof and
inventory) and a deterministic reviewed preview body including its
review revision. A different supplied signer, foreign/stale capture,
missing/ambiguous source inventory, invalid request or oversized report
fails closed without a partial inventory. Review preview verification
re-derives exact bytes against independently supplied source snapshot and
preview SHA-256 pins; matching a previous snapshot does not prove current
source state or authorize anything.

Even a valid preview is `review-blocked`, **not** a candidate or approved
plan. It records unresolved role, reviewer, owner, identity and historical
evidence blockers. Task rows use `pending-review-only` rather than
invented acceptance, and both authority flags plus `candidateReady` are
always false. The signed count declarations are not a live runtime
verdict. No mapping based on display name, task creator or previous
completion is made. The preview does not connect V2 ingress, reviewed
plan, target journal, native IPC or migration writer.

Reference source audit (cloud read-only checkouts):

- Pi `d5c6ac0`, `packages/coding-agent/src/core/session-manager.ts`:
  versioned SessionHeader includes ID and session file location context
  (`cwd`, optional parentSession), not a migration/task identity proof;
  those fields and transcript entries are deliberately not collected here.
- Orca `816325ec`, `src/shared/orchestration-session-workers.ts`: dispatch
  state, own agent activity and host liveness are independent, contact
  loss is never presumed exit; `src/main/runtime/orchestration/db/dispatch-context/worker-report-settlement.ts`
  validates task/dispatch scope before settlement. This supports retaining
  exact origin and never claiming acceptance from migration inventory.
- Hint source was not available in the checked cloud reference directory;
  no compatibility or source-comparison claim is made for it.

The fixed `synthetic-v2-migration-inventory-preview.json` contains an
ephemeral fixture public key and signature (no saved private key) over
the known staged manifest and independently constructed expected source
and review preview bytes/pins. Tests exercise actual signed temp stage
verification, original-field provenance, name alias/duplicate/source
conflicts, missing owner and name-only lead, mismatched signer despite
identical payload bytes, changed source/review revisions, unverified report
clones and no writes. This is only a sustainable preview contract for
future independent review; it is not migration or live execution.

### Exact synthetic migration review handoff

`migration-review-handoff.ts` composes the independently verified inventory
preview, V2 candidate ingress, signed reviewed-draft snapshot and supplied
synthetic destination replay receipt. It does **not** inspect or create a
destination, approve a plan, import data or dispatch a worker. The pure
contract requires the original in-process verified staged report (not a
serialized lookalike), independently supplied preview/source digest pins,
exact source signer fingerprint and inventory review ID/revision.

An additional exact schema 2 `synthetic-v2-migration-review-handoff`
statement binds that source snapshot and preview, the entire candidate
input/candidate/plan digest tuple, actual verified V2 plan review decision
and reviewer-key digests and exact reviewed-snapshot digest, plus expected
destination team/incarnation, receipt digest, plan digest, revision and
head. The mapping review revision must equal the pinned inventory and
plan review revision; it is not an execution revision. Its independent
expected mapping-reviewer/request/evidence IDs, revision, statement SHA-256
and Ed25519 public key are supplied separately, never read from the
statement. Web Crypto verifies the signature over
`pi-team-v2-migration-review-handoff\0` plus exact canonical statement bytes.

The statement explicitly maps each original roster record by **origin,
original ID and field pointer**, not name or the projected worker ID.
A record may be preserved separately; an explicit reviewed multi-record
link is allowed only when every exact original record is included once
within one group and the new candidate matches. Candidate keys are
unique synthetic namespace IDs. The existing exact legacy lead must be
explicitly selected; a name-only lead is insufficient. A new reviewer
role must be explicitly proposed (no inferred legacy reviewer).
Each original task record appears exactly once; known plan owners must
match their exact original plan-member mapping; ticket creators and
missing owners require an explicit new worker assignment. Dependencies
are rebuilt only in the original task namespace, never a by-name or
cross-store lookup. The complete mapped ingress must byte-match the
actual candidate and its independent pins. Unsupported history and
oversized source inventories cannot be imported or reinterpreted through
these mappings; no historical results/acceptance are generated.

The supplied destination receipt must be independently pinned and
verified against the complete candidate plan at revision 0, head equal
to the plan digest, zero events/occupied slots and all tasks pending.
This proves only the supplied synthetic bytes, not that a destination is
still fresh, exists in production, is reserved, or was read by a native
host. The actual baseline reviewed-plan signature/snapshot must separately
verify. Missing, stale, contradictory, mis-scoped or edited source,
identity mapping, candidate, review or destination evidence yields a
blocked report with no candidate/handoff proof.

A passing result is **reviewed-handoff-only** and eligible only as
synthetic reviewed-draft evidence. Original source blockers remain
visible, including identity conflicts (an explicit signed mapping is
not real identity proof). Non-importable execution history, source
quiescence, live destination reservation, real human identity and
production authorization remain explicit blockers. Human authentication,
production approval, import and execution flags are always false.
The frozen handoff snapshot can be exactly re-derived and compared to
an independently supplied handoff SHA-256 without granting authority.

The fixed synthetic handoff fixture uses the prior verified signed
staging preview, independent mapping/plan review signatures with discarded
ephemeral private keys, and an explicitly supplied empty synthetic
destination receipt. Tests cover byte equality, an independently signed
link versus preservation of different same-display-name identities,
foreign/stale source/signers/revisions, omitted/duplicate IDs,
incorrect owner selection, tampered candidate/receipt/plan signatures and
snapshot claims. No real user source/destination, approval writer, IPC,
actor or production UI is reached.
