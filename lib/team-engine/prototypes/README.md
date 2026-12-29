# Durable execution admission (isolated prototype)

This experiment is **not wired into production**. It uses only an explicitly
created fixture directory, no Pi runtime, no real worker, no network, and no
customer data. The existing in-process reservation/gate is unchanged.

## Protocol and invariants

The journal is a bounded versioned JSON snapshot keyed by explicit team +
incarnation. Mutations take one per-directory atomic mkdir lock, validate
the complete snapshot and exact identity, write an exclusive temporary file,
fsync it, rename, fsync the containing directory, then release the lock.
There is **no host/model await under that lock**.

| Step | Required evidence | Durable change |
| --- | --- | --- |
| Initialize | Explicit new fixture directory | Open epoch 1 |
| Reserve | Open exact epoch; unique operation ID | Reserved intent + unique token |
| Begin | Exact token, matching current open epoch, reserved status | Started intent |
| Invoke | Successful begin in this caller only | External effect; outside lock |
| Finish | Exact started token; confirmed receipt ID or explicit uncertainty | Confirmed or uncertain |
| Close | Exact current open epoch | Increment epoch; closing; all never-started reservations fenced |
| Drain | Exact closing epoch; no unresolved started/uncertain intent | Closed |
| Reopen | Exact closed epoch | Increment epoch; open |

The lock makes competing begin and close a serializable decision:
if close wins, reserve→begin cannot proceed, including after reopen (ABA).
If begin wins, the controller cannot observe a drained epoch until the
exact started intent acquires a confirmed receipt. Completion may be recorded
after close, but must match its original token. A lost begin response,
process crash, absent receipt, explicit unknown receipt, and abandoned lock
all fail closed; no operation ID is reissued. A timeout never means the
underlying operation was canceled, and a started record without a receipt is
unresolved regardless of process liveness. A confirmed transport receipt
does not imply that a worker finished execution or stopped: a production
controller would still need to reconcile actual host/session activity.

## Deliberate limits

- The experiment assumes cooperative callers and a trusted local POSIX
  filesystem with atomic same-directory rename and meaningful fsync.
  Network filesystems, symlinked ancestors, uncooperative file mutation,
  power-loss testing, and Windows durability are not certified.
- An orphaned lock is deliberately not stolen based on a PID, timestamp or
  lease. Linux supports an explicit reviewed recovery operation below; other
  systems and unverifiable locks remain blocked. An uncertain effect cannot
  be fabricated into a receipt or cleared by this API.
- Full-snapshot rewrites are bounded (4096 intents, 2 MiB). They keep
  idempotency evidence without automatic pruning. A real system needs a
  durable compaction/indexing policy and recovery/backup procedure before
  this cap is reached. The experiment is not a production storage choice.
- A caller that ignores a refused begin, invokes its effect more than once,
  lies about a receipt, or bypasses the gate is outside this protocol.
  Integration requires an auditable caller boundary and trustworthy
  receipts; this does not promise distributed exactly-once delivery.
- No runtime-control schema changes, new scheduler, or second writer were
  introduced. Process-local production reservation code remains unchanged.

## Explicit abandoned-lock review and recovery (Linux only)

Normal Linux transactions now persist owner metadata before accessing the
journal: process ID, procfs start ticks, boot ID, PID namespace and random
nonce. The procfs PID view must match the caller (no host/container PID
translation assumptions). Metadata and directory are synced before any
journal operation. Other POSIX hosts retain the ownerless, unrecoverable lock
behavior. Nothing attempts to signal the owner or infer death from age.

1. reviewAbandonedLock() is read-only. It demands exact team/incarnation
   journal evidence and proof that the specific owner is gone: same boot,
   same PID namespace, and absent PID or a different process start time.
   Permission failures, live/zombie owners, malformed or missing owner
   metadata, unfamiliar PID views and other boots/namespaces fail closed.
2. An operator explicitly reviews the returned nonce, directory/lock
   device+inode, journal digest, revision and epoch, then passes that exact
   object to recoverAbandonedLock(review). This is not a background
   stale-lock sweeper. A competing recovery takes a short exclusive claim
   under the old lock; stale review or changed identity fails closed.
3. Recovery rechecks owner death and journal bytes immediately at commit,
   increments the epoch and revision, forces an open journal to closing,
   and cancels only reserved (never begun) intents. Started and explicitly
   uncertain records are preserved. The replacement journal is synced
   before the old lock directory is atomically archived. No old lock name
   is removed after archive rename, so another owner's new lock is not
   deleted. An existing closing/closed journal is fenced again as well.
4. A separate successful drain and explicit reopen are necessary. If recovery
   itself crashes after taking its claim, or the owner crashed before its
   metadata became durable, this prototype intentionally blocks for manual
   reconciliation. It does not recursively steal recovery claims.

This is proof relative to trusted, cooperative local filesystem writers
and Linux process identity evidence, not an adversarial security boundary.
An operator cannot manufacture transport receipts through this API, and
missing synthetic effect markers are not proof that a started intent never
ran. Cross-host/process-namespace migration, Windows recovery, filesystem
corruption attacks, and actual power-loss durability remain unverified.
The extra owner fsyncs also increase cost; the previous benchmark is not a
measurement of this recovery-enabled version.

## Worker admission observation (read-only)

