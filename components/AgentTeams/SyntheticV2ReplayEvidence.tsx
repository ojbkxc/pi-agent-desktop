"use client";

import { useId, useMemo, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { selectNativeV2ReceiptView, type NativeV2ReceiptView } from "@/lib/team-contract/native-v2-probe";

const PAGE_SIZE = 20;
type Ready = Extract<NativeV2ReceiptView, { status: "ready" }>;
type Receipt = Ready["receipt"];
type TaskState = Receipt["taskStates"][number]["state"]["state"];
type MemberRole = Receipt["plan"]["members"][number]["role"];
type EventType = Receipt["events"][number]["envelope"]["command"]["type"];

const STATE_LABEL: Record<TaskState, string> = {
  pending: "teams.syntheticReplay.pending",
  admitted: "teams.syntheticReplay.admitted",
  reported: "teams.syntheticReplay.reported",
  accepted: "teams.syntheticReplay.accepted",
  rejected: "teams.syntheticReplay.rejected",
};
const ROLE_LABEL: Record<MemberRole, string> = {
  lead: "teams.syntheticReplay.lead",
  worker: "teams.syntheticReplay.worker",
  reviewer: "teams.syntheticReplay.roleReviewer",
};
const EVENT_LABEL: Record<EventType, string> = {
  admit_task: "teams.syntheticReplay.admitEvent",
  report_result: "teams.syntheticReplay.reportEvent",
  accept_result: "teams.syntheticReplay.acceptEvent",
  reject_result: "teams.syntheticReplay.rejectEvent",
};

function StateBadge({ state }: { state: TaskState }) {
  const { t } = useI18n();
  return <span className="v2-pill" data-state={state}>{t(STATE_LABEL[state])}</span>;
}

/** Bounded presentation for verified arrays. Navigation changes only this
 * disclosure's local page; it never selects or executes a journal command. */
function PagedList<T>({ rows, empty, getKey, render, className = "v2-list" }: {
  rows: readonly T[]; empty: string; getKey: (row: T) => string;
  render: (row: T) => ReactNode; className?: string;
}) {
  const { t } = useI18n();
  const [page, setPage] = useState(0);
  const id = useId();
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  if (!rows.length) return <p className="v2-muted">{empty}</p>;
  return (
    <>
      <ol className={className} id={id} start={current * PAGE_SIZE + 1}>
        {rows.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(row => (
          <li className="v2-card" key={getKey(row)}>{render(row)}</li>
        ))}
      </ol>
      {pages > 1 && <div className="v2-actions">
        <button type="button" className="agent-teams-timeline-button" aria-controls={id}
          disabled={current === 0} onClick={() => setPage(n => Math.max(0, n - 1))}>{t("teams.syntheticReplay.previous")}</button>
        <span role="status" className="v2-muted">{t("teams.syntheticReplay.page", { current: current + 1, total: pages })}</span>
        <button type="button" className="agent-teams-timeline-button" aria-controls={id}
          disabled={current === pages - 1} onClick={() => setPage(n => Math.min(pages - 1, n + 1))}>{t("teams.syntheticReplay.next")}</button>
      </div>}
    </>
  );
}

function VerifiedReceipt({ view }: { view: Ready }) {
  const { t } = useI18n();
  const { receipt, counts } = view;
  const states = useMemo(() => new Map(receipt.taskStates.map(task => [task.taskId, task.state])), [receipt.taskStates]);
  const roles = useMemo(() => new Map(receipt.plan.members.map(member => [member.memberId, member.role])), [receipt.plan.members]);
  const total = receipt.plan.tasks.length;

  return <>
    <p className="v2-notice" data-testid="v2-native-source">{t("teams.syntheticReplay.provenance")}</p>
    <dl className="v2-summary">
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.accepted")}</dt><dd data-testid="v2-accepted">{counts.accepted}/{total}</dd></div>
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.reported")}</dt><dd data-testid="v2-reported">{counts.reported}</dd></div>
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.rejected")}</dt><dd data-testid="v2-rejected">{counts.rejected}</dd></div>
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.occupied")}</dt><dd data-testid="v2-occupied">{receipt.occupiedSlots}/{receipt.plan.maxConcurrentTasks}</dd></div>
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.revision")}</dt><dd data-testid="v2-revision">{receipt.revision}</dd></div>
    </dl>
    {total > 0 && <progress className="v2-progress" aria-label={t("teams.syntheticReplay.accepted")} value={counts.accepted} max={total} />}
    <p className="v2-notice">{t("teams.syntheticReplay.occupiedNote")}</p>
    <details className="v2-section" data-testid="v2-provenance">
      <summary>{t("teams.syntheticReplay.scope")}</summary>
      <dl className="v2-definition">
        {([
          ["teams.syntheticReplay.fixture", receipt.scope.fixtureId],
          ["teams.syntheticReplay.team", receipt.scope.teamId],
          ["teams.syntheticReplay.incarnation", receipt.scope.incarnationId],
          ["teams.syntheticReplay.request", view.requestId],
          ["teams.syntheticReplay.genesis", receipt.scope.planSha256],
          ["teams.syntheticReplay.head", receipt.headSha256],
        ] as const).map(([key, value]) => <div key={key}><dt>{t(key)}</dt><dd><code>{value}</code></dd></div>)}
      </dl>
    </details>
    <div className="v2-grid">
      <section className="v2-section" aria-label={t("teams.syntheticReplay.tasks")} data-testid="v2-task-list">
        <h3>{t("teams.syntheticReplay.tasks")} ({total})</h3>
        <PagedList rows={receipt.plan.tasks} empty={t("teams.syntheticReplay.taskNone")} getKey={task => task.taskId} render={task => {
          // The verified consumer derived every task state. An omitted state
          // is never displayed as success or ready.
          const state = states.get(task.taskId);
          if (!state) return <p role="status">{t("teams.syntheticReplay.unavailable")}</p>;
          const dependencies = task.dependencyIds.map(id => ({ id, state: states.get(id) }));
          const waiting = state.state === "pending" && dependencies.some(dep => dep.state?.state !== "accepted");
          const rejectedDependency = waiting && dependencies.some(dep => dep.state?.state === "rejected");
          return <div data-task-id={task.taskId} data-task-state={state.state}>
            <div className="v2-card-title">
              <h4><code>{task.taskId}</code></h4>
              <StateBadge state={state.state} />
            </div>
            <p className="v2-muted">{t("teams.syntheticReplay.owner")}: <code>{task.ownerId}</code></p>
            {dependencies.length ? <>
              <p className="v2-muted">{t("teams.syntheticReplay.dependency")}</p>
              <ul className="v2-deps">
                {dependencies.map(dep => <li key={dep.id} data-dependency-id={dep.id}>
                  <code>{dep.id}</code>{" "}{dep.state ? <StateBadge state={dep.state.state} /> : t("teams.syntheticReplay.unavailable")}
                </li>)}
              </ul>
            </> : <p className="v2-muted">{t("teams.syntheticReplay.noDependencies")}</p>}
            {waiting && <p className="v2-muted" data-testid="v2-dependency-wait">
              {t(rejectedDependency ? "teams.syntheticReplay.rejectedDependency" : "teams.syntheticReplay.waiting")}
            </p>}
            {"resultId" in state && <p className="v2-muted">{t("teams.syntheticReplay.result")}: <code>{state.resultId}</code></p>}
            {"reviewerId" in state && <p className="v2-muted">{t("teams.syntheticReplay.reviewer")}: <code>{state.reviewerId}</code></p>}
          </div>;
        }} />
      </section>
      <div className="v2-list">
        <section className="v2-section" aria-label={t("teams.syntheticReplay.members")} data-testid="v2-member-list">
          <h3>{t("teams.syntheticReplay.members")} ({receipt.plan.members.length})</h3>
          <PagedList rows={receipt.plan.members} empty={t("teams.syntheticReplay.unavailable")} getKey={member => member.memberId} render={member =>
            <div className="v2-card-title" data-member-id={member.memberId}><code>{member.memberId}</code><span className="v2-pill">{t(ROLE_LABEL[member.role])}</span></div>
          } />
        </section>
        <section className="v2-section" aria-label={t("teams.syntheticReplay.events")} data-testid="v2-event-list">
          <h3>{t("teams.syntheticReplay.events")} ({receipt.events.length})</h3>
          <PagedList rows={receipt.events} empty={t("teams.syntheticReplay.eventNone")} getKey={event => String(event.revision)} render={event => {
            const { command, actorId } = event.envelope;
            const role = roles.get(actorId);
            return <div data-event-revision={event.revision}>
              <div className="v2-card-title"><h4>{t(EVENT_LABEL[command.type])}</h4><span className="v2-pill"><code>#{event.revision}</code></span></div>
              <p className="v2-muted"><code>{command.taskId}</code></p>
              <p className="v2-muted">{t("teams.syntheticReplay.actor")}: <code>{actorId}</code>{role ? " · " + t(ROLE_LABEL[role]) : ""}</p>
              {"resultId" in command && <p className="v2-muted">{t("teams.syntheticReplay.result")}: <code>{command.resultId}</code></p>}
            </div>;
          }} />
        </section>
      </div>
    </div>
  </>;
}

/** Standalone development disclosure. Only the local native-probe consumer
 * can create a trusted selection. Never invokes native IPC, starts a team,
 * reads a real session, or mounts itself in the production workbench. */
export function SyntheticV2ReplayEvidence({ receiptResult, checking = false, embedded = false }: { receiptResult: unknown | null; checking?: boolean; embedded?: boolean }) {
  const { t } = useI18n();
  const titleId = useId();
  const view = useMemo(() => selectNativeV2ReceiptView(receiptResult), [receiptResult]);
  return (
    <section className="synthetic-v2-evidence" aria-labelledby={titleId} data-testid="synthetic-v2-replay-evidence">
      <header className="v2-header">
        <h2 id={titleId}>{t("teams.syntheticReplay.heading")}</h2>
        {!embedded && <span className="v2-pill">{t("teams.syntheticReplay.synthetic")}</span>}
      </header>
      <p className="v2-notice">{t("teams.syntheticReplay.notice")}</p>
      {checking ? <p className="v2-unavailable" role="status">{t("teams.syntheticReplay.loading")}</p>
        : view.status === "ready" ? <VerifiedReceipt key={JSON.stringify([view.requestId, view.receipt.scope, view.receipt.revision, view.receipt.headSha256])} view={view} />
          : <p className="v2-unavailable" role={view.status === "invalid" || view.status === "rejected" ? "alert" : "status"} data-testid="v2-unavailable">
            {t(view.status === "unsupported" ? "teams.syntheticReplay.unsupported"
              : view.status === "not-requested" ? "teams.syntheticReplay.notRequested"
                : (view.status === "invalid" && view.reason === "uncorrelated-reply") || (view.status === "rejected" && view.code === "scope_mismatch") ? "teams.syntheticReplay.identityMismatch"
                  : view.status === "invalid" || view.status === "rejected" ? "teams.syntheticReplay.invalidEvidence"
                  : "teams.syntheticReplay.unavailable")}
          </p>}
    </section>
  );
}
