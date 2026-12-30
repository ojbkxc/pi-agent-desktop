"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { OutageSnapshot } from "@/lib/outage/types";

export interface OutageObservation { local: boolean; records: OutageSnapshot[] }
const scopes = new Set(["chat", "goal", "autofix", "scheduled", "team", "campaign"]);
export function decodeOutageObservation(value: unknown): OutageObservation | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Partial<OutageObservation>;
  if (typeof data.local !== "boolean" || !Array.isArray(data.records)) return null;
  if (!data.records.every(r => r && typeof r.sessionId === "string" && r.sessionId.length > 0 && r.status === "waiting" &&
    (r.kind === "outage" || r.kind === "quota") && scopes.has(r.scope) &&
    [r.attempts, r.maxAttempts, r.nextAttemptAt, r.deadlineAt, r.updatedAt].every(n => Number.isSafeInteger(n) && n >= 0))) return null;
  if (new Set(data.records.map(r => r.sessionId)).size !== data.records.length) return null;
  return { local: data.local, records: data.records };
}
export const outageIncidentKey = (record: OutageSnapshot) => JSON.stringify([record.sessionId, record.kind, record.scope, record.deadlineAt]);
export const outageSnapshotKey = (record: OutageSnapshot) => JSON.stringify([outageIncidentKey(record), record.updatedAt, record.attempts, record.maxAttempts, record.nextAttemptAt]);

type Operation = { action: "retry" | "cancel"; phase: "checking" | "pending" | "accepted" | "unknown"; attempt: number };
const operations = new Map<string, Operation>();
const listeners = new Set<() => void>();
let revision = 0;
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
const getRevision = () => revision;
const storageKey = (key: string) => `pixh-outage-operation:${key}`;
function readOperation(key: string): Operation | null {
  if (operations.has(key)) return operations.get(key) ?? null;
  try {
    const raw = sessionStorage.getItem(storageKey(key));
    const entry = raw ? JSON.parse(raw) as Operation : null;
    if (entry && (entry.action === "retry" || entry.action === "cancel") &&
      ["pending", "accepted", "unknown"].includes(entry.phase) && Number.isSafeInteger(entry.attempt) && entry.attempt >= 0) {
      return entry.phase === "pending" ? { ...entry, phase: "unknown" } : entry;
    }
  } catch { /* browser storage unavailable; live runtime lock still works */ }
  return null;
}
function writeOperation(key: string, value: Operation | null) {
  if (value) operations.set(key, value);
  else operations.delete(key);
  try {
    // A read-only check does not create a write receipt. Retain the previous
    // stored operation during checking; persist pending before the actual POST.
    if (value?.phase !== "checking") {
      if (value) sessionStorage.setItem(storageKey(key), JSON.stringify(value));
      else sessionStorage.removeItem(storageKey(key));
    }
  } catch { /* runtime lock remains */ }
  revision++;
  for (const listener of listeners) listener();
}
function currentHold(record: OutageSnapshot, saved: Operation | null): Operation | null {
  // An actually observed new scheduler attempt is not the same retry target.
  // It does not prove the old retry succeeded; only prevents repeating the
  // same attempt. Cancel remains held until the incident is no longer waiting.
  return saved?.action === "retry" && (saved.phase === "accepted" || saved.phase === "unknown") && record.attempts > saved.attempt ? null : saved;
}

/** Shared controls for the conversation and Tasks row; the API's {ok:true}
 * acknowledges scheduling/cancel admission, not that a model has resumed.
 * An ambiguous transport result cannot be turned into an automatic retry. */