The synthetic admission journal optionally binds the original intent/token to
an exact worker ID, session ID, and generation. Legacy unbound intents remain
readable by the storage prototype, but cannot produce scoped worker evidence.
An operation ID is still globally unique inside one incarnation: changing a
worker/session/generation does not turn it into a different operation.

worker-admission-view.ts maps a bounded canonical serialized journal and
exact query (team/incarnation, currently observed epoch/revision, original
intent epoch, operation/reservation ID and worker/session/generation) to a
small discriminated result:

| Durable observation | Classification | Only reported next action |
| --- | --- | --- |
| Reserved or fenced before begin | reconcile-only | inspect |
| Current open epoch has durable begin | started | wait-or-reconcile |
| Begin belongs to prior/closing epoch | unknown | reconcile |
| Explicit uncertain receipt | unknown | reconcile |
| Exact confirmed receipt | settled | read-receipt |
| Malformed, stale, absent, unbound or different target | rejected | none |

Started means **durable admission begin only**, not live worker, actual host
invocation, task execution, or completion. Settled means a recorded transport
receipt, not result acceptance. An exact duplicate confirmed receipt is
acknowledged without a new write or revision; conflicting receipts are
blocked. A closed/changed epoch, absent receipt or unknown result never
authorizes automatic retry, dispatch, or reconstruction of a missing worker.

The pure decoder accepts only bounded canonical JSON strings; rejects object
getters, duplicate keys, extra fields, malformed and stale payloads; and
returns no host handle, effect callback or dispatch token. It describes the
snapshot it is given, not its cryptographic provenance: callers must supply
a genuine reviewed snapshot from the actual prototype. A fabricated
structurally valid snapshot is not independently authenticated by this view.

Pressure is visible as reserved/started/uncertain counts and bounded history.
The journal also rejects new reservations at 64 unresolved intents under its
existing short transaction lock (including unbound requests), independently
of the view. Settled receipts remain readable at capacity. This conservative
fixture limit is not a benchmark-derived production concurrency setting.

## Operator reconciliation and recovery summary (read-only)

worker-reconciliation.ts compares an exact current journal observation and
original scoped token against independently acquired canonical receipt bytes
and an independently pinned SHA-256. It distinguishes absent/invalid proof,
digest mismatch, old observation epoch/revision, foreign team/incarnation/
operation/reservation/worker/session/generation, uncertain receipt, conflicting
receipt ID, and impossibly confirmed receipt against a never-begun intent.

Only an independently correlated receipt matching an already settled durable
record yields a correlated report. An exact external confirmation against a
started or unknown journal record yields reconcile-only: it does **not** promote
the journal to settled, clear unresolved capacity, accept a task result, or allow
retry. The report includes neither proof contents, raw receipt IDs, evidence IDs,
nor reservation token. The operator can retrieve the separately pinned proof.
The digest protects byte integrity/correlation against the supplied independent
pin; it is not a signature or source-authentication mechanism. Production
integration would require trusted capture of the actual host/transport receipt,
durable custody and explicit policy for reconciliation.

worker-recovery-summary.ts groups by exact worker ID + session ID + generation,
retaining unbound legacy evidence as distinct counts. It reports reserved,
durable begin, old-epoch unknown, explicit uncertain, confirmed transport
receipts and never-begun counts, unresolved capacity, and receipt-only progress
(the denominator includes every intent, not planned tasks). Empty progress is
null. Pages contain at most 64 exact target rows, deterministically ordered;
the total counts, capacity, unbound counts and number of target groups are
present on every page. A changed snapshot epoch/revision rejects pagination
rather than combining stale pages. No operation/receipt/reservation IDs or
prompt/output text is included in aggregate rows. This is not actual task
completion, acceptance, live worker activity or dispatch authorization.

Reference comparison (read-only, no upstream code copied):

- Orca 816325ec9236003c93ab441cb6477c73f08cd2b0:
  mobile/src/mobile-web-shell/host-bridge/bridge-host-frames.ts lines 6–14
  distinguishes native handoff from page receipt/consumption; its
  src/main/bots/skills/bot-worker-turn-skills.ts lines 42–50 and 61–71 fence
  a delayed callback against session generation. This prototype similarly
  separates intent/receipt and pins original worker generation, but does
  not claim Orca's runtime compatibility or reuse its APIs.
- Pi d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb:
  packages/coding-agent/src/modes/rpc/rpc-mode.ts lines 324–336 rebinds
  subscriptions and separately observes agent_settled and stdout backpressure.
  This reinforces not reading transport receipt as task/agent settlement;
  the synthetic report does not implement Pi's actual runtime events.

## Repeatable offline checks

    node --test lib/team-engine/prototypes/durable-admission.test.mjs lib/team-engine/prototypes/worker-admission-view.test.mjs lib/team-engine/prototypes/worker-reconciliation.test.mjs
    node lib/team-engine/prototypes/durable-admission.bench.mjs

Tests fork real local Node processes, use temporary directories, simulate
a transport effect as a fixture-only line append, race duplicate reservations,
close across a held start, kill only the fixture child after durable begin,
reject abandoned-lock stealing, race explicit death-proven recovery, reject
ownerless/stale-review recovery and crash after durable begin, reject
malformed/foreign state, verify
independent teams can progress, and read a separately fsynced synthetic transport
receipt from a child before/after journal finish (including child crash). The microbenchmark measures complete
reserve→begin→finish journal cycles in one process with serial or four
independent concurrent teams. It excludes host latency and provides only
small-file local-filesystem evidence, not production throughput.
