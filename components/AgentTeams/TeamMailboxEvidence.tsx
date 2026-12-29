"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { decodeMailboxEvidence, type MailboxEvidence } from "@/lib/team-contract/mailbox-evidence";

type Identity = { incarnationId: string; leadSessionId: string };
type Result = { kind: "loading" } | { kind: "unavailable" } | { kind: "ready"; data: MailboxEvidence };

/** Explicit read-only observation. Keyed by exact workspace scope by caller;
 * a disabled/replayed workbench never shows a live mailbox result. */
export function TeamMailboxEvidence({ team, identity, enabled }: { team: string; identity: Identity | null; enabled: boolean }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<Result>({ kind: "loading" });
  const [stale, setStale] = useState(false);
  const incarnationId = identity?.incarnationId;
  const leadSessionId = identity?.leadSessionId;
  useEffect(() => {
    if (!open || !enabled || !incarnationId || !leadSessionId) return;
    let current = true;
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 10_000);
    let freshness: number | undefined;
    void (async () => {
      try {
        const query = new URLSearchParams({ incarnationId, leadSessionId });
        const response = await fetch(`/api/teams/${encodeURIComponent(team)}/mailbox-evidence?${query}`, { method: "GET", cache: "no-store", signal: controller.signal });
        if (!response.ok) throw Error("Unavailable");
        const data = decodeMailboxEvidence(await response.json(), team, incarnationId);
        if (!current) return;
        setResult({ kind: "ready", data });
        freshness = window.setTimeout(() => setStale(true), 30_000);
      } catch {
        if (current) setResult({ kind: "unavailable" });
      } finally { window.clearTimeout(timeout); }
    })();
    return () => {
      current = false;
      controller.abort();
      window.clearTimeout(timeout);
      window.clearTimeout(freshness);
    };
  }, [team, incarnationId, leadSessionId, enabled, open, request]);
  const refresh = () => { setResult({ kind: "loading" }); setStale(false); setRequest(n => n + 1); };
  const available = enabled && !!identity;
  return <details className="agent-teams-mailbox-evidence" data-testid="team-mailbox-evidence" open={open} onToggle={event => {
    const next = event.currentTarget.open;
    if (next !== open) { setOpen(next); setResult({ kind: "loading" }); setStale(false); }
  }}>
    <summary>{t("teams.mailboxEvidence.title")}</summary>
    {open && <div className="agent-teams-mailbox-body">
      <p>{t("teams.mailboxEvidence.description")}</p>
      {!available ? <p role="status">{t("teams.mailboxEvidence.disabled")}</p> : <>
        <div className="agent-teams-mailbox-actions">
          <span role="status">{result.kind === "loading" ? t("teams.mailboxEvidence.loading")
            : result.kind === "unavailable" ? t("teams.mailboxEvidence.unavailable")
            : stale ? t("teams.mailboxEvidence.stale")
            : t("teams.mailboxEvidence.count", { count: result.data.total })}</span>
          <button type="button" className="agent-teams-timeline-button" onClick={refresh} disabled={result.kind === "loading"}>{t("teams.mailboxEvidence.refresh")}</button>
        </div>
        {result.kind === "ready" && !stale && <>
          <p>{t("teams.mailboxEvidence.revision", { revision: result.data.revision.slice(0, 12) })}</p>
          {result.data.total === 0 ? <p>{t("teams.mailboxEvidence.empty")}</p> : <>
            <p>{t("teams.mailboxEvidence.manual")}</p>
            <ul className="agent-teams-mailbox-list">
              {result.data.rows.map(row => <li key={row.reference}>
                <strong>{t("teams.mailboxEvidence.recipient", { name: row.recipient })}</strong>
                <span className="agent-teams-mailbox-state">{t("teams.mailboxEvidence.held")}</span>
                <span>{t("teams.mailboxEvidence.unbound")}</span>
                <span>{t("teams.mailboxEvidence.messageAt", { time: row.messageAt ? new Date(row.messageAt).toLocaleString(locale) : t("teams.mailboxEvidence.unknownTime") })}</span>
                <code title={row.reference}>{row.reference.slice(0, 12)}</code>
              </li>)}
            </ul>
            {result.data.total > result.data.rows.length && <p>{t("teams.mailboxEvidence.truncated", { count: result.data.rows.length })}</p>}
          </>}
        </>}
      </>}
    </div>}
  </details>;
}
