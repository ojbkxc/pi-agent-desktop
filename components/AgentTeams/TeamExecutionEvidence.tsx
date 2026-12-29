"use client";

import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { decodeTeamExecutionSnapshot, type TeamExecutionSnapshotV1, type WorkerProjectionV1 } from "@/lib/team-contract/worker-projection";
import { validateNativeProjection, type NativeProjectionValidation } from "@/lib/team-contract/native-validate";
import type { TeamWorkbenchSnapshot } from "@/lib/agent-teams-swimlane";

const FRESHNESS_MS = 30_000;
const PAGE_SIZE = 20;

/** Only the team identity may authorize association. Null incarnation evidence
 * is shown as unbound legacy data; it must not be relabeled from the current roster. */
export function decodeScopedExecution(value: unknown, teamId: string, incarnationId: string): TeamExecutionSnapshotV1 {
  const evidence = decodeTeamExecutionSnapshot(value);
  if (evidence.teamId !== teamId || (evidence.incarnationId !== null && evidence.incarnationId !== incarnationId)) {
    throw new Error("Execution evidence identity mismatch");
  }
  return evidence;
}

type EvidenceState =
  | { kind: "idle" | "loading" | "unavailable" }
  | { kind: "ready"; data: TeamExecutionSnapshotV1; receivedAt: number };

function rowKey(row: WorkerProjectionV1): string {
  return JSON.stringify([row.workerId, row.taskId, row.assignmentId, row.attemptId]);
}

/** A read-only disclosure within the existing workbench, not another control
 * surface. Fetch on explicit open/refresh; do not mix current evidence with replay. */
