# Enabled-model preferences v1

The existing `GET/PUT /api/models/enabled` API now uses the application-owned
`EnabledModelsPreferences` port and parsed command union in
`lib/enabled-models-commands.ts`. HTTP handlers own request/response validation
and folder access; the application command uses existing minimal-edit policy
and a resolver port against one fixed available-model snapshot. For provider
operations the adapter supplies its exact references, not bare model names.
The SDK implementation remains in `lib/enabled-models-runtime.ts` and owns
provider/credential availability, alias/fuzzy/glob/pin resolution, project
trust and settings storage. No SDK model, runtime, or credential object is
returned by the port. No provider matching logic has been duplicated.

The global editor's catalog intentionally retains the same global extension
runtime, deferred model records and stored-credential filter as before.
Project-specific settings can shadow the global selection only after the
project is trusted; the editor remains read-only in that case. Existing
response shape, model references (including slash-containing IDs), context
budgets, custom/builtin providers, stale entries, resync, prune, clear and
last-model refusal remain intact.

Three concrete correctness boundaries:

- A model's first occurrence determines its thinking pin, including the
  first occurrence with **no** pin. A later pinned glob no longer displays a
  false higher thinking selection contrary to the actual SDK picker.
- Full command validation precedes opening providers/settings. Malformed
  trusted project/global settings and non-string pattern arrays refuse both
  reads and writes, including unchanged toggles, rather than reporting a
  verified global scope that could not be read. Unexpected SDK/storage
  details are not reflected back in error responses.
- Mutations to the same global settings file serialize in-process across
  project folders. Every command reads its predecessor's committed state,
  persists/flushes through the SDK, and invalidates the picker cache after
  a changed write. This is not a new cross-process CAS or transactional
  models.json+settings.json migration; existing SDK file locking/persistence
  handles the physical write, and concurrent external writers are not
  guaranteed to merge the same setting.

Actual GET/PUT tests use isolated temporary synthetic catalogs/credentials
in offline mode. They compare editor and picker scope/pins, issue two
concurrent mutations from different authorized folders, validate alias
resync and stale/pin retention and verify trusted/untrusted/invalid settings
with original bytes unchanged. No production account/model request or user
settings are involved.
