# Pinned SDK legacy queue custody limitation

The actual pinned SDK `steer` and `follow_up` input hooks can return after a
successful Stop has cleared the then-visible queue. The legacy SDK method may
then enqueue the old input while idle. A later explicit prompt can drain that
old input. The real faux-provider regression
`lib/rpc-manager-command-completion.integration.test.mjs` records both observed
cases, without a real provider or user content. It is **not** a correctness
claim that such late input should be sent. Invert these assertions when
a real, complete safe cancellation boundary is available.

The ordinary idle timer and idle-cap now retain unresolved RPC mutations
irrespective of SDK running status; forced Stop policy is unchanged. This
protects only outstanding operation lifetime, not settled native queue custody.

## Required cancellation and queue-ownership contract

* Bind a cancellation/admission receipt to exact session incarnation,
  prompt/queue ID, and generation. The SDK must check it immediately before
  native enqueue, or the app must own legacy queue admission end to end.
* Preserve original/normalized content and attachment identity under stable
  IDs, and permit atomic compare-and-transfer of **all** queue content on
  eviction or credential revocation. Text-only clear results and partial
  next-turn peeks are not complete custody evidence.
* Distinguish accepted, confirmed-unsent, and uncertain effects; never
  automatically replay uncertain work. A held review state must prevent
  dispatch until explicit user choice, without losing unrelated messages.
* Do not block required capability revocation merely because input is held,
  and never clear/rebuild native queues to guess individual queue contents.

Until the contract exists, do not advertise complete Stop cancellation of
these legacy SDK methods or exact preservation of their native queue across
wrapper retirement. Do not enable a partial fence that silently discards
unrelated messages or attachments.

## Independent development experiment: owned input admission

The process-local `lib/owned-input-admission.ts` fixture binds session,
incarnation, generation, message ID and requested delivery kind to an
immutable original/normalized snapshot, with ordered attachment IDs and
SHA-256 byte evidence. Pure preparation is separated from a synchronous
one-shot owner claim and immediate SDK invocation. The queue owner must
retain the original item until an authoritative receipt; failed claims
are uncertain, even when this call did not invoke anything, because a
different attempt might already have claimed it. An observed late SDK
acceptance after revocation is also not completion or authority to mutate
a newer incarnation. Tests use the actual paused ComposerQueue and a
pinned faux SDK session, not live providers. The adapter's receipts describe
only its invocation, not durable authority or permission to replay. It is
not imported by production transport or legacy queue admission. The existing
legacy asynchronous SDK hook limitation is unchanged.

## Actual independent synthetic bridge and remaining SDK cutover

The fixed Linux `--synthetic-queue-transport` process now accepts bounded
interactive fixture frames over inherited streams and stores a private
SQLite custody journal. The actual Node bridge test combines that native
journal, a paused real ComposerQueue, a synchronous one-shot local claim,
and the pinned SDK's faux provider. The provider sees the exact normalized
text and synthetic PNG bytes. Stopping after SDK invocation but before the
input hook completes leaves the first row held uncertain and another row
held unsent; a late genuine SDK acceptance cannot automatically reconcile
the retired generation, and a later input cannot bypass that held FIFO.
The exact revision, event SHA and ordered custody SHA survive a checkpoint
reopen. A separate fresh synthetic journal/session validates a current
handoff and acknowledgement. None of these fixtures authorizes production
execution or migrates the default SDK queue.

A separate actual pinned SDK synthetic test during investigation found
another unresolved publication-order problem: a synchronous queue-update
subscriber that calls clearQueue can remove the reported display row before
the native queue append, leaving an invisible native entry. The next prompt
can then send that entry. This is not fixed by the synthetic bridge.

The proposed independent cutover is a narrow owned fork of the exact pinned
SDK packages: add an opt-in per-admission cancellation signal and stable
ticket checked at the synchronous native enqueue boundary after any async
extensions, mutate authoritative native and display custody before emitting
an observable queue update, and expose an exact-ID atomic snapshot/recall
of all queue entries including attachments and custom messages. Preserve
legacy no-option behavior in the compatible edition. Activation requires
actual late-hook, reentrant-recall, duplicate-text, attachment, custom-row,
transfer and retirement tests. Extension effects that may have occurred
remain uncertain. The underlying SDK is unmodified in this round.