export function TeamExecutionEvidence({
  snapshot, enabled,
}: { snapshot: TeamWorkbenchSnapshot; enabled: boolean }) {
  const { t, locale } = useI18n();
  const teamId = snapshot.team.id.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
  const { incarnationId } = snapshot.team;
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState(0);
  const [state, setState] = useState<EvidenceState>({ kind: "idle" });
  const [stale, setStale] = useState(false);
  const [page, setPage] = useState(0);
  const [validation, setValidation] = useState<NativeProjectionValidation["status"] | "checking" | null>(null);
  const requestEpoch = useRef({ value: 0 });

  useEffect(() => {
    const scope = requestEpoch.current;
    const epoch = ++scope.value;
    if (!open || !enabled) return;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    // An obsolete or failed retrieval is not current evidence.
    setState({ kind: "loading" });
    setStale(false);
    setPage(0);
    setValidation(null);
    void (async () => {
      try {
        const response = await fetch(`/api/teams/${encodeURIComponent(teamId)}/execution`, {
          cache: "no-store", method: "GET", signal: controller.signal,
        });
        if (!response.ok) throw new Error("Execution evidence unavailable");
        const data = decodeScopedExecution(await response.json(), teamId, incarnationId);
        if (scope.value !== epoch) return;
        if (controller.signal.aborted) throw new Error("Execution evidence timed out");
        setState({ kind: "ready", data, receivedAt: Date.now() });
      } catch {
        if (scope.value === epoch) setState({ kind: "unavailable" });
      } finally {
        window.clearTimeout(timeout);
      }
    })();
    return () => {
      ++scope.value;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [open, enabled, request, teamId, incarnationId]);

  useEffect(() => {
    if (!enabled || !open || state.kind !== "ready") return;
    const timeout = window.setTimeout(() => setStale(true), Math.max(0, state.receivedAt + FRESHNESS_MS - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [enabled, open, state]);

  const unknown = t("teams.execution.unknown");
  const data = state.kind === "ready" ? state.data : null;
  const bound = data?.incarnationId === incarnationId;
  const received = state.kind === "ready" ? new Date(state.receivedAt).toLocaleString(locale) : "";
  const visible = enabled && open && data !== null;
  const count = data?.workers.length ?? 0;
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  const value = (id: string | null) => id ?? unknown;
  const refresh = () => {
    setState({ kind: "loading" });
    setValidation(null);
    setRequest(n => n + 1);
  };
  const validate = async () => {
    if (!data || !enabled || !open || stale || validation === "checking") return;
    const epoch = requestEpoch.current.value;
    setValidation("checking");
    const result = await validateNativeProjection(JSON.stringify(data)).catch(() => ({ status: "unavailable" } as const));
    if (requestEpoch.current.value === epoch) setValidation(result.status);
  };

  return (
    <details className="agent-teams-execution-evidence" data-testid="team-execution-evidence"
      open={open} onToggle={(event) => {
        const next = event.currentTarget.open;
        if (!next) {
          ++requestEpoch.current.value;
          setState({ kind: "idle" });
          setValidation(null);
        }
        setOpen(next);
      }}>
      <summary>{t("teams.execution.heading")}</summary>
      {open && (
        <div className="agent-teams-evidence-content">
          <p className="agent-teams-evidence-note">{t("teams.execution.explain")}</p>
          {!enabled ? (
            <p role="status">{t("teams.execution.historical")}</p>
          ) : (
            <>
              <div className="agent-teams-evidence-controls">
                <button type="button" className="agent-teams-timeline-button" disabled={state.kind === "loading"}
                  onClick={refresh}>{t("teams.execution.refresh")}</button>
                {state.kind === "loading" || state.kind === "idle" ? <span role="status">{t("i18n.loading")}</span>
                  : state.kind === "unavailable" ? <span role="status">{t("teams.execution.unavailable")}</span>
                    : <span role="status">{t(stale ? "teams.execution.stale" : "teams.execution.retrieved", { time: received })}</span>}
              </div>
              {visible && (
                <>
                  <p className="agent-teams-evidence-note" data-testid="team-execution-source">
                    {data.revision === null ? t("teams.execution.legacy") : t("teams.execution.revision", { revision: data.revision })}
                    {!bound && <> · {t("teams.execution.unbound")}</>}
                  </p>
                  <div className="agent-teams-evidence-controls">
                    <button type="button" className="agent-teams-timeline-button" disabled={stale || validation === "checking"}
                      onClick={() => void validate()}>{t("teams.execution.validate")}</button>
                    {validation && <span role="status">{t(`teams.execution.validation.${validation}`)}</span>}
                  </div>
                  {count === 0 ? <p>{t("teams.execution.empty")}</p> : (
                    <ul className="agent-teams-evidence-list">
                      {data.workers.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(row => {
                        const member = bound ? snapshot.members.find(m => m.id === row.workerId) : undefined;
                        const ticket = bound ? snapshot.tickets.find(task => task.id === row.taskId) : undefined;
                        return (
                          <li key={rowKey(row)} className="agent-teams-evidence-row">
                            <h4>{member?.name ?? row.workerId}</h4>
                            <dl>
                              <div><dt>{t("teams.execution.task")}</dt><dd>{ticket?.subject ?? value(row.taskId)}</dd></div>
                              <div><dt>{t("teams.execution.delivery")}</dt><dd>{t(`teams.execution.delivery.${row.delivery}`)}</dd></div>
                              <div><dt>{t("teams.execution.host")}</dt><dd>{t(`teams.execution.host.${row.host}`)}</dd></div>
                              <div><dt>{t("teams.execution.activity")}</dt><dd>{t(`teams.execution.activity.${row.activity}`)}</dd></div>
                              <div><dt>{t("teams.execution.result")}</dt><dd>{row.resultId ? t("teams.execution.resultIdentified") : unknown}</dd></div>
                              <div><dt>{t("teams.execution.acceptance")}</dt><dd>{t(`teams.execution.acceptance.${row.acceptance}`)}</dd></div>
                            </dl>
                            <details className="agent-teams-evidence-ids">
                              <summary>{t("teams.execution.identities")}</summary>
                              <dl>
                                <div><dt>{t("teams.execution.workerId")}</dt><dd>{row.workerId}</dd></div>
                                <div><dt>{t("teams.execution.taskId")}</dt><dd>{value(row.taskId)}</dd></div>
                                <div><dt>{t("teams.execution.assignmentId")}</dt><dd>{value(row.assignmentId)}</dd></div>
                                <div><dt>{t("teams.execution.attemptId")}</dt><dd>{value(row.attemptId)}</dd></div>
                                <div><dt>{t("teams.execution.resultId")}</dt><dd>{value(row.resultId)}</dd></div>
                                <div><dt>{t("teams.execution.reviewerId")}</dt><dd>{value(row.reviewerId)}</dd></div>
                              </dl>
                            </details>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {pages > 1 && (
                    <div className="agent-teams-evidence-controls">
                      <button type="button" className="agent-teams-timeline-button" disabled={page === 0}
                        onClick={() => setPage(n => n - 1)}>{t("teams.execution.previous")}</button>
                      <span>{t("teams.execution.page", { current: page + 1, total: pages })}</span>
                      <button type="button" className="agent-teams-timeline-button" disabled={page >= pages - 1}
                        onClick={() => setPage(n => n + 1)}>{t("teams.execution.next")}</button>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
}
