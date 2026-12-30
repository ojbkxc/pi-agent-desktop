"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { type AssignmentIdentity } from "./dispatch-evidence";
import { decodeStartRecoveryObservation, startRecoveryUrl, validStartRecoveryRequest, type StartRecoveryCandidate } from "@/lib/team-contract/member-start-recovery";

type RecoveryRow = { candidate: StartRecoveryCandidate; observed: boolean };
type Status = "unrequested" | "loading" | "ready" | "unavailable";

/** Scope the server's read-only inventory to an exact team visit. A missing
 * marker is not a release receipt; retain previously observed blocked names
 * for that visit. The existing local browser start journal is never modified. */
export function useMemberStartRecovery(team: string | null, identity: AssignmentIdentity | null | undefined, enabled: boolean) {
  const incarnationId = identity?.incarnationId;
  const leadSessionId = identity?.leadSessionId;
  const visit = useMemo(() => {
    const request = { team, identity: { incarnationId, leadSessionId } };
    return enabled && validStartRecoveryRequest(request) ? request : null;
  }, [enabled, team, incarnationId, leadSessionId]);
  const currentVisit = useRef(visit);
  currentVisit.current = visit;
  const record = useRef<{ visit: typeof visit; rows: RecoveryRow[] } | null>(null);
  const active = useRef<{ visit: typeof visit; controller: AbortController } | null>(null);
  const [view, setView] = useState<{ visit: typeof visit; status: Status; rows: RecoveryRow[] } | null>(null);
  useEffect(() => () => {
    if (active.current?.visit === visit) active.current?.controller.abort();
  }, [visit]);

  const check = useCallback(async (): Promise<RecoveryRow[] | null> => {
    if (!visit || currentVisit.current !== visit || active.current?.visit === visit) return null;
    const controller = new AbortController();
    const ownership = { visit, controller };
    active.current = ownership;
    const previous = record.current?.visit === visit ? record.current.rows : [];
    const owns = () => currentVisit.current === visit && active.current === ownership;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 8000);
    setView({ visit, status: "loading", rows: previous.map(row => ({ ...row, observed: false })) });
    try {
      const response = await fetch(startRecoveryUrl(visit), { cache: "no-store", signal: controller.signal });
      const observation = response.ok ? decodeStartRecoveryObservation(await response.json(), visit) : null;
      if (!owns()) return null;
      if (controller.signal.aborted || !observation) throw new Error("Unverified member start recovery observation");
      const latest = new Map(observation.candidates.map(candidate => [candidate.name.toLowerCase(), { candidate, observed: true }]));
      for (const row of previous) {
        const key = row.candidate.name.toLowerCase();
        if (!latest.has(key)) latest.set(key, { candidate: row.candidate, observed: false });
      }
      const rows = [...latest.values()];
      if (rows.length > 512) throw new Error("Member start recovery observation exceeds bound");
      record.current = { visit, rows };
      setView({ visit, status: "ready", rows });
      return rows;
    } catch {
      if (owns() && (timedOut || !controller.signal.aborted)) setView({ visit, status: "unavailable", rows: previous.map(row => ({ ...row, observed: false })) });
      return null;
    } finally {
      clearTimeout(timeout);
      if (active.current === ownership) active.current = null;
    }
  }, [visit]);

  const scopedView = view?.visit === visit ? view : null;
  const status: Status = !visit ? "unavailable" : scopedView?.status ?? "unrequested";
  return { available: Boolean(visit), status, rows: scopedView?.rows ?? [], check };
}

const REASON_KEYS: Record<StartRecoveryCandidate["reasonCode"], string> = {
  marker_invalid: "teams.memberStart.recovery.markerInvalid",
  start_receipt_missing: "teams.memberStart.recovery.receiptMissing",
  registration_missing: "teams.memberStart.recovery.registrationMissing",
  registration_mismatch: "teams.memberStart.recovery.registrationMismatch",
  host_proof_unavailable: "teams.memberStart.recovery.hostUnavailable",
  host_observation_confirmed: "teams.memberStart.recovery.hostObserved",
};

