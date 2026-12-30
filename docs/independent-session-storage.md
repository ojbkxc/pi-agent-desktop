# Independent session-catalogue storage boundary

The development/packaged independent launcher makes a dedicated
`<independent-root>/home/.pi/agent/sessions` tree. The compatible edition
continues the SDK's existing linked-session catalogue behavior. Independent
mode (`PI_AGENT_INDEPENDENT_DEV=1`) does not implicitly import a linked
compatible session or one linked into its catalogue.

Application list/detail/rename/delete admission checks the expected root,
home and agent environment, the ordinary directory components within the
dedicated profile, and the SDK's direct project-directory/transcript layout.
Session files must be regular, not symlinks or hardlinks. Missing descendants
are permitted only for registered unflushed sessions below a verified
sessions root. Warm catalogue rows, ID/path caches, sibling scans and
delete targets are revalidated; a linked sibling cannot be reparented by an
independent delete. If the storage root itself is redirected, catalogue GET
refuses before creating the chat workspace. The independent scan index uses a
new, separate derived file `pi-web-session-index-independent-v1.json` so stale
legacy linked-row caches are not restored. A queued independent index write
rechecks its original scope before persisting. No existing compatible or
independent transcript is migrated, rewritten, or removed as part of upgrading
this code.

Evidence: test fixtures create two temporary profile trees, link a compatible
project directory, link files (hardlink and symlink), redirect a previously
cached directory, and redirect the whole agent directory while a derived
index write is queued. Actual session list/summary/detail/delete routes
refuse the foreign data, actual local deletion succeeds without touching
a linked compatible sibling, and the compatible control still follows
project-directory links.

Scope: this is an application-level admission/revalidation boundary, not an
OS filesystem sandbox or an atomic descriptor-relative filesystem transaction.
It does not protect against an adversarial same-user race replacing a path
after admission, intentionally authorized explicit project filesystem access,
or every direct SDK write path. Runtime session creation, other independent
profile subdirectories, explicit import/restore/migration, and linked plugin
resources require separate ownership and authorization audits. No real user
profile was accessed in this validation.

## Copy/fork admission

Sidebar fork and side-chat commands may select a retained runtime wrapper's
session path directly. Independent mode now subjects that source to the
same ownership check before title/leaf inspection and SDK open, matches
the requested persisted header ID, rechecks the wrapper after the title
await, and verifies the destination directory and returned path. The
compatible path still uses the existing SDK fork semantics and linked
sources. No SDK session starts or provider call are required.

Chat-to-project continuation uses the SDK's existing destination directory
calculation (which does not create a session file), verifies ownership before
mkdir/staging and before publication, and pins the private staging directory
identity during preparation. If a directory is redirected, cleanup must not
traverse that new directory or remove a foreign same-named stage. Exclusive
hardlink publication is retained; in independent mode its private staging
link is dropped before the published transcript is returned, preserving the
catalogue's ordinary single-link file invariant. If a link was created but
ownership/link removal cannot be confirmed, the operation reports conflict
and advises verification before retry; it does not unlink a potentially
replaced destination by name. An already occupied destination is untouched.
Unconfirmed/redirected private stage cleanup may require manual attention.

Actual isolated route fixtures cover retained wrapper foreign source,
linked destination, successful independent fork/side/continue, exact
pre-existing target collision and redirection between preparation and
publication. Prior code created extra compatible `.jsonl` files in both
foreign write cases; the fixed path refuses them without new files, and
the original compatible transcript bytes are unchanged. Same-user race
freedom and direct live SDK session creation/reopen are not claimed by this
copy/fork slice.

## Direct RPC create, reopen and live admission

The runtime's production `startRpcSession` can also be reached directly,
without a catalogue lookup (e.g. recovery or an extension host). SDK
`SessionManager.open()` may rewrite legacy input before returning. Independent
mode now checks the exact ordinary source path and requested header ID,
then computes the SDK's default target directory in memory and checks it
before SDK open. New SDK managers have their generated path and default
directory checked before any tool pin append or service construction; the
manager is checked again after async preparation and before/after SDK
session creation. Ordinary missing project descendants are allowed for a
registered unflushed session under the verified private root, not redirects.
Implicit chat roots/folders are also checked before mkdir. Explicit user
project cwd selection remains distinct from app-owned transcript storage.

The direct cold tool-pin/chat-unlock paths use the same pre-open checks.
Live rename and wrapper commands verify the actual manager's storage;
command admission rechecks after extension waits and before prompt
submission. Existing agent GET/POST/SSE fast paths, chat-access/auto-name
and the cold/live session-manager read accessor no longer assume that an
alive registry entry proves independent storage ownership. The raw runtime
registry remains available for lifecycle cleanup, and abort/abort-retry
control of already-running work is retained rather than leaving it
stranded. The compatible edition keeps its prior explicit linked-path
behavior. Local development-only in-memory wrappers are separate and
do not gain production write authority.

Actual temporary-profile evidence: before this fix a live command reached
a foreign wrapper and direct cold SDK open rewrote a synthetic compatible
v2 transcript to v3 before later refusal. Fixed routes and actual runtime
calls reject that source, linked default directories and a redirected
chat root before initialization. A valid private SDK session actually
starts (without sending a model prompt), reopens, and then refuses commands
after its directory is redirected. A compatible explicit linked path
still starts. Existing stable and private fixture bytes are preserved on
refusal. No actual user profiles or model provider calls are required for
these new tests.

These checks are application admission and readback boundaries. They do
not prove safety against an adversarial same-user race inside a subsequent
SDK persistence operation, or guarantee that an already-started turn
will never write during abort. Other direct extension-controlled
`session-replacement` SDK operations, automatic queued-delivery paths,
subagent internal session setup and all remaining independent profile
resources are separate follow-up audit surfaces. No actual import/migration
is enabled by this work.
