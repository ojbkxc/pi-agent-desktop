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
