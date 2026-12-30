# Explicit project trust review (API compatibility change)

The authenticated `GET /api/project-trust?cwd=...` is the existing
project-status and project MCP listing endpoint. When a project requires
trust, is not already trusted, and its current preview can actually be
read and checked, it also returns an opaque `reviewKey`. The explicit
grant now requires `POST /api/project-trust` with **both**
`{ cwd, reviewKey }`; a legacy POST containing only `cwd` no longer grants
trust (409 `trust-review-required`). Callers must obtain and present the
current preview to the human, not silently fetch a new key to bypass a
rejected confirmation. The production trust dialog is the only mutation
caller found in the application; it passes the key from its own visible
listing, disables the grant without that evidence, and requires closing
and reopening the dialog to review changes. Other status-only consumers
continue using the existing response fields.

Before this correction, an actual route test prepared a trust preview,
persisted a newer explicit denial and confirmed the old request: it
answered 200 and overwrote the denial. A second actual route test changed
the project MCP command after the preview; the old request also succeeded.
The server now binds a process-local dedicated HMAC to the exact canonical
folder, relevant trust decision and trust/global config file identity,
bounded project MCP UTF-8 contents and destination, and the displayed
listing. The key is opaque, not a plaintext source hash or exported secret.
The bounded project file is read with the existing MCP reader; a hidden
MCP value changing also invalidates previous review. Unlistable,
unchecked, externally redirected, unreadable or unstable evidence does not
produce a grant key. The server captures evidence on both sides of preparing
the listing, recomputes it on POST, and checks again synchronously immediately
before the grant. Missing keys, a different folder, updated decision or
configuration, a replay after another grant, and process restart require a
new review. A genuinely fresh review of an existing denial can still grant
trust by explicit confirmation.

The existing Host/Origin/password and folder-root checks, busy-session
refusal, actual SDK trust store writer, model-cache invalidation, and
graceful restricted-session shutdown are retained. There is no new
automatic grant, revoke, model request or transport connection, and the
separate fresh-folder MCP add flow is unchanged.

This is review consistency, not a complete repository/executable code
signature or a filesystem sandbox. The product's project trust decision
still covers project resources beyond the visible MCP listing and future
changes after trust. The SDK boolean file exposes no versioned CAS; the
synchronous checks and metadata detect observable changes but cannot
exclude concurrent non-cooperating external process changes between
separate SDK read and write operations. We do not claim cross-process
atomic authorization. The isolated tests exercise actual HTTP handlers,
trust files, symlink targets, hidden values, concurrent confirmations and
React dialog rendering; no real secrets or external MCP/model calls are
used.
