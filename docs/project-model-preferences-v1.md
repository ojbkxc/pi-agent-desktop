# Project model preferences v1

The existing HTTP list (`GET /api/models`) and explicit save-as-default
(`PUT /api/models/default`) use an application-owned
`ProjectModelPreferences` port. The request parser, saved-default edit, outcomes,
and the existing `ModelsData` response DTO carry only app data; no provider
runtime, raw credentials or SDK services leave the compatibility adapter.
The separate `DefaultPreferencesStorage` structural port keeps the global
settings persistence policy independent of the SDK's settings class.

`project-model-preferences-runtime.ts` is the Pi implementation. Both
operations construct the same fresh project-trusted services through the
app runtime factory, preserving the Google provider exclusion, llama.cpp
registration, credential filters and SDK scope/glob/pinned-thinking resolver.
The listing still returns the existing names, provider/model IDs, input
capabilities, supported thinking levels/maps, pins, warnings, and saved vs
effective defaults including chat-only settings. The existing per-cwd cache
and invalidation behavior remain unchanged. No network model call or session
execution is added.

A successful save means the chosen visible model and/or valid thinking level
was written to the global settings queue and flushed without errors. A trusted
project's override is a 409, a nonvisible model is a 404, malformed requests
are 400 before any path or storage operation, and untrusted origins/folders
remain refused. A corrupt trusted project/global settings file cannot
establish an effective preference and now fails closed rather than reporting
a successful write. Unexpected SDK/storage error details are not sent to the
client. This is not a new multi-process settings transaction; the existing SDK
persistence/lock mechanism stays in charge.

Tests exercise actual API handlers with isolated temporary project/model/settings
files and fake credentials in offline mode. They verify explicit unchanged
model credentials/config, pinned reasoning and saved preference roundtrip,
cache invalidation, unavailable selector model, trusted/untrusted project
scope, malformed requests/files, and typed error responses. Existing
trust/source-wiring guards now assert the shared adapter and both callers.
