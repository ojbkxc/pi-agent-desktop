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
  lease. It requires distinct manual reconciliation. An uncertain effect
  cannot be fabricated into a receipt or cleared by this API.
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

## Repeatable offline checks

    node --test lib/team-engine/prototypes/durable-admission.test.mjs
    node lib/team-engine/prototypes/durable-admission.bench.mjs

Tests fork real local Node processes, use temporary directories, simulate
a transport effect as a fixture-only line append, race duplicate reservations,
close across a held start, kill only the fixture child after durable begin,
reject abandoned-lock stealing, reject malformed/foreign state, and verify
independent teams can progress. The microbenchmark measures complete
reserve→begin→finish journal cycles in one process with serial or four
independent concurrent teams. It excludes host latency and provides only
small-file local-filesystem evidence, not production throughput.
