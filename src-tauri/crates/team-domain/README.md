# team-domain

Experimental pure Rust crate from ADR 0008, not linked into the active Tauri
binary, and not a scheduler or second writer. Run independently with:

    cargo fetch --manifest-path src-tauri/crates/team-domain/Cargo.toml --locked
    cargo test --manifest-path src-tauri/crates/team-domain/Cargo.toml --offline --locked
    cargo test --manifest-path src-tauri/crates/team-domain/Cargo.toml --offline --locked --features wire
    cargo fmt --manifest-path src-tauri/crates/team-domain/Cargo.toml -- --check

The aggregate admits an attempt against a stable team/incarnation, command ID,
and expected revision. Admission consumes one team slot and one worker slot.
An uncertain delivery, lost host connection, idle worker, or cancellation
request does not release capacity. Only confirmed never-dispatched evidence or
explicit reconciliation of an exited host releases a slot. Reported result and
independent result acceptance are separate from delivery, host, activity, and
capacity. An accepted result prevents a new attempt but does not stop a worker.

Events carry the accepted command and contiguous revision; replay validates
identity and every transition from explicit genesis configuration. For now this
is in-memory only, without storage, external execution or authentication. The adapter must verify caller authority, independent evidence,
and reviewer identity namespaces; a different reviewer ID is necessary, not
sufficient for independent human review. It must commit admission before
dispatch and reconcile ambiguity instead of silently replaying side effects.
The log and historical attempt/idempotency indexes are not yet compacted;
a durable store and verified retention/checkpoint protocol are future work.

Reference principles (read-only, no copied implementation): Pi RPC run lifecycle
(`earendil-works/pi` d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb), Orca worker
projection (`stablyai/orca` 816325ec9236003c93ab441cb6477c73f08cd2b0), and ADR 0008.
## Read-only v1 projection contract

The default build remains dependency-free. The optional `wire` feature adds
serde/serde_json, locked independently here; the desktop lock can resolve the same
major versions through its own dependencies.

`wire::validate_projection_json` checks the TS worker projection version, exact
field set (including explicit nullable fields), safe nonnegative JS revision,
identity coherence, acceptance evidence and duplicate rows/attempt IDs.
`wire::encode_projection_json` validates before encoding; use these entry points,
rather than calling serde directly on raw DTO structs. JSON duplicate object
keys and malformed UTF-8/surrogate strings are rejected before projection
validation. Apply input-size limits at any external bridge.

`wire::project_team` derives a read-only projection from a native aggregate. A
shared JSON fixture at `tests/fixtures/team-execution-v1.json` is decoded, re-encoded
and compared semantically in both languages. Explicit null identities/revision
mean unproven (legacy) and must never be used as mutation authority.

## Native command/event v1 contract

The same optional feature exports `decode_envelope_json` / `encode_envelope_json`
and `decode_event_json` / `encode_event_json`. Envelope fields are
`schemaVersion, teamId, incarnationId, expectedRevision, commandId, command`.
An event is `{revision, envelope}` with an exact increment of one. Command
payloads use camelCase keys and an explicit snake_case `type` discriminator
(e.g. `admit_attempt`), with snake_case enum literals. Native IDs follow domain
rules (nonempty, UTF-8 byte length ≤256, no controls or edge whitespace), never
null; revisions must be safe JS integers, and an envelope must leave space for
the next safe revision.

All codecs reject malformed/extra/missing/duplicate fields and unknown enums.
Use the validated helpers rather than raw serde calls. A decoded event is a
typed claim, **not** proof of authorization or an accepted transition. Verify
ordered events with `Team::replay` and explicit genesis parameters; validate
new commands with `Team::apply`. A syntactically valid self-review, stale
identity, duplicate command or impossible transition still fails replay.
Actors and independent host evidence must be authenticated by a future adapter.

`tests/fixtures/team-events-v1.json` contains genesis and accepted events for
every command kind, both result decisions and both reconciliation dispositions.
Rust tests decode/encode every event and replay it through the actual aggregate.
No event wire fixture is connected to live desktop state, no active writer is
added and no claim of TS command-codec implementation is made.
