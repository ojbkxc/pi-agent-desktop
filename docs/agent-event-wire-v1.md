# Application-owned agent event wire v1

This names the existing browser SSE protocol, not an additional runtime or a
new on-wire version field. The production browser contract in
`lib/agent-event-contract.ts` has no direct Pi SDK import. The server adapter
`lib/agent-event-wire.ts` projects current SDK-shaped objects to it. The
compile-only `lib/agent-event-contract.test.ts` checks compatibility against
the installed SDK's types; changing the SDK cannot silently redefine the
application contract. It deliberately doesn't turn a browser event into a
command, permission, authentication decision, or worker dispatch.

## Existing frame semantics

- The transport starts with an SSE comment, not a readiness announcement.
  `connected` identifies the session and carries activity (`isStreaming`,
  `running`, optional `runState`), optional `epoch` + `seq`, and on a
  non-resumed snapshot the pending extension request IDs. Older handshakes
  without cursors are still supported.
- `message_start` establishes the assistant snapshot; non-assistant starts
  only need the role. `message_update` carries incremental
  `assistantMessageEvent`, with no mandatory SDK usage or cumulative partial
  message fields. Tool-call start/delta metadata can arrive late. The
  authoritative `message_end` remains the source of final content and usage.
- Terminal assistant-subtype payloads remain opaque at the incremental
  reducer, and unknown object event types/fields are carried on the open
  envelope without a whitelist. Unknown future deltas are not assumed
  rebuildable. Invalid JSON/non-event frames are ignored at the connection.
- `agent_end` is not a settled prompt. `agent_settled` and `prompt_done`
  describe distinct stages; optional `aborted` and `subagentsActive` evidence
  keeps its current semantics. Neither heartbeat nor a missing event implies
  either settlement. No code here changes tool approval or model execution.
- `heartbeat` is a real data event every 30 seconds.

## Replay cursor

`resume=<epoch>:<seq>` names the exact log generation plus its last
**delivered** sequence. The log numbers all events, keeps only retained
non-rebuildable events, and may leave sequence gaps for known rebuildable
deltas. The existing caps are 1,000 retained events and 4 MiB of serialized
UTF-8 bytes at insertion (not a claim about all process heap allocations).
An unknown generation, future sequence or evicted gap forces a full
snapshot. Tool result and codemode snapshot slimming remain unchanged.

A resumed `connected` frame advertises the **server's** high-water sequence
before it sends the retained replay frames. That number is not a delivery
acknowledgement: a lost connection midway through replay must resume after
the last numbered event actually delivered, not skip to the advertised
high-water mark. The browser therefore preserves its prior same-epoch cursor
on a resumed handshake and advances it only as numbered frames arrive. A
malformed or foreign resumed scope discards the point and falls back to a
fresh snapshot on the next connection. The existing non-resumed
snapshot-baseline convention is unchanged; it does not add a transactional
snapshot acknowledgement to v1.

Integration coverage uses synthetic in-memory log/SDK-shaped events, the
actual SSE stream producer and actual connection class. It deliberately
drops a replay after one event, verifies the second resume contains the
last delivered cursor, and observes the remaining distinct step/prompt/run
settlement frames. No user session, credential, model request, or live
runtime is needed.
