# New session start v1

The existing `POST /api/agent/new` endpoint now parses an application-owned
initial-session request and calls `NewSessionStarter`. Its compatibility
adapter exposes only a session id, the server-determined workspace kind, the
initial model reference/effective thinking level, and the existing opaque
command operation. No SDK manager, model object, authentication state,
system prompt or other full `get_state` fields cross the initial-state
projection. A genuine null (unknown) thinking level remains null, omitted
remains omitted, and an actual nonreasoning model reports off from the
runtime. No guessing from the request.

The adapter calls the existing session constructor with a unique per-request
key and the validated explicit model/level/tool options. It does not create
another model matcher or apply follow-up model/level commands. Existing
provider credentials, available-model predicates, enabledModels default/pin,
explicit model outside the enabled scope, deferred extension resolution,
model capability clamping and project trust remain the runtime's job.
The existing tool-selection persistence policy is unchanged; its append
operation is now described by a structural application port rather than a
SessionManager class.

Validation rejects invalid body/cwd/type, incomplete or nonstring model
references, invalid thinking level and malformed first-prompt/attachment
inputs before any session/runtime creation or chat-root creation. The same
image validator remains enforced at the runtime boundary. Project tool
selections are checked against the existing bare/modifier built-in tool
policy before start; chat requests still ignore all caller tool presets and
use the actual server-owned workspace policy. A non-directory cwd is
refused; a missing cwd keeps the documented typed reason. The HTTP request
authorization and Content-Type gates are unchanged. File-access root grant
and list-cache invalidation happen only after successful construction,
using the runtime's actual cwd (including a new chat's private folder).

The preflight rejection marker for prompts remains explicit until a command
has returned from the runtime's admission boundary. Ensure-session still
returns initial state and no command data/model request, including when an
extension's session_start is waiting for a UI dialog. Valid command payloads
and results remain opaque for compatibility with existing extensions.
Unexpected runtime errors keep the prior transport error behavior.

Actual API tests create temporary isolated synthetic model configuration and
settings in offline mode, fail on any network request, and use the real SDK
session initializer. They exercise malformed preflight with no allocated
runtime or chat folder, the default model and scoped pin, explicit nested
model ID, tool selection, nonreasoning capability, unavailable selected
model, and the restricted actual chat folder. The initial state contract
tests prove that raw SDK fields and credentials cannot leak through the
model/level projection.
