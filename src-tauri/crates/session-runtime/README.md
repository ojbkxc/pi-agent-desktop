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

## Incremental fixed synthetic transport (R29)

The original fixed executable rehearsal remains unchanged. Linux additionally
accepts exactly `--synthetic-run-transport` with inherited anonymous FIFO
or connected unnamed Unix stream socketpair stdin/stdout (including the
real Node/libuv child pipes). It refuses regular files, TTYs, named/listening
or network sockets and all extra flags/paths. Explicit `open` creates one
fresh private synthetic journal; no store is created on mere process launch.
There is no actual app/provider worker or second active scheduler.

V1 request frame:
```json
{"schemaVersion":1,"requestId":"fixture-transport-1","scope":{"sessionId":"fixture-session","incarnationId":"fixture-incarnation"},"command":{"kind":"open"}}
```

Same fixed scope for every frame; transport, envelope request, run, attempt
and evidence IDs must have the bounded ASCII `fixture-` prefix, and input is
only an SHA-256 pin. No arbitrary command payload, prompt or path. Commands:
`open`, `apply` (strict typed R28 envelope), `inspect`, `stop` (close the
synthetic journal writer, **not** a worker cancellation), `resume` (exact
revision/head), and `shutdown`. Transport request IDs are unique in that
process; durable envelope request IDs remain exact idempotency keys across
close/reopen. A reply frame carries `schemaVersion`, `requestId`, `phase`
(fresh/open/stopped/faulted/closed), `status` (reply/rejected/unknown), `code`
and `data`. Apply ACK includes actual durable receipt plus committed replay
projection; never synthesizes execution or provider success. Explicit
shutdown reports temporaryStoreRemoved only after actual cleanup.

Frames: 8 KiB input, 16 KiB output, maximum 64 requests; Linux nonblocking
poll imposes 5s per-frame read/write deadline including idle/partial input.
EOF/truncated/oversized/frame exhaustion triggers real shutdown cleanup
and failure, not a successful closure receipt. Bounded I/O is not a hard
SQLite/OS deadline. The native owner closes its writer on ambiguous commit or
post-commit projection failure, reports unknown and enters faulted state;
another apply is refused. Explicit read-only exact-scope replay is permitted
while stopped/faulted, and only an exact observed checkpoint can reopen a
writer. Actual SQLite COMMIT-denial test checks faulted replay and exact
recovery, without any automatic retry.

`lib/session-runtime-native.ts` is the Node-only explicit synthetic developer
adapter, not mounted in live routes or normal worker runtime. It requires
Linux, development/test, `PI_INDEPENDENT_SESSION_RUNTIME_BRIDGE=1` and the
fixed checkout single-link owned executable + SHA-256 stamp. It validates
no-follow file identity, mode, ELF header and actual digest from a pinned
open fd; child execs that inherited fd, sanitized env, no shell, no
caller/ambient executable path. Local stamp is not signed or a same-UID
sandbox. Bounded single flight (10s frame, 60s lifetime, 3s close wait),
canonical transport correlation, known exact accepted envelope IDs,
revision, chain and projection verification only after Rust ACK. Definite
domain rejection stays separate from unknown. On transport ambiguity it
fails closed/terminates and never claims the fixture removed or retries.
Graceful cleanup is only confirmed by actual shutdown ACK and reaped
exit zero. A force kill or kernel-stalled I/O may leave temporary state;
the adapter cannot claim cleanup in this case.

```sh
cargo build --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
# With shared CARGO_TARGET_DIR, copy the real ELF; don't use a hardlink:
mkdir -p src-tauri/crates/session-runtime/target/debug
install -m 0755 "$CARGO_TARGET_DIR/debug/session-runtime" src-tauri/crates/session-runtime/target/debug/session-runtime
(cd src-tauri/crates/session-runtime/target/debug && sha256sum session-runtime | cut -d' ' -f1 > session-runtime.sha256)
PI_RUST_SESSION_RUNTIME_TRANSPORT_TEST=1 node --test lib/session-runtime-native.test.mjs
```

If using the crate's default target, create an ordinary fresh single-link
copy of Cargo's executable rather than its hard-linked target artifact.

The actual test exercises multiple interactive commands on one persisted
journal through the real pinned process, malformed/scope/duplicate frame
refusal, stale CAS, cancel versus late host start, unknown run blocked
admission, exact stop/reopen, explicit terminal reconciliation, old-attempt
refusal, durable duplicate, EOF/oversize failure and clean closure. The
application's existing `readAgentRunActivity` vocabulary distinguishes
loaded SDK wrapper, active run and streaming. The synthetic projection
explicitly **does not** offer any of these as real booleans: developer
evidence marks admitted/host-start/cancel intent/uncertainty/settlement
separately and SDK loaded/busy/runActive/streaming as unknown (null).

Safe actual cutover still requires an authorized app-owned storage
capability/lease, real verified host and settlement receipts, one sole
writer for the selected session, explicit recovery after process loss,
worker/model/tools/extension interop, trusted identity and dispatch
boundary, Windows secure storage/transport, evolving session-history
migration with explicit authorization, and actual application UI/event
tests. Existing worker and Pi runtime remain unchanged; no real execution,
production activation or user database access is done here.

## Native provider-response step normalization

`provider_stream` is a reusable Rust IO-independent response boundary for a
future independent runtime. It currently accepts a deliberately narrow
OpenAI-compatible **chat completions** data-only SSE body: one choice index
zero, stable non-empty response ID/model, assistant role, text and
`reasoning_content`, interleaved function tool-call argument fragments,
finish reasons stop/length/tool_calls/content_filter, optional exact token
usage (one observation, optionally a post-finish usage-only chunk), and a
`[DONE]` frame. Other response formats, named/reconnecting SSE events,
multiple choices, refusals, modalities, unknown semantic fields and malformed
JSON are explicitly unsupported. No provider SDK, HTTP client, request factory,
credentials, tool executor, pricing or actual runtime scheduling is in this
module. An eventual adapter must own the selected response scope, validate
HTTP status/content type and transport, maintain real request identity, and
implement additional providers against the same normalized output types.

