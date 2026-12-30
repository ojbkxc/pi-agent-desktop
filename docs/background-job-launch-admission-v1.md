# Background job launch admission v1

This is the existing application-owned background command workflow, not a
new team scheduler or external execution path. The tool/API request and
normal completed/failed/stopped/timedout behavior are retained.

1. Before output creation or spawn, build the exact serialized candidate,
   validate its metadata, and admit at most 1 MiB minus 64 KiB of terminal
   headroom. JSON escaping and UTF-8 bytes count, including command/label,
   scope, path and tool/session identities. Error and signal strings are
   bounded at completion and the existing tail summary fits the reserve.
   All metadata writes and reads use the same 1 MiB bound. Oversized legacy
   records are left untouched; capacity refusal does not create a child.
2. Create the private log exclusively and the private initial v1 record
   exclusively, flushing the record before spawn. A first-receipt failure
   or collision causes no launch and cleans only this call's unlaunched
   output. A synchronous spawn failure cleans its own unlaunched intent/log.
3. The initial record has additive `launchUnconfirmed: true`. This is a
   persisted launch **intent**, not proof that a child exists. Immediately
   after a spawn returns, register its live handle and completion listeners
   before attempting the durable PID update. A successful PID update removes
   the marker. A failed update returns a non-retryable uncertain-ownership
   response, explicitly no durable PID claim, rather than hiding the already
   launched child behind a start error. The current process retains the stop
   handle and uses its captured agent directory/session identity.
4. A pending intent found after restart is not silently declared interrupted,
   continued, or replayed. It remains unresolved. For a live uncertain job,
   an explicit stop or existing timeout requests termination but keeps the
   handle until observed child exit; the stop API returns 409 pending instead
   of falsely reporting a terminal receipt. On observed exit the bounded
   terminal record clears the marker. If that commit fails, no durable
   resolution is asserted; the preceding intent remains available for manual
   reconciliation.

The child spawn and its PID receipt are not an atomic cross-process
transaction. A crash in that window (or failed PID update followed by
restart) may leave an unknown-running child; the persisted intent is
evidence of that uncertainty, not a way to reattach to or safely kill an
unknown PID. There is no automatic retry, process discovery, or replay.
A file fsync before launch is not a power-loss guarantee of the directory
entry. Existing confirmed-job process-tree stop and timeout behavior is
unchanged.

The start path has a narrow internal fake launch port for tests; production
always uses the existing shell resolver and spawn. Tests use only fake
children, synthetic metadata, real private filesystem records and actual
GET/stop handlers. They assert prevalidation/no spawn, occupied receipt
preservation, sync launch failure cleanup, a durable PID, launch
uncertainty on PID write failure, restart preservation, actual exit-based
cleanup, and bounded metadata. No actual shell, model or user command is
executed by these tests.