export function OutageWaitActions({ record, local, fresh, onRefresh }: {
  record: OutageSnapshot | null;
  local: boolean | null;
  fresh: boolean;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  useSyncExternalStore(subscribe, getRevision, () => 0);
  const incident = record ? outageIncidentKey(record) : null;
  const visit = useMemo(() => ({ incident }), [incident]);
  const current = useRef({ visit, record, local, fresh, onRefresh });
  current.current = { visit, record, local, fresh, onRefresh };
  const mounted = useRef(true);
  const preflightRef = useRef<AbortController | null>(null);
  const [notice, setNotice] = useState<{ visit: typeof visit; key: "outage.actionNotApplied" | "outage.statusChanged" | "outage.statusUnavailable" } | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; preflightRef.current?.abort(); };
  }, [visit]);
  const saved = incident ? readOperation(incident) : null;
  const held = record ? currentHold(record, saved) : null;
  const pending = held?.phase === "checking" || held?.phase === "pending";
  const available = Boolean(record && fresh && local === true);
  const retryDisabled = !available || Boolean(held);
  // Stopping the wait is independent of a previously requested retry and
  // remains an explicit user escape, unless a cancel itself is unresolved.
  const cancelDisabled = !available || pending || held?.action === "cancel";

  const act = async (action: "retry" | "cancel") => {
    if (!record || !incident || current.current.visit !== visit || !current.current.fresh || current.current.local !== true) return;
    const previous = currentHold(record, readOperation(incident));
    if (previous?.phase === "checking" || previous?.phase === "pending" || (previous && (action === "retry" || previous.action === "cancel"))) return;
    const operation: Operation = { action, phase: "checking", attempt: record.attempts };
    writeOperation(incident, operation);
    setNotice(null);
    const stillCurrent = () => mounted.current && current.current.visit === visit && current.current.fresh && current.current.local === true &&
      current.current.record !== null && outageSnapshotKey(current.current.record) === outageSnapshotKey(record);
    const show = (key: NonNullable<typeof notice>["key"]) => { if (mounted.current && current.current.visit === visit) setNotice({ visit, key }); };
    const refresh = () => { if (mounted.current && current.current.visit === visit) current.current.onRefresh(); };
    let sent = false;
    try {
      const controller = new AbortController();
      preflightRef.current = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      let observed: OutageObservation | null = null;
      try {
        const response = await fetch("/api/outage", { cache: "no-store", signal: controller.signal });
        observed = response.ok ? decodeOutageObservation(await response.json()) : null;
      } finally {
        clearTimeout(timeout);
        if (preflightRef.current === controller) preflightRef.current = null;
      }
      if (!stillCurrent()) { writeOperation(incident, previous); return; }
      const exact = observed?.records.find(entry => entry.sessionId === record.sessionId);
      if (!observed || !observed.local || !exact || outageSnapshotKey(exact) !== outageSnapshotKey(record)) {
        writeOperation(incident, previous);
        show(observed ? "outage.statusChanged" : "outage.statusUnavailable");
        return;
      }
      // The existing server accepts only session ID; the exact readback narrows
      // stale UI races but isn't a cross-process compare-and-swap contract.
      sent = true;
      writeOperation(incident, { ...operation, phase: "pending" });
      const response = await fetch("/api/outage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, sessionId: record.sessionId }),
      });
      const data = await response.json().catch(() => null) as { ok?: unknown } | null;
      if (response.ok && data?.ok === true) writeOperation(incident, { ...operation, phase: "accepted" });
      else if ((response.ok && data?.ok === false) || response.status === 403) {
        writeOperation(incident, previous);
        show("outage.actionNotApplied");
      } else writeOperation(incident, { ...operation, phase: "unknown" });
    } catch {
      if (sent) writeOperation(incident, { ...operation, phase: "unknown" });
      else { writeOperation(incident, previous); show("outage.statusUnavailable"); }
    } finally { refresh(); }
  };

  return <>
    <span className="outage-banner-actions">
      <button type="button" className="tasks-action" aria-disabled={retryDisabled || undefined} aria-busy={pending || undefined}
        onClick={() => { if (!retryDisabled) void act("retry"); }}>{t("tasks.retryNow")}</button>
      <button type="button" className="tasks-action" aria-disabled={cancelDisabled || undefined}
        onClick={() => { if (!cancelDisabled) void act("cancel"); }}>{t("tasks.cancelWait")}</button>
      {(!available || held || notice?.visit === visit) && <button type="button" className="tasks-action" aria-disabled={pending || undefined}
        onClick={() => { if (!pending) onRefresh(); }}>{t("outage.checkStatus")}</button>}
    </span>
    {!fresh && <span className="outage-action-note" data-outage-stale>{t("outage.statusUnavailable")}</span>}
    {fresh && local !== true && <span className="outage-action-note" data-outage-remote>{t("outage.waitReadOnly")}</span>}
    {held && <span className="outage-action-note" role="status" data-outage-action-phase={held.phase}>{t(held.phase === "checking" || held.phase === "pending" ? "outage.checkingAction" : held.phase === "unknown" ? "outage.actionUnknown" : held.action === "retry" ? "outage.retryRequested" : "outage.cancelRequested")}</span>}
    {notice?.visit === visit && <span className="outage-action-note" role="status">{t(notice.key)}</span>}
  </>;
}
