# Pinned session role admission

The application owns the v1 `pinned-sessions.json` settings and the
router/worker roles. PUT keeps its existing `{sessionId, role, note?}`
shape, but the session must now have evidence of its identity:

- a current, live wrapper whose own session ID agrees with the lookup key
  (this includes a session that has not yet flushed its first message); or
- a file resolved by the existing application's session index, whose actual
  bounded session header agrees with the requested ID and whose target is a
  regular file.

The asynchronous lookup supplies a candidate, then the route checks the
identity synchronously immediately before the persistence command. A live
wrapper replaced after its initial observation does not authorize the pin.
A stale, missing or foreign-header path returns 404 without writing the pin
file or registering liveness. No caller path is accepted. No agent session
is created, resumed, or opened to verify a target, and the admission check
only reads the bounded header, rather than loading a session transcript. No
extension, tool or model invocation is needed. The ordinary session index
may perform its existing metadata scan/cache maintenance on a miss. This is
identity validation against the current local catalogue, not a durable
incarnation ID or a cross-process lock against external file replacement.

GET remains read-only and still reports process-local liveness registration,
not execution or completion. Existing persisted pins, including an orphan,
remain visible and removable; no automatic pruning or new wake/scheduler
behavior is added. A missing DELETE does not create or rewrite a settings
file but reconciles registrations as before. Recovery from a damaged pin
file, v1 JSON structure, router guide, worker behavior, role changes and
original timestamps remain unchanged. The pure store continues to support
trusted internal restoration and tests without an application session lookup.

The store uses the shared application-owned `defaultAgentDir()` resolver
rather than importing Pi's SDK. A real SDK fixture verifies the dynamic
profile path, including file URLs. Route fixtures use synthetic headers or
a genuine unflushed SDK SessionManager with a fixture wrapper, never a model
session or real user data. They check original transcript bytes, rejected
and accepted identity, persistence, and actual liveness registration.
