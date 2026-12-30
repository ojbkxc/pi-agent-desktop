# MCP control-plane admission boundary

The existing MCP settings route now imports the application-owned exposure
vocabulary and opens a typed control scope. The SDK's genuine validator,
transport/OAuth adapters, project trust store and file editor semantics remain
in use. GET still never connects or resolves credentials. No external MCP
service is called by the isolated write tests.

Previously a project write was authorized before joining the asynchronous
file queue and lock. In a real route test, revoking the project's trust
while the lock was held still led to HTTP 200 and edited the file.
The writer now rechecks scope, operator disable, live project trust and
canonical target after waiting, and again before atomic replacement. A
detected changed config destination is a typed 409 with a localized reason.
The existing file-link policy is preserved for stable links; the writer
does not silently switch destinations after queued admission.

A removal's undo token now remembers the **actual canonical destination**
server-side, alongside the raw entry. A real route test redirected global
`mcp.json` to another file between remove and undo: before the correction,
undo succeeded and put the original removed literal secret into the wrong
file. The corrected route refuses the retarget, does not expose the secret
or canonical destination in the response, and leaves the token valid until
its original expiry. Undo may proceed again when the original destination
is restored, subject to the same scope checks and no-name-overwrite rule.

Project writers also enforce the reader's existing 200-server/1 MiB limits
before and after edits, so a successful operation cannot knowingly make the
project disappear from its own supported inventory. Global file limits and
normal SDK-compatible serialization are unchanged. The fresh-folder helper
rolls back its grant on failed insertion only when the exact grant is still
observed as true at the original folder; a newer explicit denial or
inherited decision is preserved. This uses the persisted SDK trust records,
not a new trust store.

These checks close observed async wait windows and preserve same-process
serialization. They are not OS descriptor-relative confinement, a global
filesystem transaction, or a cross-process trust CAS: the SDK's trust
schema is boolean and lacks a generation, so an identical newer exact true
grant is indistinguishable, and separate external writers can still race
the final synchronous checks. Stable global link handling remains a user
choice. Real MCP transport, external OAuth, and deployed device access are
not exercised by these synthetic control-plane tests.
