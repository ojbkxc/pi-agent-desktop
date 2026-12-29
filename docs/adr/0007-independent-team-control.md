# Team control owned by pi-agent-desktop

Status: incremental design; not a declaration of completed migration.

The desktop application is a product in its own right, not merely a mirror of
the upstream web wrapper. Preserve existing Pi session/extension compatibility
while separating team coordination decisions from the implementation of the Pi
runtime. Do not fork every dependency preemptively.

## Reference and boundaries

- Pi (earendil-works/pi at d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb):
  retain the session runtime and provider/extension interfaces; do not bind
  durable task acceptance to a model turn.
- Orca (stablyai/orca at 3ae3ba04cf2a4c9b06638d701617ebb68f1a9f56),
  `src/shared/orchestration-session-workers.ts`: distinguish dispatch state,
  reported activity and host liveness. An unreachable host is not an exited
  worker; an idle turn is not accepted task completion.
- Existing desktop `docs/agent-teams-design.md`: preserve named workers,
  shared tasks, coordinator approvals, independent acceptance and bounded
  concurrency. No requirement to inherit every upstream product decision.

## Delivery order

1. Evidence-based lifecycle operations. Stop/reclaim must include workers that
   only exist in lifecycle state, reject corrupt state, and refuse false
   success when runtime evidence or member identity does not match. The UI
   consumes the result rather than inferring success from an HTTP flag.
2. Extract a narrow desktop-owned team execution port (lookup, launch, deliver,
   stop, observe). Keep the Pi adapter as the first implementation, and make
   status snapshots read-only. No get-or-create call in read or stop paths.
3. Introduce a durable dispatch ledger with stable team, task, assignment and
   attempt IDs; persist the intended action before execution; reconcile
   ambiguous delivery after restart instead of blindly retrying it. Distinguish
   worker result from independently accepted delivery.
4. Add explicit model/permission/worktree boundaries, bounded slots, cancellation
   and recovery tests. Never globally default to a different model or escalate
   a worker's permissions silently.
5. Move the UI to the desktop-owned projection incrementally: task board,
   dispatch progress, blockers, receipts, and acceptance. Preserve existing
   sessions and data via additive migration and rollback.

Acceptance for each phase: unit and route tests, actual runtime tests using a
non-billable test model, desktop/mobile layout checks, and CI. No claimed
production readiness or full upstream decoupling until those gates pass.

## Product principles

- Surface unreadable or inconsistent persisted records as an actionable
  blocker, rather than quietly presenting a fresh empty configuration.
- Keep a single primary workflow area with status, next action and recovery
  controls; group advanced settings and explain disabled controls.
- Keep live status responsive while recovery runs, and make queues, interrupted
  work and manual acceptance visible. Persist settings separately from the
  dispatch ledger; a settings update must never reset task history.
- Keep desktop theme and interaction tokens consistent across panels, honor
  reduced-motion preferences, and avoid adding parallel UI entry points for
  the same action.

## Second implementation round

- Manual assignment admission distinguishes confirmed rejection from unknown delivery;
  unknown receipts require reconciliation rather than replay. Mailbox injection and
  acknowledgement remain owned by the bus, not a second direct wake path.
- Approval delivery rechecks the plan identity, revision and the lead; a host
  completion receipt belongs to its current execution token, not to a reused
  session ID. Neither is a cross-process exactly-once guarantee.
- Runtime controls and dispatch recommendations fail closed on unreadable durable
  records. Replay (even the newest pinned frame) has read-only controls; stale
  team data cannot authorize live actions. The E2E fixture covers desktop and
  narrow viewport interaction without sending live model requests.