export function MemberStartRecovery({ status, rows, onCheck, disabled }: {
  status: Status;
  rows: readonly RecoveryRow[];
  onCheck: () => void;
  disabled: boolean;
}) {
  const { t, locale } = useI18n();
  const date = (at: number | null) => at === null ? t("teams.memberStart.recovery.unknownTime") : new Date(at).toLocaleString(locale);
  return <section className="agent-teams-start-recovery" data-testid="team-member-start-recovery" aria-label={t("teams.memberStart.recovery.title")}>
    <div className="agent-teams-start-recovery-head">
      <span>{t("teams.memberStart.recovery.title")}</span>
      <button type="button" className="agent-teams-timeline-button" data-testid="team-check-member-start" aria-disabled={disabled || status === "loading" || undefined}
        aria-busy={status === "loading" || undefined} onClick={() => { if (!disabled && status !== "loading") onCheck(); }}>
        {status === "loading" ? t("teams.memberStart.recovery.checking") : t("teams.memberStart.recovery.check")}
      </button>
    </div>
    {status === "unrequested" && <p>{t("teams.memberStart.recovery.beforeStart")}</p>}
    {status === "unavailable" && <p role="alert">{t("teams.memberStart.recovery.unavailable")}</p>}
    {status === "ready" && !rows.length && <p role="status">{t("teams.memberStart.recovery.none")}</p>}
    {rows.length > 0 && <>
      <p role="status">{t("teams.memberStart.recovery.blocked", { count: rows.length })}</p>
      <ul className="agent-teams-start-recovery-list" tabIndex={0} aria-label={t("teams.memberStart.recovery.title")}>
        {rows.map(({ candidate, observed }) => <li key={JSON.stringify([candidate.memberId, candidate.admittedAt, candidate.name])} data-start-recovery-name={candidate.name} data-start-recovery-observed={observed}>
          <strong>{candidate.name}</strong> · {t("teams.memberStart.recovery.blockedLabel")}
          {!observed && <span className="agent-teams-start-recovery-muted">{t("teams.memberStart.recovery.lastKnown")}</span>}
          <p>{t(REASON_KEYS[candidate.reasonCode])}</p>
          <dl>
            <dt>{t("teams.memberStart.recovery.memberId")}</dt><dd><code>{candidate.memberId}</code></dd>
            <dt>{t("teams.memberStart.recovery.admitted")}</dt><dd>{date(candidate.admittedAt)}</dd>
            {candidate.receipt && <>
              <dt>{t("teams.memberStart.recovery.receiptSession")}</dt><dd><code>{candidate.receipt.sessionId}</code></dd>
              <dt>{t("teams.memberStart.recovery.execution")}</dt><dd><code>{candidate.receipt.executionId}</code></dd>
              <dt>{t("teams.memberStart.recovery.observedAt")}</dt><dd>{date(candidate.receipt.observedAt)}</dd>
            </>}
            {candidate.hostObservation && <>
              <dt>{t("teams.memberStart.recovery.hostSession")}</dt><dd><code>{candidate.hostObservation.sessionId}</code></dd>
              <dt>{t("teams.memberStart.recovery.hostExecution")}</dt><dd><code>{candidate.hostObservation.executionId}</code></dd>
              <dt>{t("teams.memberStart.recovery.hostStatus")}</dt><dd>{t(candidate.hostObservation.status === "queued" ? "teams.memberStart.recovery.hostQueued" : candidate.hostObservation.status === "starting" ? "teams.memberStart.recovery.hostStarting" : "teams.memberStart.recovery.hostRunning")}</dd>
            </>}
            {candidate.registration && <>
              <dt>{t("teams.memberStart.recovery.registration")}</dt><dd><code>{candidate.registration.sessionId}</code> · {t("teams.memberStart.recovery.generation", { value: candidate.registration.generation })}</dd>
              {candidate.registration.executionId && <><dt>{t("teams.memberStart.recovery.registrationExecution")}</dt><dd><code>{candidate.registration.executionId}</code></dd></>}
            </>}
          </dl>
        </li>)}
      </ul>
    </>}
  </section>;
}
