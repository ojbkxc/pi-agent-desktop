# Model probe v1

The existing `POST /api/models-config/test` action now accepts the app-owned
`ModelProbeRequest` and runs the application evidence orchestrator in
`lib/model-probe.ts`. Its `ModelProbeSession` port reports only whether the
model declares reasoning, real response status/timing, failure category,
and whether the expected effort value was observed. The app no longer
receives SDK model objects, credential objects, raw request payloads or raw
provider response/errors. Opaque provider/model draft options are retained
for the compatibility adapter, including custom headers, model aliases,
provider protocol and map/compat settings.

`lib/model-probe-runtime.ts` is the Pi implementation. It uses the existing
app model runtime constructor and credential/endpoint helpers, with no new
SDK imports. Probe requests retain the per-request session id, actual SDK
preparation, 20-second timeout, 16-token cap, no SDK retries/cache retention,
baseline-first semantics, bounded two-way level probes, and the existing
off-effort fallback. A later level is accepted/rejected only when the actual
payload carries its mapped value in a reasoning/effort/thinking field.
An unrelated string (such as the same model ID) is not evidence. Unsupported,
skipped, not-sent and inconclusive results remain distinct; no probe rewrites
the user's model configuration.

The existing saved-vs-requested endpoint and local/private URL policy remains
in effect. Malformed/blank endpoint-bearing draft fields are now rejected
before runtime creation, and the resolved model's actual Base URL is checked
before sending. New endpoints use an isolated empty auth store and must have
their own explicit credential source; the SDK's implicit environment fallback
is not allowed to spend this machine's credential on a changed endpoint.
A local operator's explicit command/environment key reference remains
supported. Remote new-origin probes do not resolve such server-side key
references. Saved endpoints continue to inherit their existing credentials.
These checks do not claim DNS/redirect egress isolation: the existing URL
guard checks literal addresses, and provider transport remains the SDK's.

Temporary model-test and discovery config files containing draft/stored
credentials are created exclusively with private permissions and removed
after use. HTTP status/failure class remains available, but arbitrary upstream
text/errors may echo credentials and are not reflected. The requested
canonical `OK` can be displayed when genuinely returned; other non-error
responses report successful connectivity without claiming OK or displaying
arbitrary response text.

Tests use isolated temporary credential stores, synthetic keys and mocked
transport (including an unexpected-network guard). They exercise actual SDK
headers, once-only command resolution, changed/saved endpoint credentials,
the implicit environment-key fallback, literal private-endpoint policy,
thinking-format positive and negative cases, first baseline/off retry,
concurrency, credential echo redaction, and private temp-file cleanup.
Existing SDK model-discovery tests now explicitly use an isolated offline
agent directory rather than a developer's real profile.
