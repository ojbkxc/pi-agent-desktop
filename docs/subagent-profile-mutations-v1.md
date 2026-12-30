# Profile mutations

The application owns the logical profile identity and the existing
trust-sensitive runtime catalogue. PUT (explicit upsert), PATCH (activation),
and DELETE (removal) under `/api/subagents/profiles` use that same identity,
not filenames reconstructed from editable frontmatter. Request shapes are
unchanged; no path supplied by a client is accepted.

A scoped logical name resolves case-insensitively to exactly one existing
catalogue source. An authored `name: reviewer` in `custom-file.md` edits or
removes that file even if `reviewer.md` is another logical profile. Two
matches in the same scope, or a nominal filename occupied by a different
profile, malformed unnamed source, or symlink, reject with 409 and do not
mutate either. An unknown DELETE with no occupied pathname is still
idempotent; an unknown PATCH remains 404. Existing malformed, invalid UTF-8
or oversized (>1 MiB) sources reject mutations. Project path containment
remains mandatory, not a trust grant.

Saving retains the explicit editor's existing canonical serialization and
unknown frontmatter rules. Its response comes from the same parser used by
GET and runtime profile resolution, not an echo of requested tool grants.
In particular, an authored `disallowed_tools` field still denies a requested
tool. PATCH continues to edit only the boolean without normalizing the prompt
or policy. DELETE checks the selected regular file and malformed frontmatter
before removal. For an existing source, observed file identity/metadata and
canonical directory are rechecked immediately before mutation. A newly
created source is fully staged privately and published with a same-directory
exclusive hard link; a racing creation cannot be overwritten. Filesystems
without this operation fail closed. These checks are not a browser edit
revision, external process locking, or a race-proof filesystem sandbox.

Built-in profiles still use name-based settings, not copied profile files.
Both app-owned profile and settings paths now use the existing dynamic
`defaultAgentDir()` compatibility helper, tested against the actual SDK path
resolver, including a file URL and environment changes after import. No SDK
package discovery or tool rules changed.

Tests use real route handlers, isolated files and the real trusted runtime
profile resolver, without a provider request or real user data.
