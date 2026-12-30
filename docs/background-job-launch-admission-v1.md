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

### Active receipt loss and readback

The in-process launch handle pins the original v1 identity and latest launch receipt.
GET detail/list and model inspection overlay an explicit unresolved running observation
if the durable receipt is missing, damaged or belongs to a different launch under the
same UUID. This is **process-local observation**, not a new durable receipt; PID is
withheld and inspection neither recreates the file nor launches another child. A stop
in that condition requests termination once, then remains unresolved until observed
exit. The tool does not describe this as a missing or finished job. For a current
matching receipt, normal readback is unchanged. Active handles are scoped to the
agent directory captured at launch (resolved absolute path).

Terminal writes require the original launch identity, running state and same durable
launch acknowledgment, not merely the filename/UUID. A missing/foreign record is
not repaired or overwritten and no terminal notification is emitted on persistence
failure. This is a process-local comparison, not a cross-process filesystem CAS;
external concurrent replacement after validation is not prevented. Once the process
restarts, a deleted receipt cannot be reconstructed. The surviving original unresolved
intent, if present, remains the only durable uncertainty evidence. No automatic
resubmission, kill by stale PID, or scan of other profiles is introduced.

### Retention and startup ownership

Terminal-history retention asks the owning runtime for its current profile's
live UUIDs before planning deletion. Those UUIDs are excluded from both the
terminal count and deletion even if a damaged/replaced receipt says "completed".
The production startup sweep likewise excludes locally held UUIDs before it
considers orphan settlement. Surviving unresolved launch intents are not
terminal history and are never retention candidates.

Housekeeping scans directory entries and bounded record descriptors one at a
time. The retention plan stores only UUID, bounded timestamps and an exact
raw-byte SHA-256 fingerprint including descriptor identity and metadata. Records
with overlong legacy timestamps are preserved rather than truncated into an
arbitrary order. Normal terminal retention remains newest first (finishedAt,
then startedAt; IDs break exact ties). Before removal the same terminal
fingerprint must still be present. Only a successful metadata unlink counts as
a pruned ID and permits log removal; if unlink is refused, the log is retained.
A failed log unlink may leave an orphan log and is not proof of full deletion.
There is no automatic destructive orphan-log sweep.

These are application-process ownership checks and bounded pre-delete
revalidation, not native filesystem transactions or a cross-process CAS.
Directory scanning still takes time proportional to the number of records;
the full historical GET response is unchanged. No process is launched or
recovered by retention.

### Recovery without a local process handle

A surviving running record does not establish ownership in the current service.
The HTTP and tool readback project such a record through the existing
`launchUnconfirmed` warning, omit any stale PID and terminal fields, and explain
that execution/exit and ownership are unconfirmed. The original durable receipt
is unchanged. Stop responds with explicit non-retryable uncertainty, not
"nothing running"; no PID-based reattachment or signal is authorized by that
receipt. The same warning applies to the list and detail views.

During startup, a valid positive signed-32-bit PID is checked only with a
signal-zero existence probe. ESRCH alone allows interrupted classification for
a PID-bearing legacy/confirmed receipt; normal return, EPERM, malformed PID,
or other probe failure preserve running and unknown ownership. Existence
does not prove the original process (PIDs can be reused), and absence does
not prove successful command execution or that all descendants exited. The
existing pre-intent v1 no-PID interrupted fallback is retained for
compatibility, but its reason explicitly says exit is not confirmed. New
unconfirmed launch intents always remain unresolved. Before writing interrupted,
the exact raw-byte/identity fingerprint observed before the probe is checked
again; a changed record is not overwritten. This remains a check before
write, not a cross-process filesystem CAS.
