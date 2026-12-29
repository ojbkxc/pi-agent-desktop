# Session display history v1

The app owns the existing `SessionContext` response shape (`lib/types.ts`)
and its projection in `lib/session-history-projection.ts`. No new on-wire
version field is introduced. The SDK still owns session file decoding,
migration, the persisted entry format, model context and extension execution.
The display projection is a separate pure module, not a provider context
adapter, session writer, or migration engine.

The reader-facing `SessionHistorySource` is a structural read port, not a
SessionManager type. The trusted reader adapter passes recorded entries through
without mutating them or dropping opaque/unknown entry payloads. It checks
unique entry identities and acyclic parent links across every branch before
API history/tree/notice consumers walk them. Missing historical ancestors remain
a truncated chain, not a fabricated page. A corrupt cycle is an explicit
error. Unknown metadata continues to be non-chat-visible unless the existing
display rules recognize it.

The projection keeps chronological active-branch display order, per-message
entry ids and pagination cursor, compaction/branch-summary dividers, custom
extension messages, model and thinking metadata, tool-call normalization,
signature omission, and deferred media/thinking. The default exact visible
window and optional whole-turn extension are unchanged. Existing
`session-reader.ts` exports remain available as compatibility re-exports.
Actual main/context/reference/stats route projection paths import the app
module directly. The reference route uses the existing read-only session
reader for disk history (legacy migration in memory), retaining its unflushed
live fallback. Context and reference reject a stale/foreign cached session
path rather than returning another session's history.

Tests: pure graph/unknown-entry/branch window regressions plus actual GET
handlers backed by isolated temporary SDK-readable JSONL files, proving legacy
bytes remain exact, pagination still advances, foreign/missing sessions fail
closed, and cyclic real history cannot produce a successful page. No live user
file, real model request, or production migration is part of these tests.
