"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { type AssignmentIdentity } from "./dispatch-evidence";
import { candidateMatchesStartReconciliation, decodeStartRecoveryObservation, startRecoveryUrl, validStartRecoveryRequest, startRecoveryReconcileRequest, startRecoveryReconcileBody, startRecoveryReceiptUrl, type StartRecoveryCandidate, type StartRecoveryReconcileRequest, type StartRecoveryRequest } from "@/lib/team-contract/member-start-recovery";

import { beginReconciliation, candidateIsReconciliationAttempt, readReconciliationJournal, reconciliationScope, reconciliationAttemptKey, reconciliationRequestKey, settleReconciliation, subscribeReconciliationJournal, type ReconciliationJournalEntry } from "./member-start-reconciliation-journal";

export type RecoveryRow = { candidate: StartRecoveryCandidate; observed: boolean };
type Status = "unrequested" | "loading" | "ready" | "unavailable";

/** Scope the server's read-only inventory to an exact team visit. A missing
 * marker is not a release receipt; retain previously observed blocked names
 * for that visit. The existing local browser start journal is never modified. */
export function useMemberStartRecovery(team: string | null, identity: AssignmentIdentity | null | undefined, enabled: boolean, reconcileAllowed: boolean) {
  const incarnationId = identity?.incarnationId;
  const leadSessionId = identity?.leadSessionId;
  const visit = useMemo(() => {
    const request = { team, identity: { incarnationId, leadSessionId } };
    return enabled && validStartRecoveryRequest(request) ? request : null;
  }, [enabled, team, incarnationId, leadSessionId]);
  const currentVisit = useRef(visit);
  currentVisit.current = visit;
  const allowedRef = useRef(reconcileAllowed);
  allowedRef.current = reconcileAllowed;
  const record = useRef<{ visit: typeof visit; rows: RecoveryRow[] } | null>(null);
  const active = useRef<{ visit: typeof visit; controller: AbortController } | null>(null);
  const alive = useRef(false);
  const [view, setView] = useState<{ visit: typeof visit; status: Status; rows: RecoveryRow[] } | null>(null);
  const [journal, setJournal] = useState<{ visit: typeof visit; entries: ReconciliationJournalEntry[] | null } | null>(null);
  const busyRef = useRef<{ visit: typeof visit } | null>(null);
  const [busyVisit, setBusyVisit] = useState<typeof visit>(null);
  const [feedback, setFeedback] = useState<{ visit: typeof visit; key: string } | null>(null);
  useEffect(() => {
    const reload = () => setJournal({ visit, entries: visit ? readReconciliationJournal(reconciliationScope(visit)) : null });
    reload();
    const unsubscribe = subscribeReconciliationJournal(reload);
    window.addEventListener("storage", reload);
    return () => { unsubscribe(); window.removeEventListener("storage", reload); };
  }, [visit]);
  useLayoutEffect(() => {
    alive.current = true;
    return () => { alive.current = false; if (active.current?.visit === visit) active.current?.controller.abort(); };
  }, [visit]);

  const check = useCallback(async (): Promise<RecoveryRow[] | null> => {
    if (!alive.current || !visit || currentVisit.current !== visit || active.current?.visit === visit) return null;
    const controller = new AbortController();
    const ownership = { visit, controller };
    active.current = ownership;
    const previous = record.current?.visit === visit ? record.current.rows : [];
    const owns = () => alive.current && currentVisit.current === visit && active.current === ownership;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 8000);
    setView({ visit, status: "loading", rows: previous.map(row => ({ ...row, observed: false })) });
    try {
      const response = await fetch(startRecoveryUrl(visit), { cache: "no-store", signal: controller.signal });
      const observation = response.ok ? decodeStartRecoveryObservation(await response.json(), visit) : null;
      if (!owns()) return null;
      if (controller.signal.aborted || !observation) throw new Error("Unverified member start recovery observation");
      const latest = new Map(observation.candidates.map(candidate => [candidate.name.toLowerCase(), { candidate, observed: true }]));
      const entries = readReconciliationJournal(reconciliationScope(visit)) ?? [];
      for (const row of previous) {
        const key = row.candidate.name.toLowerCase();
        // Absence alone is not settlement. Only this exact already-confirmed
        // historical attempt plus a fresh inventory without its marker removes
        // the stale server row. Local name-only start holds remain unchanged.
        if (!latest.has(key) && !entries.some(entry => entry.phase === "reconciled" && candidateIsReconciliationAttempt(row.candidate, entry.request)))
          latest.set(key, { candidate: row.candidate, observed: false });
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

  const pendingNames = useCallback(() => {
    if (!alive.current || !visit || currentVisit.current !== visit) return null;
    const entries = readReconciliationJournal(reconciliationScope(visit));
    return entries?.filter(entry => entry.phase !== "reconciled").map(entry => entry.request.target.name.toLowerCase()) ?? null;
  }, [visit]);

  const reconcile = useCallback(async (request: StartRecoveryReconcileRequest): Promise<void> => {
    if (!alive.current || !allowedRef.current || !visit || currentVisit.current !== visit || reconciliationScope(request) !== reconciliationScope(visit) || busyRef.current?.visit === visit) return;
    const ownership = { visit };
    busyRef.current = ownership;
    setBusyVisit(visit);
    setFeedback(null);
    const owned = () => alive.current && currentVisit.current === visit && busyRef.current === ownership;
    const show = (key: string) => { if (owned()) setFeedback({ visit, key }); };
    try {
      // Confirmation is deliberate but its reviewed key can age. Re-read
      // the exact current inventory before crossing the one-write boundary.
      const rows = await check();
      if (!owned()) return;
      const candidate = rows?.find(row => row.observed && candidateMatchesStartReconciliation(row.candidate, request));
      if (!candidate || !allowedRef.current) { show("teams.memberStart.reconcile.changed"); return; }
      if (!beginReconciliation(request)) { show("teams.memberStart.reconcile.journalUnavailable"); return; }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch(startRecoveryUrl(visit).split("?")[0], {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(startRecoveryReconcileBody(request)), signal: controller.signal,
        });
        const value = response.ok && !controller.signal.aborted ? await response.json() : null;
        if (!settleReconciliation(request, controller.signal.aborted ? null : value)) show("teams.memberStart.reconcile.unconfirmed");
      } catch {
        settleReconciliation(request, null);
        show("teams.memberStart.reconcile.unconfirmed");
      } finally {
        clearTimeout(timeout);
        if (owned()) setView(previous => previous?.visit === visit ? { ...previous, rows: previous.rows.map(row => ({ ...row, observed: false })) } : previous);
      }
    } finally {
      if (busyRef.current === ownership) { busyRef.current = null; if (alive.current && currentVisit.current === visit) setBusyVisit(null); }
    }
  }, [visit, check]);

  const checkReceipt = useCallback(async (request: StartRecoveryReconcileRequest): Promise<void> => {
    if (!alive.current || !visit || currentVisit.current !== visit || reconciliationScope(request) !== reconciliationScope(visit) || busyRef.current?.visit === visit) return;
    const existing = readReconciliationJournal(reconciliationScope(visit))?.find(entry => reconciliationRequestKey(entry.request) === reconciliationRequestKey(request));
    if (existing?.phase !== "unknown") return;
    const ownership = { visit };
    busyRef.current = ownership;
    setBusyVisit(visit);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(startRecoveryReceiptUrl(request), { cache: "no-store", signal: controller.signal });
      const value = response.ok && !controller.signal.aborted ? await response.json() : null;
      if (!alive.current || currentVisit.current !== visit) return;
      if (settleReconciliation(request, controller.signal.aborted ? null : value)) {
        setFeedback(null);
        // This is the explicit receipt check's final read-only inventory
        // verification, not a repeat of the reconciliation write.
        await check();
      } else setFeedback({ visit, key: "teams.memberStart.reconcile.unconfirmed" });
    } catch { if (alive.current && currentVisit.current === visit) setFeedback({ visit, key: "teams.memberStart.reconcile.unconfirmed" }); }
    finally { clearTimeout(timeout); if (busyRef.current === ownership) { busyRef.current = null; if (alive.current && currentVisit.current === visit) setBusyVisit(null); } }
  }, [visit, check]);

  const scopedView = view?.visit === visit ? view : null;
  const status: Status = !visit ? "unavailable" : scopedView?.status ?? "unrequested";
  const entries = journal?.visit === visit ? journal.entries : null;
  return { available: Boolean(visit), scope: visit, status, rows: scopedView?.rows ?? [], check, pendingNames,
    journal: entries, reconcile, checkReceipt, reconciliationBusy: Boolean(visit && busyVisit === visit),
    feedback: feedback?.visit === visit ? feedback.key : null };
}

const REASON_KEYS: Record<StartRecoveryCandidate["reasonCode"], string> = {
  marker_invalid: "teams.memberStart.recovery.markerInvalid",
  start_receipt_missing: "teams.memberStart.recovery.receiptMissing",
  registration_missing: "teams.memberStart.recovery.registrationMissing",
  registration_mismatch: "teams.memberStart.recovery.registrationMismatch",
  host_proof_unavailable: "teams.memberStart.recovery.hostUnavailable",
  host_observation_confirmed: "teams.memberStart.recovery.hostObserved",
};

export function MemberStartRecovery({ status, rows, onCheck, disabled, scope, journal, reconciliationBusy = false, reconcileAllowed = false, feedback, onReconcile, onCheckReceipt }: {
  status: Status;
  rows: readonly RecoveryRow[];
  onCheck: () => void;
  disabled: boolean;
  scope?: StartRecoveryRequest | null;
  journal?: readonly ReconciliationJournalEntry[] | null;
  reconciliationBusy?: boolean;
  reconcileAllowed?: boolean;
  feedback?: string | null;
  onReconcile?: (request: StartRecoveryReconcileRequest) => Promise<void>;
  onCheckReceipt?: (request: StartRecoveryReconcileRequest) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const sectionRef = useRef<HTMLElement>(null);
  const [returnFocus, setReturnFocus] = useState<{ request: StartRecoveryReconcileRequest; origin: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    if (!returnFocus) return;
    const section = sectionRef.current;
    const origin = returnFocus.origin;
    if (!scope || reconciliationScope(returnFocus.request) !== reconciliationScope(scope) || !section?.isConnected ||
      (document.activeElement !== document.body && !origin.contains(document.activeElement))) {
      setReturnFocus(null); return;
    }
    // Resolve focus only after React has mounted the exact receipt in this
    // workspace. A single animation frame can precede the journal commit.
    const receipt = Array.from(section.querySelectorAll<HTMLElement>("[data-reconciliation-attempt]"))
      .find(el => el.dataset.reconciliationAttempt === reconciliationAttemptKey(returnFocus.request));
    const target = receipt?.querySelector<HTMLElement>("button") ?? receipt ??
      (origin.isConnected ? origin.querySelector<HTMLElement>("button") : null) ?? section.querySelector<HTMLElement>("[data-testid=team-check-member-start]");
    target?.focus({ preventScroll: true });
    setReturnFocus(null);
  }, [returnFocus, journal, scope]);
  const date = (at: number | null) => at === null ? t("teams.memberStart.recovery.unknownTime") : new Date(at).toLocaleString(locale);
  return <section ref={sectionRef} className="agent-teams-start-recovery" data-testid="team-member-start-recovery" data-reconciliation-scope={scope ? reconciliationScope(scope) : undefined} aria-label={t("teams.memberStart.recovery.title")}>
    <div className="agent-teams-start-recovery-head">
      <span>{t("teams.memberStart.recovery.title")}</span>
      <button type="button" className="agent-teams-timeline-button" data-testid="team-check-member-start" aria-disabled={disabled || reconciliationBusy || status === "loading" || undefined}
        aria-busy={status === "loading" || undefined} onClick={() => { if (!disabled && !reconciliationBusy && status !== "loading") onCheck(); }}>
        {status === "loading" ? t("teams.memberStart.recovery.checking") : t("teams.memberStart.recovery.check")}
      </button>
    </div>
    {status === "unrequested" && <p>{t("teams.memberStart.recovery.beforeStart")}</p>}
    {status === "unavailable" && <p role="alert">{t("teams.memberStart.recovery.unavailable")}</p>}
    {scope && journal === null && <p role="status">{t("teams.memberStart.reconcile.journalUnavailable")}</p>}
    {feedback && <p role="status">{t(feedback)}</p>}
    {status === "ready" && !rows.length && <p role="status">{t("teams.memberStart.recovery.none")}</p>}
    {rows.length > 0 && <>
      <p role="status">{t("teams.memberStart.recovery.blocked", { count: rows.length })}</p>
      <ul className="agent-teams-start-recovery-list" tabIndex={0} aria-label={t("teams.memberStart.recovery.title")}>
        {rows.map(({ candidate, observed }) => <li key={JSON.stringify([scope ? reconciliationScope(scope) : null, candidate.memberId, candidate.admittedAt, candidate.name])} data-start-recovery-name={candidate.name} data-start-recovery-observed={observed}>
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
          {scope && onReconcile && <ReconcileReview request={observed && status === "ready" ? startRecoveryReconcileRequest(scope, candidate) : null}
            held={Boolean(journal?.some(entry => candidateIsReconciliationAttempt(candidate, entry.request)))} disabled={disabled || !reconcileAllowed || reconciliationBusy || journal === null}
            onReconcile={onReconcile} onReturnFocus={(request, origin)=>setReturnFocus({ request, origin })} />}
        </li>)}
      </ul>
    </>}
    {journal && journal.length > 0 && <section className="agent-teams-start-recovery-journal" aria-label={t("teams.memberStart.reconcile.receipts")}>
      <p>{t("teams.memberStart.reconcile.receipts")}</p>
      <ul className="agent-teams-start-recovery-list">
        {journal.map(entry => <JournalReceiptRow key={reconciliationAttemptKey(entry.request)} entry={entry} disabled={disabled || reconciliationBusy} onCheckReceipt={onCheckReceipt} />)}
      </ul>
    </section>}
  </section>;
}


function JournalReceiptRow({ entry, disabled, onCheckReceipt }: { entry: ReconciliationJournalEntry; disabled: boolean; onCheckReceipt?: (request: StartRecoveryReconcileRequest) => Promise<void> }) {
  const { t, locale } = useI18n();
  const row = useRef<HTMLLIElement>(null);
  const wasFocused = useRef(false);
  useLayoutEffect(() => {
    if (entry.phase === "reconciled" && wasFocused.current && document.activeElement === document.body) row.current?.focus();
  }, [entry.phase]);
  return <li ref={row} tabIndex={-1} data-start-reconciliation-name={entry.request.target.name} data-start-reconciliation-phase={entry.phase} data-reconciliation-attempt={reconciliationAttemptKey(entry.request)}>
    <strong>{entry.request.target.name}</strong> · {t(entry.phase === "reconciled" ? "teams.memberStart.reconcile.confirmed" : entry.phase === "pending" ? "teams.memberStart.reconcile.sending" : "teams.memberStart.reconcile.unconfirmed")}
    <dl>
      <dt>{t("teams.memberStart.recovery.memberId")}</dt><dd><code>{entry.request.target.memberId}</code></dd>
      <dt>{t("teams.memberStart.recovery.admitted")}</dt><dd>{new Date(entry.request.target.admittedAt).toLocaleString(locale)}</dd>
      <dt>{t("teams.memberStart.recovery.receiptSession")}</dt><dd><code>{entry.request.target.sessionId}</code></dd>
      <dt>{t("teams.memberStart.recovery.execution")}</dt><dd><code>{entry.request.target.executionId}</code></dd>
      {entry.receipt && <><dt>{t("teams.memberStart.reconcile.reconciledAt")}</dt><dd>{new Date(entry.receipt.reconciledAt).toLocaleString(locale)}</dd></>}
    </dl>
    {entry.phase === "unknown" && onCheckReceipt && <button type="button" className="agent-teams-timeline-button" aria-disabled={disabled || undefined}
      onFocus={()=>{wasFocused.current=true;}} onBlur={event=>{if(event.relatedTarget && event.relatedTarget!==document.body)wasFocused.current=false;}}
      onClick={() => { if (!disabled) void onCheckReceipt(entry.request); }}>{t("teams.memberStart.reconcile.checkReceipt")}</button>}
    {entry.phase === "reconciled" && <p>{t("teams.memberStart.reconcile.historicalOnly")}</p>}
  </li>;
}

function ReconcileReview({ request, held, disabled, onReconcile, onReturnFocus }: {
  request: StartRecoveryReconcileRequest | null;
  held: boolean;
  disabled: boolean;
  onReconcile: (request: StartRecoveryReconcileRequest) => Promise<void>;
  onReturnFocus: (request: StartRecoveryReconcileRequest, origin: HTMLElement) => void;
}) {
  const { t, locale } = useI18n();
  const [review, setReview] = useState<StartRecoveryReconcileRequest | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const group = useRef<HTMLDivElement>(null);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  useEffect(() => { if (review) confirm.current?.focus({ preventScroll: true }); }, [review]);
  const valid = Boolean(review && request && reconciliationRequestKey(review) === reconciliationRequestKey(request) && !held);
  const close = () => {
    const shouldFocus = group.current?.contains(document.activeElement) || document.activeElement === document.body;
    setReview(null);
    if (shouldFocus && opener.current?.isConnected) opener.current.focus({ preventScroll: true });
  };
  if (!request && !review) return null;
  return <div className="agent-teams-start-reconciliation-review" ref={group} onKeyDown={event=>{
    if (event.key === "Escape" && review) { event.preventDefault(); event.stopPropagation(); if (!sending) close(); }
  }}>
    <button type="button" className="agent-teams-timeline-button" ref={opener} aria-expanded={Boolean(review)} aria-disabled={disabled || held || sending || !request || Boolean(review) || undefined}
      onClick={() => { if (!disabled && !held && !sending && request && !review) setReview(request); }}>{t("teams.memberStart.reconcile.review")}</button>
    {review && <div className="agent-teams-dispatch-confirm" role="group" aria-label={t("teams.memberStart.reconcile.review")}>
      <p>{t("teams.memberStart.reconcile.explain", { name: review.target.name })}</p>
      <dl>
        <dt>{t("teams.memberStart.recovery.memberId")}</dt><dd><code>{review.target.memberId}</code></dd>
        <dt>{t("teams.memberStart.recovery.admitted")}</dt><dd>{new Date(review.target.admittedAt).toLocaleString(locale)}</dd>
        <dt>{t("teams.memberStart.recovery.receiptSession")}</dt><dd><code>{review.target.sessionId}</code></dd>
        <dt>{t("teams.memberStart.recovery.execution")}</dt><dd><code>{review.target.executionId}</code></dd>
        <dt>{t("teams.memberStart.recovery.observedAt")}</dt><dd>{new Date(review.target.observedAt).toLocaleString(locale)}</dd>
        <dt>{t("teams.memberStart.recovery.registration")}</dt><dd>{t("teams.memberStart.recovery.generation", { value: review.target.generation })} · {t(review.target.status === "idle" ? "teams.status.idle" : "teams.status.running")}</dd>
      </dl>
      {!valid && !sending && <p role="status">{t("teams.memberStart.reconcile.changed")}</p>}
      <button ref={confirm} type="button" className="agent-teams-dispatch-execute" aria-disabled={!valid || disabled || sending || undefined}
        onClick={() => { if (!review || !valid || disabled || sendingRef.current) return;
          sendingRef.current = true; setSending(true);
          const origin = group.current;
          const wasFocused = Boolean(origin?.contains(document.activeElement));
          let focusMoved = false;
          const onFocusIn = (event: FocusEvent) => {
            if (event.target instanceof HTMLElement && event.target !== document.body && !origin?.contains(event.target)) focusMoved = true;
          };
          document.addEventListener("focusin", onFocusIn);
          void onReconcile(review).finally(() => {
            document.removeEventListener("focusin", onFocusIn);
            sendingRef.current = false; setSending(false); setReview(null);
            if (origin && wasFocused && !focusMoved) onReturnFocus(review, origin);
          }); }}>{t("teams.memberStart.reconcile.confirm")}</button>
      <button type="button" className="agent-teams-timeline-button" aria-disabled={sending || undefined} onClick={() => { if (!sending) close(); }}>{t("i18n.cancel")}</button>
    </div>}
  </div>;
}
