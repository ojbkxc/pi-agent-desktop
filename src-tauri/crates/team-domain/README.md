# team-domain

Experimental pure Rust crate from ADR 0008, not linked into the active Tauri
binary, and not a scheduler or second writer. Run independently with:

    cargo test --manifest-path src-tauri/crates/team-domain/Cargo.toml --offline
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
is in-memory only, without wire serialization, storage, external execution or
authentication. The adapter must verify caller authority, independent evidence,
and reviewer identity namespaces; a different reviewer ID is necessary, not
sufficient for independent human review. It must commit admission before
dispatch and reconcile ambiguity instead of silently replaying side effects.
The log and historical attempt/idempotency indexes are not yet compacted;
a durable store and verified retention/checkpoint protocol are future work.

Reference principles (read-only, no copied implementation): Pi RPC run lifecycle
(`earendil-works/pi` d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb), Orca worker
projection (`stablyai/orca` 816325ec9236003c93ab441cb6477c73f08cd2b0), and ADR 0008.
The TS contract's camelCase JSON DTO is a separate transport project; this
crate provides the domain facts, not a claim of cross-language encoding parity.
