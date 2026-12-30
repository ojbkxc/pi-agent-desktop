# App-owned global compaction settings port

The existing authenticated GET/PUT `/api/compaction/settings` now depends on
`CompactionSettingsPort`: the app's policy writer/reader, and a global model
catalog observation (candidate identities, labels, price-confirmed flag and
the optional default-model threshold summary). SDK settings, provider models,
credentials and runtime objects stay behind the existing model runtime adapter.
The threshold policy itself consumes a structural settings interface; the
generic proxy preserves the caller's concrete manager, including non-compaction
methods and identity. Tests use real Pi managers and the actual routes.

The global catalog previously built session services with the agent directory
as its cwd, but trusted that as a project by default. A nested
`agentDir/.pi/settings.json` could override the globally selected model's
compaction numbers; a nested project extension actually ran during a GET.
The isolated repro used a global per-model reserve of 32,000 on a 128,000
context window. The incorrect project override of 1,000 reported a 127,000
trigger (99.21875%). The corrected endpoint reports 96,000 (75%) and does not
execute the nested project extension. Genuine global extensions still run.
Only the explicitly global catalog constructor uses `projectTrusted: false`;
project session assembly and its legitimate trust-controlled settings priority
are unchanged, including per-model overrides over ordinary compaction values.

This is a scope correction, not a new threshold algorithm: balanced, long,
native, explicit reserve, explicit keepRecent, size-floor fallbacks, model
filtering, price-confirmation and stored policy normalization remain the
existing implementations. An invalid SDK token setting hides the threshold
hint, not the policy or candidate list. SDK catalog errors become the existing
generic unavailable hint. PUT remains an origin/JSON guarded, validated partial
patch to the single existing application settings writer; unknown policy and
unrelated sibling settings survive. Malformed files are not overwritten and
the route no longer returns raw IO/parser text. Concurrent HTTP patches in
one server are verified to merge; no new cross-process writer lock or
crash-recovery guarantee is claimed. No provider requests or actual user
credentials/files were used for the tests.
