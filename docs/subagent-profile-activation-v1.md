# Profile activation

`PATCH /api/subagents/profiles` keeps the existing request:
`{cwd, scope, name, enabled}`. It is an activation command, **not** a profile
editor. The app resolves the logical name within the requested scope using its
existing profile catalogue; it never uses a path supplied by the request.
A unique authored `name` may differ from its Markdown filename, so the exact
catalogue file is the identity to edit. Multiple case-insensitive matches in
the same scope produce HTTP 409 and no write. An unknown source remains 404.
Built-in profiles still update their name-based settings switch.

For file-backed profiles, the command modifies only the root YAML `enabled`
boolean, or adds it if the field is absent. The original Markdown body,
comments, formatting, line endings, tool declarations/denials, foreign
frontmatter, and profile name remain unchanged. Plain Markdown gets minimal
frontmatter only when being disabled. A no-op preserves existing bytes.
Unsupported complex activation field syntax returns 409; malformed
frontmatter returns 400. The transformed YAML is reparsed using the real
profile parser and every other value is checked before writing. Project
containment and regular-file identity are checked again immediately before
atomic private-file replacement; the selected mutation is limited to valid
UTF-8 profiles up to 1 MiB. These checks guard observed changes, not
adversarial external-process filesystem races or a cross-process CAS.

GET and the request shapes of PUT/DELETE remain unchanged. The latter now share
the catalogue source admission described in [profile mutations](subagent-profile-mutations-v1.md). Project source editing
does not grant project trust or activate the profile in an untrusted project:
runtime selection remains the same trust-gated, precedence-aware resolution.
No new model/provider calls or tool permissions are introduced. The shared
application thinking-level union is precisely the existing SDK union
(`off/minimal/low/medium/high/xhigh/max`); profile config no longer directly
imports that SDK type.

Actual route regressions cover mismatched logical name/filename, preservation
of another real profile, denied tools, duplicate names, invalid YAML,
project directory escape, and a trusted runtime lookup of the enabled state.
