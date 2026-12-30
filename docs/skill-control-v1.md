# Skill invocation toggle control port (v1)

The existing `GET /api/skills?cwd=...` uses the same real SDK resource
catalogue as the Skills panel and runtime. The app-owned `SkillControlPort`
adds a process-local opaque `toggleKey` **only** for editable catalogue
entries. Actual skill loading, project trust, package skill metadata,
frontmatter parsing and existing SDK behavior remain in the compatible
adapter. The content read route remains unchanged.

The privileged PATCH contract intentionally changes:
- single: `{ cwd, filePath, toggleKey, disableModelInvocation }`
- bulk: `{ cwd, filePaths, toggleKeys: { [filePath]: toggleKey }, disableModelInvocation }`.

`cwd` and all per-file keys are required; the boolean is checked for
**both** single and bulk before any edit. Legacy keyless/path-only writes
are refused. Duplicate paths are deduplicated and bulk responses still
report each file independently; success and error JSON shapes are unchanged.
The production SkillsConfig sends the current workspace and catalogue
keys and disables/excludes non-editable or builtin entries. The separate
backend-free static demo has its own mock router, not a caller to this
privileged real endpoint; the existing UI test fixture supplies synthetic
display keys.

An actual baseline route test showed that the old PATCH accepted an
ordinary README under the agent directory (HTTP 200) as a skill edit.
The new port resolves the allowed workspace, loads the **actual** current
SDK catalogue, and acts only on an exact listed lexical path within the
existing edit roots, whose actual destination and source match the
reviewed key. A dedicated non-persistent HMAC binds workspace, listed
path, canonical destination, SDK name and source/scope; it does not expose
the target or provide a keyless fallback. The key remains valid when
toggling the same destination since the atomic write replaces its inode.
It is a target identity, not a content-version signature or an external
filesystem CAS. A different canonical destination, workspace, skill
identity or process restart needs a fresh catalogue.

Source/project trust is rechecked for project resources; collision losers,
untrusted, removed, unknown or outside paths never become editable solely
because a caller names them. Built-in resources are read-only even if their
outer directory is authorized, including aliases to their actual root.
Regular Markdown reads are bounded to 1 MiB (the existing content viewer's
limit), and the adapter checks path, workspace and file metadata before
its synchronous atomic replacement, preserving same-path valid symlinks,
permissions, no-op bytes and frontmatter formatting. This does not claim
descriptor-relative containment or adversarial cross-process filesystem
transactions.

Synthetic tests exercised actual SDK catalogue discovery (global Pi,
user Agents, cc-haha, trusted project, flat Pi Markdown, collision,
read-only packaged skill and symlink), malformed requests, obsolete keys,
retargeted valid skill, cross-workspace misuse, revoked project and
oversized file, with unchanged source bytes on refusal. Actual SDK
frontmatter and read-content/package listing tests remain in place. No
skill installation, third-party model or external service was requested.
