# Chat continuation in a project v1

The existing `POST /api/sessions/[id]/continue-in-project` action now uses an
application-owned continuation request/prepare/publish port
(`lib/chat-continuation.ts`). The route owns HTTP request authorization and
JSON parsing. The app validates a real project folder, exact source identity
and chat workspace, and refuses a running source. The compatibility adapter
owns source/destination discovery and the SDK's full-transcript fork
(`lib/session-fork.ts`), without returning an SDK manager to the route.

The copy is an explicit new session, never a transfer of the source's
runtime or input custody. Only the persisted transcript is copied. The
source's pending composer queue, its version and runtime are left alone,
and the new session starts without pending input. The SDK still supplies
the generated identity, default target session directory and copy format.

Important boundaries:

- A cached path with a missing/foreign header cannot select another chat.
  A stat fingerprint (device, inode, size, mtime and ctime) is checked
  before and after private preparation, with a running-state recheck
  immediately before publication. An observed concurrent edit returns 409.
- The SDK's file loader can append a missing final newline to its input and
  skip malformed JSON. The adapter never gives it the real source path:
  it streams a strictly validated private snapshot, normalizing only its
  BOM/newlines. A valid source without a trailing newline is byte-for-byte
  unchanged; malformed or unsupported transcripts fail instead of losing
  entries silently. Legacy SDK migrations happen on the snapshot only.
- A hidden private staging directory is inside the target session directory
  (the session catalogue sees only direct JSONL files). The copy retains
  the full transcript/opaque metadata and actual original parent link,
  but removes chat-only system/tool declarations, clears the old tool
  selection, and rejoins erased parent links. The streamed sanitization
  detects cycles and honors write backpressure.
- Only the finished copy is linked into the visible destination with an
  atomic no-overwrite operation, then registered in the catalogue and
  grants the target path. A collision or storage without safe hard-link
  publication fails closed; no direct-copy fallback. Staging is removed
  on failures and after completion. On POSIX the staged/public transcript
  has owner-only mode. No new cross-process session lock is claimed; the
  observed source check handles ordinary concurrent file/runtime changes.

The current HTTP success shape (sessionId/path/cwd/chatFolder) and
project/chat selection remain; malformed bodies return 400, stale/missing
source returns 404, detected activity/change returns 409, and unexpected
continuation failures do not echo raw SDK/file errors. Tests use temporary
synthetic SDK-readable transcripts, queue fixtures and an unexpected-network
guard. They verify actual directory visibility, source bytes, legacy
migration, opaque history/real parent/tool declaration cleanup, queue
custody, stale/foreign/cyclic/malformed refusal, concurrent source change,
active-source refusal and a real no-overwrite collision.
