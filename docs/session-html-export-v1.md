# Session HTML export compatibility boundary (v1)

The existing authenticated `GET /api/sessions/:id/export` (including
`inline=1`) is unchanged as an HTML export product. The app-owned
`SessionExportPort` returns typed exported/not_found/source_changed/failed
outcomes; the route owns HTTP/UTF-8 Content-Disposition and anti-framing
headers. The existing proxy Host/Origin/password/paired-device authorization
is not replaced. Responses are private/no-store; internal paths and errors
are not returned.

The adapter resolves a registered session ID, verifies the real on-disk
header, opens only a regular file, and compares observed file identity and
timestamps before/after taking a private per-export snapshot. A concurrent
change detected during copying is 409, not silent replay. Missing/unsaved or
foreign cached sessions are 404. Existing catalogue/registered linked file
semantics are retained; this is not a new cross-account filesystem sandbox,
and the metadata checks do not constitute a cross-process adversarial lock.

Pi 1.10.0's `exportFromFile` calls `SessionManager.open`, which can append a
missing newline and rewrite older session formats. It now sees only the
snapshot, never the source transcript. The snapshot is in a unique private
temporary directory (POSIX 0700, transcript 0600), cleaned after successful or
failed export. A crash/orphan cleanup guarantee is not asserted. Export
remains a snapshot of persisted entries (not pending composer input or live
unflushed events), retaining opaque provider signatures, branch information
and the actual original Pi HTML/Markdown/JSONL download behavior. No new
template, implicit import, model request or execution authorization is added.

The existing SDK internals adapter discovers the installed package.
Unbundled builds use the genuine export helper in a bounded isolated child
rather than starting ordinary CLI bootstrap/cleanup. Packaged SDKs use the
bundled CLI because the desktop package removes unbundled dependencies while
retaining export assets; no broken module fallback. Both use the existing
host-secret-scrubbed child environment and offline settings, not an OS
sandbox. The tests exercise the real route, compare exact generated HTML
against the previous CLI path, prove its original newline mutation and
verify source bytes, legacy migration, stale identities, error mapping and
cleanup. Packaged path selection is tested against an isolated layout;
actual packaged desktop distribution still requires its release gate.
