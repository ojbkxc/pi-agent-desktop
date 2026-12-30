# Session UI state commit bounds

The application's sidebar state in `pi-web-session-state.json` still owns
pins, archives, project labels/order, and their revision. The existing
HTTP action shapes, legacy v1 document, user scope, pure operations, no-op
behavior, per-path process serialization and proper-lockfile remain unchanged.

A changing write now validates the **serialized UTF-8 document**, including
unknown fields carried through from a newer build. The reader accepts at
most 4 MiB; therefore no write may commit a file over that limit. Pretty
printing is retained normally; compact JSON is used when only whitespace
would overflow. If the compact representation still exceeds the limit,
the route refuses with HTTP 409 and the existing `full` reason, without
changing prior bytes or cached state. A revision-changing write must also
advance to a safe integer, above the latest revision read in this process;
an exhausted revision is a 409, not a response that the next parser cannot
represent. No-op requests do not increment it.

An invalid source is still displayed as an empty state until a subsequent
successful change recovers it. First the replacement and revision are
validated. Then an exclusive backup copy preserves the original raw bytes
(including invalid UTF-8), instead of moving the only active file out of
the way and attempting to overwrite it regardless of backup failure.
The existing atomic replacement follows only if that copy succeeded.
A colliding recovery path, disk-full or other backup failure refuses the
write and leaves the source untouched. A successful backup followed by a
failed replacement likewise does not remove the original path. Recovery
files are not overwritten; no automatic removal is added.

This provides admission for cooperating application writes, not
cross-process compare-and-swap against arbitrary external filesystem
mutations. GET remains read-only, and unseen external changes need not
have monotonically increasing revisions; the next application changing
write advances above its last observed revision.

The state path uses the shared app-owned `defaultAgentDir()`, matching
the actual SDK's dynamic agent directory without loading it. Real route
and store fixtures exercise the capacity boundary, safe-integer exhaustion,
backup collision, exact corrupt bytes, compact fallback, ordinary lock,
legacy unknown fields, and profile path parity.