## PIXH pinned SDK isolation experiment

The test-only overlay now patches a **disposable** copy of the exact installed
1.10.0 SDK module, verifying SHA-256 of the original agent-session.js, sdk.js,
package metadata and agent-core module and of the deterministic patched bytes.
The fixture importer rewires only those copies to the pinned existing
dependencies; it does not write shared node_modules or the upstream reference.
The reference MIT notice is retained alongside the patch; exact source-release
provenance and public distribution clearance remain part of the release audit.

Actual pinned SDK/faux-provider tests reproduce both late steer/followUp after
Stop and synchronous queue-update/Recall hidden-native-row defects on the
original SDK. On the isolated overlay they instead prove opt-in cancellation at
the final native enqueue, actual native/display append before notification,
stable captured ticket/proof despite caller object mutation, normalized
attachment preservation, and no stale message in the next faux request.
Queue-only prompt admission cannot start an idle run or create a hidden
settlement deferral. Missing or handled effects do not imply cancellation of
extension side effects. A queued receipt is only historical native enqueue
evidence and may describe an entry already recalled before later processing.

The actual Rust proof-binding protocol and disposable SDK overlay pass
separately. Connecting a committed exact native proof to the final SDK
guard and explicit reconciliation, stable IDs for complete queue retirement
including custom rows, and production owner/cutover/packaging remain open.
The overlay is not an active SDK replacement, production import or live
model path, and stable/compatible behavior is unchanged.

## Proven native enqueue through the owned SDK experiment

The actual fixed Rust child now commits an admission proof before a disposable
SDK queue attempt. The real test independently recomputes the binding, event
and custody hashes, then authorizes the final synchronous SDK append only
when the current scope, generation, revision/head/custody, exact ticket,
attempt, delivery kind, proof, normalized text and canonical PNG bytes
match. A historical actual queued receipt commits an explicit current
observation; a separate explicit faux prompt demonstrates consumption,
not model success. A revoked late input-hook attempt returns an actual
not_queued receipt; stale and legacy observations are rejected, and only
an explicit old-proof review moves it to held unsent. Actual altered text
and different valid PNG are separately rejected before append. No automatic
replay or real provider is used.

The disposable test loader remains confined to fixed repository-pinned
SDK modules and private scratch, with the original and output hashes and
observed license notice. This is further integration evidence, **not** the
default production SDK or a proof of a complete native queue transfer.

### Remaining native custody design

The source SDK must provide per-enqueue stable row IDs (not message-text or
object identity), one monotonic native queue revision covering enqueue,
drain, clear, reset and mode changes, and complete ordered per-mode queue
snapshots. Track raw custom/aside/next-turn/deferred messages and async
admissions; block a capture when any untracked/opaque item or active
consumer is present. A removal/consume event needs exact row identity:
absence alone is not evidence of consumption. A full transfer first fences
the source, verifies a complete versioned capture and prepares durable
custody, then atomically compare-extracts exact rows and commits the
extraction receipt while the old writer is still fenced. Stale, partial,
reordered or unknown extraction must never replay; permission revocation
cannot be delayed by an unresolved draft. This source API and production
integration remain to be implemented and tested.


### Isolated complete SDK source capture (R36)

The actual pinned Pi agent core and session are rewritten only in disposable
test copies, with both input and output digests pinned. Legacy queue methods
without an authorized metadata argument retain their ordinary return values.
Per-enqueue opaque IDs distinguish even the same message object and exact
full-mode snapshots retain all queued rows, not merely the next selected row.
Capture checks the session's actual final-admission metadata, both display
queues, active operations and hidden pending work. Exact compare-extraction
removes both queues before observers run. Cancel is also an exact check; if
raw bytes changed unexpectedly the source remains fenced. Actual Rust
subprocess receipt reconciliation is exercised after a lost receipt and restart.

This is fixture-only queue/run fencing, **not** complete production transcript,
configuration, UI, filesystem or host-writer retirement. It does not implement
a general per-row consumed/drain receipt or enable an independent live writer.
Opaque, active or uncertain state still fails closed. No real provider or user
data is used; the release remains blocked until real SDK and host ownership
are proven.
