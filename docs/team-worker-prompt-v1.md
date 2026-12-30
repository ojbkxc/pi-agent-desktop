# Team worker prompt composition

The application owns the worker role instructions in `lib/subagent-prompt.ts`.
The compatibility session host still selects the profile, resolves the explicitly
configured parent-context inheritance, and binds the SDK's existing
`before_agent_start` force-system-prompt hook. No new execution or tool rights
are introduced.

For a non-lead team worker:

- Append mode keeps the existing profile, worker role, and optional parent
  context sections in the loader's system prompt.
- Replace mode discards the upstream prompt, not the application's worker role or
  explicitly enabled parent context. Its exact base is the same ordered sections
  (profile bytes, role, optional inherited context), joined by two newlines.
- In tool-free chat mode, the exact base has the profile and role. Optional
  parent context stays in the delegated task, as before. Tools remain empty.
- The existing skills/codemode compatibility projection may add the selected
  resource text. It does not select a new profile or enable resources.

Ordinary/nonteam exact profiles retain their former byte-for-byte behavior.
New children persist the composed exact base through the existing version-1
resource snapshot. Live resumes and RPC reopen load that base without rerunning
the original parent's context selection or adding a second role section. Old
snapshots are not rewritten. This is prompt composition, not authorization:
the real host/tool admission checks are unchanged, and model text is not proof
of task acceptance or identity.

Regression tests use the actual SDK and an isolated local faux provider. They
capture provider-visible prompt bytes, check explicit inheritance versus
no-inheritance, verify the existing resource snapshot and tool allowlist, and
exercise live resume plus the real RPC reopen path. No actual provider or
account data is involved.