Call `decode_chat_completion` for a caller-owned `Read` body and synchronous
delta callback (backpressure is the caller's); or incrementally feed
`ChatCompletionStream::push` across arbitrary network chunk boundaries.
A strict data-only SSE parser handles LF/CRLF/CR, heartbeat comments,
multi-line data and split multibyte UTF-8 without loss. Limits: 4 MiB total
input, 64 KiB line, 128 KiB event, 8192 data events, 1 MiB cumulative
content, 64 KiB per tool argument, 128 content blocks. Duplicate keys at
any JSON depth and unsafe JS integer values are rejected. There is no
automatic reconnection or recovery. A first fault is sticky; owner must
stop feeding. Explicit cancellation records local cancellation/unknown remote
outcome, not verified provider cancellation. The synchronous convenience
reader polls cancellation between reads; the owner must interrupt a blocked
read and enforce its own time/idle limits. For an incremental network owner,
call `transport_failed` on a read error (even after [DONE]) and
`finish_clean_eof` only at clean body EOF.

The public `Delta` vocabulary matches the app's existing
`ClientAssistantMessageEvent` start/text/thinking/toolcall subset; the
provider-neutral `Step` separately carries actual response identity and
observed usage (no guessed cost/cache write). Usage may be present on a
partial/unknown response and is not an authoritative accounting result.
Stop or tool_use is only a form of **provider-step** terminal evidence,
not whole run/agent/task completion. Length/content_filter are explicitly
incomplete/filtered finishes. No app done/error/agent_end/agent_settled or
prompt_done is manufactured. Invalid transport, EOF before an explicit
finish + complete [DONE] frame, or data after [DONE] retain partial evidence
with unknown termination. Structured error frames preserve error category
without copying raw provider messages. All tool arguments must be valid
strict JSON objects and tool identities consistent; only a clean
tool_calls finish can emit toolcall_end, and all tool calls are validated
before any end is emitted. Even these calls are requests, not authorized
execution. On truncation/length/filter/invalid tool response, tool
fragments stay distinctly `partialToolCall` and are never executable
arguments. A later owner must separately authorize tool execution,
persist normalized events, verify attempt provenance and settlement, and
reconcile ambiguous provider or worker effects; no live route, model or
agent journal writes are enabled here.

To reproduce the native parsing/app contract path using only fixed synthetic
data (no network, filesystem path argument or user input):

```sh
cargo test --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
cargo build --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
PI_RUST_PROVIDER_STREAM_TEST=1 node --test lib/session-runtime-provider-stream.test.mjs
```

The actual subprocess reads a compiled-in SSE fixture from
`tests/fixtures/provider-step-v1.sse` in this crate, and emits a report for
both full and truncated body. The Node test feeds actual Rust deltas through
the existing app wire parser and streaming reducer: Unicode thinking/text,
final tool arguments vs display-only raw arguments, and no manufactured
agent completion. This fixed rehearsal is not exposed to stable users or
the live provider stack. Additional Rust tests split the true SSE byte
stream at all chunk sizes, verify malformed identity/JSON/limits,
interleaved tool fragments, EOF, network errors and cancellation.

## Optional native HTTP fixture transport

Enable the standalone crate feature `synthetic-http` explicitly to exercise
the response parser through real HTTP/1.1 (Hyper + Tokio) on a runner-owned
IPv4 loopback socket. The default build does not compile this transport and
does not accept its CLI flag. The feature's only exported entry is a fixed
synthetic rehearsal: it creates its own listener at `127.0.0.1:0`, keeps the
selected address private, makes one POST to `/v1/chat/completions` with a fixed
synthetic model/prompt and stream options, verifies the request at the fixture
peer, decodes the actual chunked response to the normalized SSE step and
returns synthetic deltas and step evidence. No executable path, client URL,
DNS/remote host, arbitrary header, credential, user record, TLS override,
proxy, redirect, retry, automatic reconnect or actual tool/model is accepted.
Loopback is not a same-UID isolation sandbox, so only public synthetic fixture
data is sent. The raw peer response generator is strictly a test fixture,
**not** a general HTTP parser/server.

The client uses Hyper's HTTP framing and admits only HTTP/1.1 status 200, one
`text/event-stream` content type with optional UTF-8 charset, no compressed
representation, and exactly one explicit length or chunked framing mechanism.
Declared length above 4 MiB, other transfer encodings, ambiguous/no framing,
redirects, duplicate observed framing/media headers, status other than 200,
trailers and upgrade are
refused; redirects are never followed. Hyper header count/buffer limits are
64/32 KiB; incremental parser limits still apply. No error body/header or
transport error string is returned. A clean Hyper **body** EOS is required
for parser finalization: a complete SSE [DONE] followed by an incomplete HTTP
chunked body remains unknown, as does a clean HTTP body without [DONE].
Headers-only failures expose observed status/category, not a claim that a
remote provider did no work. A provider step never settles an agent run.

Connect 1 s, handshake/headers 2 s, body idle 1 s, whole exchange 5 s; the
whole exchange deadline does not restart at heartbeat or chunk receipt.
Cancellation wakes an in-flight body/request operation via a private watch
signal and the connection driver is aborted and joined on return. Cancellation
before dispatch is distinct from cancellation after a POST may have been sent:
the latter preserves partial evidence and unknown remote outcome. The caller's
synchronous delta callback must return promptly; these asynchronous deadlines
are not a hard timeout on arbitrary callback code or a scheduler/OS stall.
No live writer or independently executing agent is introduced.

Actual fixed subprocess and direct fixture tests:

```sh
cargo fetch --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
cargo test --offline --locked --features synthetic-http --manifest-path src-tauri/crates/session-runtime/Cargo.toml provider_http
cargo run --offline --locked --features synthetic-http --manifest-path src-tauri/crates/session-runtime/Cargo.toml -- --synthetic-provider-http
```

The optional pinned transport dependencies use Hyper 1.11.0, hyper-util
0.1.20, http-body-util 0.1.4 and Tokio 1.53.1. Default domain/SQLite behavior
remains unchanged. Before a non-fixture adapter is implemented, it needs
a trusted exact-scope endpoint and credential capability, HTTPS with
certificate/hostname verification, explicit outbound/proxy policy,
credential redaction and lifecycle, provider-specific request contracts and
provider/account/model admission, actual authorized run/attempt binding,
durable settlement and recovery, transport and provider compatibility tests.
There is no plaintext fallback or live credential/API path here.

## App-owned queue custody (synthetic, not SDK migration)

The standalone `queue_custody` module sketches the app-owned admission
boundary needed by the unresolved **legacy SDK steer/follow_up** cancellation
problem (see `docs/native-legacy-queue-custody.md` in the app). Its fixed
Unix-only SQLite fixture is real durable queue custody: an ordered journal
owns the original and normalized inputs, not a text-only cache or a
reconstruction of the SDK's native queue. Inputs have a stable message ID,
mode (steer/follow_up/composer), a one-use ticket, exact session/incarnation,
owner ID/generation and revision. Both original and accepted normalized text
are pinned by UTF-8 SHA-256. Attachments retain ordered IDs, media type,
decoded byte length, content SHA-256 and bounded actual fixture bytes
(no path/URL/read); a normalization cannot silently reuse an original
attachment ID with different bytes or metadata. These are synthetic bytes,
not image validation or live content storage.

Commands are serialized at a real SQLite BEGIN IMMEDIATE boundary, with
immutable bounded canonical events, exact scope/owner/gen/revision CAS,
unique request IDs and hash-chain replay on reopening. Identical durable
request duplicates return the original effect + duplicate=true, never new
authority to deliver. Changed request reuse is conflict. Event insertion
and head update are atomic; acknowledgements follow FULL synchronous commit.
Unknown commit/rollback/path-identity failures close the owner, with no
automatic replay. Store shares the lifecycle journal's generated private
scratch, no-follow connect, metadata/identity and cleanup helpers, using a
separate isolated SQLite file/application ID, not the real runtime writer.
Schema, genesis, exact event history, chain and page bounds are checked.
This is a trusted synthetic directory, not a same-UID filesystem sandbox
or production capability against hostile rename/rollback.

* Begin records original input custody before asynchronous normalization.
  Enqueue checks the same current ticket/generation immediately before the
  actual queued transition under one transaction. A late normalization after
  Stop (global generation rollover) or Recall (target fence) cannot enqueue.
  The old original stays known-unsent/held; unadmitted late hook output is
  not assumed valid normalized content. Recall preserves all unrelated rows.
* BeginHandoff reserves a unique attempt durably **before** any future
  external effect. A nonduplicate fresh HandoffPending receipt is not yet
  remote acceptance; after restart pending is unresolved/unknown and must
  never auto replay. The fixture never calls an external SDK or worker.
  Observe is only the current pending attempt and current owner generation.
  Stopped/retired/held uncertainty requires explicit Reconcile of the exact
  attempt with a fresh evidence ID, not rewriting a stale callback into the
  replacement's current scope. A real bridge must independently authenticate
  these observations; this synthetic state machine does not authenticate an
  SDK receipt. Accepted means recipient custody, never model execution or
  run settlement. Confirmed-unsent requires affirmative known pre-effect
  custody or trusted explicit reconciliation; timeout, local failure, CAS
  refusal/duplicate and absence of input alone do not establish unsent.
* Stop/Recall hold known app-owned inputs as confirmed-unsent and unresolved
  handoffs as uncertain. Held items prevent FIFO overtaking. Explicit
  ReviewUnsent creates a fresh ticket for only known-unsent inputs;
  DiscardUnsent archives their dispatch disposition (not a physical content
  deletion) to unblock unrelated FIFO inputs. Uncertain rows require
  evidence and cannot be automatically reviewed/discarded into a retry.
* Retire compares a digest over the entire ordered custody (including
  original/normalized bytes, IDs, phases and attempt/evidence identities),
  exact scope/owner/gen/revision, then records a fresh nonreusable owner
  ID and generation atomically without clearing or reconstructing any SDK
  queue. Existing queued/normalizing inputs become held unsent; unresolved
  handoffs become held uncertain. Retirement is allowed despite held or
  unresolved input. A capability revocation remains independently required
  even if custody persistence is ambiguous; this prototype does not itself
  revoke a capability or block policy changes.

The standalone limits are 100 retained entries (including archived history),
512 events, 64 KiB per canonical command, 4 MiB total event payload, 16 KiB
text, 8 attachments each up to 4096 bytes, and 16 MiB database. These are
fixture limits, not product limits; actual history retention/compaction,
separate SDK delivery priority semantics, production storage lease,
identity/attempt and generation reconciliation, attachment ownership,
explicit review UI, and an end-to-end single writer protocol are required
before live integration. No production path/credential/user input is
accepted. The known legacy SDK late-queue bug remains unresolved: this
fixture owns its own queue admission, not the SDK's hidden native queue.

```sh
cargo test --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml queue_custody
cargo run --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml -- --synthetic-queue-custody
```

The fixed CLI creates the scratch, admits two messages, queues one, records
an unresolved handoff, retires ownership with the full custody digest,
refuses stale normalization, reopens exact scope and verifies all retained
bytes/state, then removes the generated database before acknowledging.
Non-Unix platforms explicitly refuse; no current claim of Windows storage
support. Tests use real two-connection CAS contention, stale generation,
individual Recall, exact transfer/reopen, unknown handoff/reconcile,
attachment mismatch/corrupt chain, explicit known-unsent disposition and
actual injected SQLite COMMIT failure. No model, worker, SDK call or
production migration occurs.

### Interactive fixed native queue transport (Linux only)

The standalone executable also accepts exactly
`--synthetic-queue-transport` on Linux. It uses the existing bounded
anonymous inherited FIFO/unnamed connected AF_UNIX stream framing, not a
listener, arbitrary path, URL, product writer or provider. Input frame cap
8192 bytes, reply 16384 bytes, 64 frames per child, five-second bounded
per-frame IO; SQLite/OS/callback stalls are not covered by a hard IO deadline.
The child accepts only fixed synthetic inputs and IDs. Non-Linux exits 2.
No arbitrary CLI argument, existing profile, real user data, SDK queue or
actual model is opened.

Request outer envelope:
`{schemaVersion:1,requestId,scope,command}`. Scope is exactly
`{sessionId:"fixture-session",incarnationId:"fixture-incarnation"}`.
Transport and durable request IDs are distinct, each required to begin
`fixture-` and bounded by the existing canonical ID rules. Initial owner
is `fixture-owner-1`, generation 1, revision 0. Exact queue domain envelope:
`{schemaVersion:1,scope,ownerId,generation,expectedRevision,requestId,command}`.
Operations:

* `{kind:"open"}` creates a fresh isolated scratch only once and returns
  the durable empty projection; no implicit startup/open.
* `{kind:"apply",envelope}` validates fixture and domain identity and
  calls the real SQLite journal; on reply, data is `{receipt,projection}`.
  Receipt is `{revision,duplicate,effect}`. A duplicate transports the
  original durable receipt, not new dispatch authority. Domain queue Stop
  is the apply envelope's `{kind:"stop"}`, not the outer operation.
* `{kind:"inspect"}` returns `{projection}`. Outer `{kind:"stop"}`
  closes the database writer and returns its exact projection, **not**
  external cancellation or a cleared queue. Stopped/faulted inspect opens
  a genuine read-only, NOFOLLOW SQLite connection and verifies original
  DB identity and full exact replay; bytes/mtime remain unchanged.
* `{kind:"resume",revision,headSha256,custodySha256}` requires all three
  checkpoint values from explicit replay, validates the original generated
  database inode and exact state before/after reopening. No commands may
  mutate a stopped/faulted writer until this succeeds. This is a writer
  connection stop/reopen within the child, not process-crash persistence
  of a real user profile.
* `{kind:"shutdown"}` removes the scratch after dropping the writer;
  only then does it give `{temporaryStoreRemoved:true}` and exit zero.

Reply: `{schemaVersion:1,requestId,phase,status,code,data}`; phases fresh,
open, stopped, faulted, closed. status reply / rejected / unknown.
Malformed wire uses the same strict frame and ID rejection as the existing
lifecycle transport. Domain rejection is not proof of confirmed-unsent
external effect. Unknown transaction/post-commit projection errors close
the writer. EOF, truncated/oversized frame, IO timeout and frame exhaustion
are terminal nonzero exit, not affirmative cleanup acknowledgements. Transport
ambiguity must never be retried automatically. The existing run transport is
unchanged at wire level; both use the same framing implementation.

To avoid permitting arbitrary text or images, messages are only
`fixture-message-N` for canonical N=1..8, original text
`fixture input N`, normalized text `fixture input N normalized`, exact
UTF-8 SHA-256 and a single fixed ordered attachment:
`{id:"fixture-message-N:0",mediaType:"image/png",sha256,byteLength:69,bytes}`.
The 69-byte valid synthetic 1x1 RGB PNG is pinned in Rust, base64
`iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaPgPAAIDAYAkYfWXAAAAAElFTkSuQmCC`,
SHA-256
`fdf040aaee9270aef6cf03752d51615cf6025c72081820fe0945f0c9c9cbdd9c`.
All current domain modes supported as fixture metadata. Ticket, attempt,
evidence, owner IDs must also use the bounded fixture prefix. The original
R32 one-shot queue fixture remains unchanged. This restriction applies only
to the interactive synthetic bridge, not a user content storage policy.

Raw protocol tests run real compiled Rust processes, independently derive
canonical event and custody digests, verify full replay, repeated/stale
attempts, rejected foreign/altered input, strict malformed frames,
oversize and EOF behavior. Rust tests verify real injected commit failure
closes the writer, exact read-only checkpoint recovery and full eight-entry
reply size with maximum permitted ID lengths.

```sh
cargo test --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
cargo build --offline --locked --manifest-path src-tauri/crates/session-runtime/Cargo.toml
PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST=1 node --test lib/session-runtime-queue-transport.test.mjs
```

This native contract can be exercised by a separate fixture-only SDK
adapter test, but durable synthetic acceptance and local adapter receipt are
different evidence; a current local attempt may have known late acceptance
while the durable owner rolled over. Stale receipt cannot be auto-applied
to replacement scope; explicit exact reconciliation is required. There is
no production SDK queue admission or retirement integration, no actual
worker/model execution, and no verified fix of the legacy SDK late-queue bug.

### Exact per-attempt admission proof (synthetic v1)

The optional **explicit** proof-bearing queue commands use the existing
synthetic process protocol; legacy BeginHandoff/Observe/Reconcile remain
unverified synthetic compatibility paths, not proof-bearing admission.
They cannot observe/reconcile a proven attempt. Legacy queue entries retain
exact prior JSON/custody hashes when no proof is present.

After Begin and Enqueue, calculate normalizedSha256 as SHA-256 of domain
`pi-independent-queue-normalized-v1\0` followed by canonical normalized
Input JSON (Rust field order text, textSha256, attachments; each attachment
id, mediaType, sha256, byteLength, bytes). This binds exact transformed
UTF-8 text and ordered attachment bytes/metadata, not only a content label.
Then apply the normal exact owner/generation/revision envelope with:

```json
{"kind":"begin_proven_handoff","messageId":"fixture-message-1","ticketId":"fixture-ticket-1","attemptId":"fixture-attempt-1","normalizedSha256":"<exact SHA-256>"}
```

Wrong normalized digest is a conflict before the queue transition. A new
committed receipt has effect `{kind:"handoff_proven",proof:{binding,proofSha256}}`.
The binding's canonical Rust field order is
schemaVersion, scope, ownerId, generation, revision, previousHeadSha256,
requestId, messageId, ticketId, attemptId, mode, normalizedSha256.
revision is the admission event's revision; previousHeadSha256 pins the
predecessor to avoid circular event hashing. proofSha256 is SHA-256 of
`pi-independent-queue-admission-proof-v1\0` followed by exact binding JSON.
The new event, including proof, is committed by SQLite and verified by
normal replay. The projection appends just the optional
`admissionProofSha256` to its entry, so the full proof stays in the durable
event/receipt/replay index while custody SHA binds that digest; the complete
eight-entry maximum-ID projection and full proof receipt fit the unchanged
16 KiB response cap. A repeated exact request returns the original proof
with duplicate=true: it is **historical evidence**, never a new admission
or permission to invoke anything, irrespective of current owner.

Proof-bearing observation commands
`observe_proven` and `reconcile_proven` carry messageId, ticketId,
attemptId, proofSha256, evidenceId and observation of exactly queued,
not_queued or unknown. In the fixture contract these become
`{kind:"observed_proven",observation,disposition}`:

* queued: recipient's exact queue append/custody acknowledged (accepted);
  not a model/provider/run/agent success or tool execution.
* not_queued: exact native admission did not append the input
  (confirmed_unsent); not proof that earlier SDK/extension hooks or an
  external service had no other effects. Requires an affirmative exact
  observation, not a timeout, failed promise or guessed result.
* unknown: custody may have escaped (uncertain); held until explicit
  reconciliation and no automatic retry/replay.

Ordinary observe_proven is allowed only for the pending exact original
owner/generation/ticket/attempt/proof. A stale original-owner command is
rejected, and rewriting it with new owner/gen does not make it admissible
against a held attempt. Explicit reconcile_proven uses the current owner
and revision CAS, exact persisted older binding and a fresh evidence ID
to settle a pending/held-uncertain attempt. Wrong proof/attempt,
unproven legacy observation against a proven entry, or reuse after review
are refused. Only known not_queued may be explicitly reviewed into a new
ticket/attempt; original/normalized bytes remain, prior digest is preserved
in the event history and removed from the current reviewed entry. The
receipt's observed proof ID is an integrity correlation, **not** proof of
an external receipt's authenticity or capability to execute. A future
trusted application bridge must independently bind the actual SDK receipt
to the exact prepared bytes and synchronous native queue admission, verify
current ownership and one-shot authorization, preserve late historical
receipt as distinct from current mutation authority, and only then
explicitly reconcile. No actual SDK/provider/user data or live writer is
enabled here.

The Rust fixture tests use real SQLite restart/replay, wrong normalized
digest/proof/epoch, legacy bypass denial, unique evidence/attempt/ticket,
known-unsent review, exact attachment order/bytes and maximum reply size.
The raw Node protocol test independently reconstructs the normalized SHA,
admission binding/proof SHA, event chain and custody digest across writer
stop/reopen and explicit stale reconciliation. This does not claim that
the existing SDK's native steer/follow_up race is fixed in production.

### Complete native queue inventory retirement contract (synthetic v1)

A legacy `retire` command is strictly an app-owned ledger transfer. It
does **not** establish what the SDK's native queue contains, was consumed,
or was extracted. The new explicit two-phase native-inventory retirement
requires separate complete source receipt evidence. The standalone reducer fixtures construct synthetic source receipts for
verifier tests; the production SDK does not yet expose this complete
capture/extraction API. No production
capture, deletion, authorization, or migration is enabled.

Each mapped source row is
`{queueRowId,messageId,ticketId,attemptId,proofSha256,mode,normalizedSha256}`.
The stable native queue row ID must be supplied by the eventual actual SDK
source capture; it is not fabricated from text identity. Only proven
steer/follow_up rows with matching admission binding, exact retained
normalized Input (ordered text/attachment bytes, IDs, MIME, lengths and
digests) and original host owner are accepted. The app custody SHA binds
the entire ordered app inventory, including original and normalized
content, held rows, uncertainty and proof/receipt digests. Native source
normalized SHA must be computed from actual captured bytes by the future
trusted adapter; SDK capture is not assumed to have original pre-hook
bytes. No unknown native row is treated as an empty queue.

* `observe_native_consumed {receipt}` records a separate affirmative
  source drain/consumption receipt for an exact proven accepted row,
  containing schemaVersion, scope, ownerId, generation, sourceEpoch,
  sourceRevision, evidenceId and row. A consumed mark is compactly pinned
  to SHA-256 of domain `pi-independent-native-queue-consumption-v1\0`
  and canonical receipt JSON. It does not settle provider execution.
  A source revision and epoch cannot rewind or silently change owner;
  neither row absence nor partial peek confirms consumption.
* `prepare_native_retirement {nextOwnerId,capture,captureSha256}` requires
  schemaVersion, exact scope/ownerId/generation, durableRevision,
  durableHeadSha256/custodySha256, sourceEpoch/sourceRevision/captureId;
  complete, dispatchFenced, consumerIdle must all be true;
  opaqueCount and pendingBlockerCount must be zero. Separate ordered
  steering/followUp arrays must exactly match all still-unconsumed
  proven accepted rows in their mode order. Missing, reordered, extra,
  duplicate, mismatched attachment/proof or opaque rows, stale source
  identity/revision or durable checkpoint, unresolved handoffs and
  legacy unproven accepted entries are refused. No hidden pending
  custom/next-turn/deferred/async work is assumed empty: the future
  source adapter must establish completeness and quiescence for these
  too. SHA-256 domain `pi-independent-native-queue-capture-v1\0`
  binds canonical capture JSON in declared field order. The committed
  retirement proof is SHA-256 of domain
  `pi-independent-native-queue-retirement-v1\0` followed by canonical
  JSON array [captureSha256, durableRequestId, nextOwnerId].
  This pins the whole source and app checkpoint. Its compact projection
  state is prepared; ordinary queue mutations are fenced.
* `complete_native_retirement {proofSha256,extraction,extractionSha256}`
  needs the same exact prepared capture. The extraction receipt carries
  schemaVersion, scope/ownerId/generation, sourceEpoch/captureId/captureSha256,
  previousSourceRevision, advanced sourceRevision, unique receiptId,
  complete/dispatchFenced/consumerIdle, exact extracted steering/followUp
  arrays, and zero remainingSteering/remainingFollowUp/remainingOpaque/
  remainingPendingBlockers. SHA domain
  `pi-independent-native-queue-extraction-v1\0` binds canonical receipt.
  Every extracted row must equal its full ordered captured row; recheck
  its app proof before any mutation. This is a contract for a genuinely
  atomic SDK compare-and-extract operation, not implementation of it.
  Only then does the durable owner/generation roll over, native rows
  become held_extracted (historical append followed by returned custody,
  **not** an assertion of not_queued), consumed rows stay accepted and
  explicitly marked consumed, unrelated app pending/queued inputs remain
  held with full retained bytes. Explicit review_extracted creates a
  fresh ticket only for a held extracted item; an old native proof cannot
  authorize a new attempt.
* `mark_native_retirement_unknown {proofSha256,evidenceId}` persists an
  unresolved prepared extraction (e.g. lost receipt/possible side effect),
  keeps all retained bytes and the durable mutation fence across restart,
  and denies ordinary automatic completion. Only explicit
  `reconcile_native_retirement` in current owner/revision scope with the
  same exact extraction receipt/proof may resolve it. No guessed empty
  source, automatic resend, or rollback into a live queue. An unknown
  retirement must not prevent independent capability revocation; this
  synthetic writer does not itself grant/revoke capability or stop SDK.
  There is intentionally no generic force-unlock/abort path: a future
  authenticated no-extraction receipt must be designed before supporting
  one.

Legacy and R34 proven admission histories preserve exact JSON/hash shapes
unless these new source commands are used. Compact native marks and
retirement state appear only after corresponding durable events, while
full capture/extraction receipts remain in the journal. Synthetic source
authenticity cannot follow from SHA alone: the future SDK bridge must
capture both complete per-mode queues under a real dispatch/consumer
fence, map every row, observe all relevant pending channels, authenticate
the exact extraction/drain receipts, and recover uncertainty before
claiming real native ownership. No user data, SDK call or model is touched
by these Rust retirement tests.

Actual SQLite tests include full-capture mismatch variants, explicit
consumption instead of missing row, old/partial/reordered/opaque/pending
source rejection, uncertain fence across reopen, extraction/reconciliation
and retained bytes. The raw native subprocess test independently verifies
capture, retirement proof, extraction, event and custody SHA across
read-only writer checkpoint reopen and explicit reconciliation. This is
synthetic retirement-verifier evidence, not actual SDK capture/extraction
success.

#### Actual disposable SDK source bridge verification

The test-only `lib/owned-input-custody-bridge.test.mjs` also exercises the
complete retirement protocol using the actual isolated pinned SDK/core
queue implementation with its disposable native-capture overlay (not a
synthetic source-epoch assertion and not the installed product SDK).
Existing admission-only fixtures use the prior unchanged overlay.
Run with the explicit Linux queue-transport test opt-in and the same
single-link default native artifact/SHA stamp described above:

```sh
PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST=1 node --test \
  lib/session-runtime-queue-transport.test.mjs lib/owned-input-custody-bridge.test.mjs
```

In the complete source case, exact committed Rust per-attempt proof is
checked by the actual SDK final enqueue guard; native steer/followUp append
receipts acknowledge only those queues. The actual complete two-mode
capture returns SDK-generated capture and row identities and frozen raw
text/images, with the dispatch fence and complete/idle/opaque/pending
evidence. The bridge maps those raw bytes through the existing proof
registry and independently hashes the canonical normalized Input, not a
guessed source list. It preserves the SDK-generated source epoch/revision,
capture ID and extraction receipt ID. A cancelled, copied or already used
source token cannot extract; partial/reordered source rows cannot prepare
the Rust retirement. After the exact durable prepare, actual SDK
compare-and-extract removes both native lists with all post-extraction
remaining counts independently verified, and the earlier source continues
to refuse prompt execution. The test deliberately holds the actual
extraction receipt, records unknown, closes/reopens the Rust writer
against its exact checkpoint, rejects automatic completion and an
incorrect extraction digest, then explicitly reconciles the retained actual
receipt. Extracted entries retain their exact original and normalized
UTF-8 text/PNG bytes as held_extracted; an unrelated app-owned item remains
held_unsent and requires review. No automatic replay or faux provider
invocation occurs in this source-retirement fixture.

The blocker case uses a genuinely pending asynchronous SDK input hook and
an actual unmapped native queue append; neither yields a complete source
capture or permits retirement. All retained Rust evidence is inspectable,
with no fictitious source receipt. Actual raw receipt identity/reference
checks belong to the disposable SDK and fixture adapter. The durable Rust
SHA binds the mapped exact receipt; it is not standalone authentication of
an arbitrary SDK or external source. Both underlying implementations and
the bridge are isolated development evidence, not a production integration
or proof that every SDK queue/extension path has migrated. A live durable
owner handoff/termination protocol, secure storage and source custody
capability, product review UI, and cross-platform validation remain
necessary before enabling a real user-facing native retirement path.

#### Versioned app-owned retirement mapping boundary (experimental v1)

The actual bridge now uses `lib/owned-native-queue-retirement.ts`, a
separate app-owned TypeScript adapter, instead of building successful
source mappings inside the test. Its only entry is
`createExperimentalNativeQueueRetirementV1`, gated to Linux,
`NODE_ENV=test` and explicit
`PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST=1`. It accepts only the fixed
fixture scope, bounded queue/message IDs and exact synthetic text/PNG
bytes. No SDK, credential, user profile, subprocess/writer, filesystem or
network import; no production route is mounted. The caller supplies
actual source identity, durable queue projection and committed admission
proofs. The adapter is a mapping/integrity boundary, not receipt
authentication or authorization to run a model.

It validates canonical Rust custody and admission digests; exact
scope/owner/generation/current revision/head; complete ordered per-mode
source rows mapped by proof/attempt/ticket to exact retained normalized
Input, decoding actual source PNG bytes. Only affirmative explicit
consumed source evidence represented by the durable consumed mark permits
omitting such a historical accepted item; pending/unknown/unproven accepted
or opaque source entries cannot become a complete retirement. It retains
the opaque local source token by reference and the exact canonical raw
snapshot, including actual generated capture/row identities and source
epoch/revision. No SDK state is inferred from the app's expected inventory.

After mapping the capture and before extraction, the adapter requires the
actual nonduplicate committed Rust prepare receipt, canonical command and
request ID, recomputed event head, same full custody projection and
retirement proof. `claimExtraction` is a one-shot local guard; the caller
must separately invoke the real synchronous compare/extract with the same
source/token, which owns the actual lease. A valid raw extraction response
is mapped once into its exact Rust completion command with the actual
source receipt ID/revision, both complete ordered raw arrays and all zero
post-extract remaining counts. Wrong source/token and stale projection,
duplicate prepare/claim/receipt, malformed identity, byte/payload mismatch
or partial/reordered source are rejected. After a possibly destructive
extraction, invalid authentic receipt/checkpoint leaves the adapter
uncertain, not retryable. Explicit `reconcileAfterUnknown` requires the
same retained actual valid extraction receipt and exact current durable
unknown event, nonduplicate receipt, original prepare proof and recomputed
head; it returns a single reviewed reconciliation command, never a
replacement source lease or automatic resend.

Actual SDK/Rust bridge tests execute this same adapter, including
missing-opt-in/production refusal, stale or foreign source/copy/duplicate
claim, actual complete capture/extraction and lost-acknowledgement
reconciliation, real unmapped/pending source blockers, and deliberate
corruption of an app-side receipt copy after a real extraction. That
last case retains exact original/normalized bytes and an unresolved
durable fence across writer reopen; even receiving the old valid source
receipt later does not silently remap or unlock the uncertain adapter.
Native source drain/recall receipts have distinct semantics from
retirement and provider completion; a missing native row is never
interpreted as consumption. This remains isolated synthetic development
evidence, no SDK production migration or browser/app route enabled.

### Native row-removal receipts (synthetic v1)

The same app-owned adapter exposes a separate explicitly enabled one-shot
removal mapping. It validates the complete quiescent source removal ledger,
exact fixture identity/bytes/proof and chronological source revisions. A
single bounded `observe_native_removals` journal event atomically validates
and commits all observed rows, including several rows from one native
all-mode dequeue revision. Every native row and receipt ID is unique and
source revisions must advance beyond the journal's accepted source pin.
A malformed row rejects the entire batch. The canonical removal digest is
persisted with each changed row, including after writer stop/reopen. Exact
request replay is historical duplicate evidence, not permission to retry.

* `dequeued_for_delivery` proves native loop removal only: accepted with
  consumed mark, **not** model execution, delivery success or tool settlement.
* `recalled` additionally requires the app adapter's explicit selected source
  capture reference and matching direct compare-recall receipt. It returns
  custody as held/extracted with a distinct recalled mark; only explicit
  review may issue a new ticket. The unselected native rows remain untouched.
* `legacy_cleared` is held uncertain with a distinct legacy-clear mark. A later
  original enqueue receipt cannot rewrite it as not queued or enable resend.

The current JS mapper accepts the first complete ledger of up to eight
fixture rows; it refuses previously committed/unknown history rather than
silently dropping entries. An incremental durable source cursor, explicit
recovery of a lost/corrupt recall receipt, and production admission are
future work. If source recall occurs before a lost or rejected durable
commit, the historical accepted row is retained; absence never authorizes
automatic replay or inventory retirement. Source capture/receipt mapping
is not SDK authenticity or a cross-process transaction. The real synthetic
SDK loop callbacks (one/all) and exact compare-recall + clear are exercised
against the real Rust subprocess and SQLite, with zero provider calls.

### Durable incremental source ledger (synthetic v1)

The alternative explicit `observe_native_removal_ledger` command supplies
the complete bounded source ledger, the exact previous durable cursor (or
null on first admission), and each original receipt timestamp in addition to
the exact mapped removal row. Its projection includes an optional
`nativeRemovalCursor` with owner, source epoch, observed source revision,
count, and canonical SHA256 commitment of all prior receipt rows. The
cursor is reconstructed by actual journal replay. An atomic transaction
compares the complete old prefix before applying any new suffix. Historical
rows may refer to already reviewed tickets; their old proof is used only
for prefix integrity and never grants current execution. New rows must
match current accepted ticket/attempt/normalized bytes and advance beyond
the observed source revision. A truncated, reordered, mutated, stale,
duplicate, foreign or incomplete ledger fails closed. An active cursor
cannot be bypassed with the legacy single-batch removal/consume commands.
Old one-shot events retain their wire format; they are not silently
upgraded into a cursor. A new owner must establish a new source epoch.

Recall suffixes additionally carry the exact observed capture ID, recall
ID, revision transition, ordered selected row IDs, and optional explicit
review ID. The app mapper matches these against the actual local capture
reference and compare-recall result. A corrupted app-side reply or lost
durable acknowledgement does not repeat native extraction. Only one
explicit recovery mapping using retained actual recall evidence and an
unchanged authoritative pre-commit journal readback is admitted; any
already-committed or changed checkpoint is rejected and must be inspected.
The reviewed recovery ID is stored in the committed event. No receipt
authenticity across processes is implied: a live source or lost whole
process/receipt cannot be recovered from absence. The fixture still bounds
the full ledger to eight rows, with no implicit truncation/compaction.
There is no real account/provider or live user storage admission.

### Bounded rolling removal prefix (synthetic v1)

The rolling ledger extends, rather than replaces, the previous complete
ledger command. A rolling cursor adds `algorithm: rolling_sha256_v1` to
its existing owner/source epoch/count/observed-revision/prefix format. The
seed is domain-separated SHA256 over the canonical scope, owner and source
epoch; each step hashes the previous digest and exact canonical receipt
row (including the original timestamp). The app mapper independently
recomputes the complete actual source prefix and validates historical proof
bytes locally. Only the new suffix (one to eight rows, without splitting
an actual same-revision native removal group) is submitted to the Rust
writer, with the exact previous committed cursor. A legacy complete-ledger
cursor (algorithm absent) can transition once, only with the full original
legacy prefix witness whose SHA256 exactly matches the previously committed
cursor. The new rolling digest is reconstructed from that witness before
appending new rows. A missing, altered or extra migration witness is denied.
Old full-ledger events reproduce the same bytes and cannot bypass a rolling
cursor. Historical duplicate request receipts never repeat native removal.

This is a bounded scale slice, not unbounded history or compaction: up to
32 complete synthetic source receipt rows (8 new per observation); more
than 8 newly observed rows in a single observation must be held for a
future explicit larger-batch protocol, never truncated. The fixed queue
fixture accepts only its generated messages 1..32 and exact text/PNG
bytes. Its queue-only subprocess has 192 total request frames, 8 KiB
per request and 64 KiB maximum reply to fit retained projections. The
ordinary run transport keeps its original 64-frame/16-KiB-reply limits.
No production endpoint, storage or user/provider data is enabled.

### Verified in-memory replay prefix (synthetic queue writer)

Every transaction still checks format, exact schema/genesis scope/owner,
event count, byte bounds and stored head. The private writer can retain
the last completely verified domain state together with the exact raw
SQLite row values (revision, request ID, canonical payload bytes, stored
event hash). Every subsequent transaction scans **all** raw event rows and
compares the entire known prefix byte-for-byte. Only a valid appended
suffix needs canonical parsing, hash-chain verification and deterministic
reduction again. The in-memory prefix is bounded by the existing
512-event/4-MiB payload limits (plus bounded IDs/heads and parsed state);
there is no new database checkpoint, format, table or startup trust.
A modified or truncated prefix, inconsistent genesis/head or corruption
fails closed. Any transaction error discards the taken cache; unknown
commit or identity failure closes the owner. A reopened writer and the
stopped/faulted read-only query both fully replay the journal. This is not
a filesystem-integrity sandbox or protection against arbitrary same-UID
raw disk writes outside SQLite's consistency protocol.

Apply returns its projection from the same verified committing
transaction. The acknowledgement is released only after successful
SQLite FULL commit, autocommit confirmation and pinned inode check.
There is no second post-commit full replay, nor any cached projection
returned after a failed/unknown commit. The projection describes that
commit's linearization point, not an assertion that no other authorized
connection can commit later. Explicit subsequent inspection verifies the
complete current raw journal again. All event/receipt wire formats and
durability settings are unchanged.

Reproducible comparative benchmark (Linux, synthetic fixtures only):
`cargo test --manifest-path src-tauri/crates/session-runtime/Cargo.toml --locked --offline benchmark_verified_replay_rolling_workload -- --ignored --nocapture`.
In one binary it compares full replay twice (apply + separate read),
full replay once, and verified prefix once using identical fixed 69-byte
PNG input, 16/32 rows, ordered durable handoff and rolling chunk commands,
fresh private SQLite databases, identical final projection bytes and
explicit full reopen verification. The ignored benchmark is not part of
the normal test suite; do not interpret shared-cloud debug measurements
as production throughput.

One measured run (2026-12-30, cloud Linux, Rust stable 1.101.0,
unoptimized debug, shared concurrent workload; one run per mode, not
release-mode or controlled throughput):

| Rows / command tx | Mode | Wall ms | p50 ms | p95 ms | p99 ms | DB bytes |
|---|---|---:|---:|---:|---:|---:|
| 16 / 66 | full twice | 16,978 | 147.899 | 900.668 | 1,373.156 | 94,208 |
| 16 / 66 | full once | 8,761 | 130.051 | 338.302 | 465.120 | 94,208 |
| 16 / 66 | verified once | 293 | 3.794 | 7.184 | 38.814 | 94,208 |
| 32 / 132 | full twice | 89,799 | 331.064 | 2,880.570 | 4,219.812 | 167,936 |
| 32 / 132 | full once | 53,771 | 202.083 | 1,396.204 | 1,657.123 | 167,936 |
| 32 / 132 | verified once | 792 | 5.262 | 13.092 | 17.861 | 167,936 |

All modes returned byte-identical final projections and passed full
reopen checks. The baseline modes use the same binary with cache reuse
disabled, not an independently compiled older executable; this measures
algorithmic differences under shared-cloud variation. No conclusion
about production latency, concurrency, hardware sizing or comparison
with another product follows from this single sample.

### Cooperative cancellation inside buffered provider frames

The prior local HTTP/reader loop checked cancellation before another read,
but a single already-buffered SSE JSON frame could contain multiple
thinking/text/tool fields. A callback cancelling on the first visible delta
could consequently receive later fields in the same frame before the old
loop observed cancellation. The real loopback regression demonstrated
that the later text delta was delivered despite the eventual unknown
termination.

The checked decoder now consults local control during long buffered lines
(at most every 1024 input bytes), at SSE line/frame dispatch, before each
incremental event callback, immediately when that callback returns, and
before/through final tool argument validation. A stopped decode is sticky;
later buffered data cannot produce more incremental callbacks, tool-call
ends, or a successful step. The synchronous reader uses the same boundary;
the HTTP transport additionally checks its watch receiver (including
disconnect) and overall deadline during decode/validation, rather than
only while waiting for the next Hyper body frame. The unchanged no-control
public decoder methods preserve successful stream output.

This remains cooperative, not preemptive: a blocking reader, JSON parse
within the existing frame/argument bounds, or synchronous callback already
running cannot be interrupted by this API. Its return is a checkpoint. A
local timeout or cancellation preserves unknown provider outcome and
observed partial data, not confirmed remote cancellation or no charge.
The final provider finish linearizes only after clean HTTP body EOF,
valid [DONE]/finish and all tool validation plus the last control check.
End notifications for that genuine terminal evidence do not authorize
execution or whole-agent completion. No real provider or production
execution path is enabled.

### Retained run journal identity across stopped/faulted recovery

The run transport now retains the actual admitted fixture SQLite inode
(device, inode, regular single-link file) for its entire generated scratch
lifetime, including when its writer is stopped/faulted. The previous
stopped inspector established a fresh file identity. Consequently, a
byte-identical copy at the same path could satisfy the old revision/head
and be inspected or reopened as if it were the original owner. The real
SQLite regression reproduced this; the raw child test exercises the
actual stop→inspect→resume protocol and verifies the replacement is not
deleted.

The stopped/faulted read-only inspector validates the retained identity,
checks the header from an opened matching file (Linux no-follow), uses
connection-local FULL synchronous verification, and fully replays the
journal. Resume opens only that same pinned identity and still requires
the exact reviewed revision/head and equal before/after projection.
An observed replacement returns outcome unknown and faults the owner;
confirmed corrupt journal data also faults it. No duplicate command is
automatically resent. Cleanup requires the original pinned file and the
original generated directory; it refuses an unverified replacement
instead of unlinking it or claiming successful cleanup. The opt-in pin
applies only to the run transport; other existing scratch callers retain
their prior behavior.

This is identity checking in the isolated, trusted synthetic scratch
filesystem, not an adversarial same-UID race-proof production sandbox:
path/identity checks and pathname cleanup do not provide an atomic
fd-relative unlink capability against concurrent hostile substitution.
The test modifies only the generated child-specific directory, waits for
the child to exit, and removes only its verified fixture files.

### Actual private owned provider run (Linux opt-in fixture)

The run lifecycle journal and provider HTTP/SSE decoder previously ran as
separate demonstrations. The new explicitly feature-gated
`--synthetic-owned-provider-run` joins them inside one native Rust
process, using the real fixed loopback POST, private generated SQLite run
journal, and the existing strict cancellation/stream decoder. There is no
client-selected provider, endpoint, credential, request body, data path or
live worker. The default build and non-Linux builds refuse this command.

For each of two isolated runs, durable admission pins the exact fixed
request body digest before the local runner/host-ready event and HTTP
dispatch. The successful fixture returns a genuine provider tool-use
finish, while the cancellation fixture commits actual cancel intent inside
the first visible native delta callback before signalling local abort.
The fixture peer observes TCP FIN/RST; this never proves remote stop or
no upstream charge. Failed/ambiguous callback commit cannot produce a
verified success receipt or initiate a retry.

The private orchestrator serializes the exact response report and emitted
events with scope, run/attempt IDs, request digest, and actual committed
admission/host/cancel checkpoint revision+head. A domain-separated hash of
these exact bytes is persisted as an optional `providerStep` observation
on the existing active run, along with disposition and event count. The
actual canonical receipt string is returned to the fixture caller, not
stored as raw provider content in the journal. This first slice accepts
one provider observation per run and rejects wrong attempt, request
digest, absent host start or duplicate evidence. The normal JSON run
transport explicitly refuses client-asserted provider observations.
Existing projections/events without this field retain their wire format.

A provider finish remains **Running**, not an agent outcome; partial local
cancellation is **Uncertain**, not Cancelled/Completed. Neither case
authorizes another run or tool. The native process verifies stop,
read-only replay, exact reopen and historical duplicate receipt without
issuing another HTTP request, and only claims temporary store cleanup
after successful removal. Independent subprocess tests recompute the
request/receipt/event head hashes and feed the actual native deltas to the
existing application streaming reducer (no fake agent settlement).
This is a real synthetic owned execution slice, not a production provider
registry, public-network/TLS client, multi-step tool executor, or live
application runtime switch.
