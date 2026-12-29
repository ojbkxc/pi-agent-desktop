"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { TeamWorkbenchSnapshot } from "@/lib/agent-teams-swimlane";
import { deriveTeamAttentionItems, type TeamAttentionItem } from "@/lib/agent-teams-attention";

export interface AgentTeamsNeedsYouProps {
  snapshot: TeamWorkbenchSnapshot;
  teamName: string | null;
  isLive: boolean;
  onSelectMember: (memberId: string) => void;
  onSelectTicket: (ticketId: string) => void;
  onActionDone?: () => void;
}

// An attention item describes a symptom, not a successful recovery. A
// receipt belongs to that exact observed symptom until the live view changes.
function symptomKey(item: TeamAttentionItem): string {
  return JSON.stringify([item.id, item.memberId, item.memberName, item.kind, item.failures, item.detail]);
}

type ReviveReceipt = { key: string; confirmed: boolean; message: string };

/**
 * 「需要你处理」注意力队列（Orca / Attention-First 风格）。
 * 没有任何待处理项时不渲染任何占位噪音，保持画布零干扰。
 */
export function AgentTeamsNeedsYou({
  snapshot,
  teamName,
  isLive,
  onSelectMember,
  onSelectTicket,
  onActionDone,
}: AgentTeamsNeedsYouProps) {
  const { t } = useI18n();
  const mutationPending = useRef(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<ReviveReceipt[]>([]);

  const items = useMemo(() => deriveTeamAttentionItems(snapshot), [snapshot]);
  // Do not let a historical frame clear or display a live action receipt.
  // Polls of the same symptom retain the confirmation, even if generatedAt changes.
  useEffect(() => {
    if (!isLive) return;
    const keys = new Set(items.map(symptomKey));
    setReceipts(previous => previous.every(item => keys.has(item.key)) ? previous : previous.filter(item => keys.has(item.key)));
  }, [isLive, items, receipts]);
  const updateReceipt = (next: ReviveReceipt) => setReceipts(previous => [...previous.filter(item => item.key !== next.key), next]);

  const canRevive = (item: TeamAttentionItem): boolean => {
    if (!isLive || !teamName || teamName !== snapshot.team.id || !item.memberId || !item.memberName
      || !["circuit_broken", "member_error"].includes(item.kind)) return false;
    const matches = snapshot.members.filter(member => member.id === item.memberId);
    return matches.length === 1 && matches[0].name === item.memberName
      && snapshot.members.filter(member => member.name === item.memberName).length === 1
      && snapshot.members[0]?.id !== item.memberId
      && item.memberName !== "*" && item.memberName !== "@idle";
  };
  if (items.length === 0) return null;

  const reviveMember = async (item: TeamAttentionItem, resetCircuit: boolean, opener: HTMLButtonElement) => {
    const key = symptomKey(item);
    if (!canRevive(item) || !teamName || mutationPending.current
      || receipts.some(receipt => receipt.confirmed && receipt.key === key)) return;
    mutationPending.current = true;
    setBusyId(item.id);
    setReceipts(previous => previous.filter(receipt => receipt.key !== key));
    try {
      const response = await fetch(`/api/teams/${encodeURIComponent(teamName)}/members`, {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "revive",
          names: [item.memberName],
          resetCircuit,
        }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { ok?: boolean; team?: string; action?: string; error?: string; results?: Array<{ name?: string; status?: string; reason?: string }> }
        | null;
      if (!response.ok || payload?.ok !== true || payload.team !== teamName || payload.action !== "revive"
        || payload.results?.length !== 1 || payload.results[0]?.name !== item.memberName || payload.results[0]?.status !== "revived") {
        const reason = payload?.results?.[0]?.reason ?? payload?.error ?? t("teams.inspector.receiptUnconfirmed");
        throw new Error(reason);
      }
      updateReceipt({ key, confirmed: true, message: t("teams.needsYou.reviveAcknowledged") });
      // A same-team revalidation temporarily hides the write button. If it
      // still owns focus, return to its sibling read-only inspection action.
      if (document.activeElement === opener) opener.parentElement?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
      onActionDone?.();
    } catch (error) {
      updateReceipt({ key, confirmed: false, message: error instanceof Error && (error.name === "TimeoutError" || error.name === "TypeError")
        ? t("teams.inspector.receiptUnconfirmed") : error instanceof Error ? error.message : String(error) });
    } finally {
      mutationPending.current = false;
      setBusyId(null);
    }
  };

  const describe = (item: TeamAttentionItem): string => {
    switch (item.kind) {
      case "circuit_broken":
        return t("teams.needsYou.circuitBroken", {
          name: item.memberName ?? "",
          count: item.failures ?? 0,
        });
      case "context_limit":
        return t("teams.needsYou.contextLimit", { name: item.memberName ?? "" });
      case "member_error":
        return t("teams.needsYou.memberError", { name: item.memberName ?? "" });
      case "ticket_stalled":
        return t("teams.needsYou.ticketStalled", {
          id: item.ticketId ?? "",
          subject: item.detail ?? "",
        });
      case "dangling_dep":
        return t("teams.needsYou.danglingDep", {
          id: item.ticketId ?? "",
          dep: item.dependencyId ?? "",
        });
    }
  };

  return (
    <section
      className="agent-teams-needs-you"
      data-testid="agent-teams-needs-you"
      aria-label={t("teams.needsYou.heading")}
    >
      <div className="agent-teams-needs-you-head">
        <span className="agent-teams-needs-you-title">
          {t("teams.needsYou.heading")} ({items.length})
        </span>
      </div>
      <ul className="agent-teams-needs-you-list">
        {items.map((item) => {
          const receipt = receipts.find(entry => entry.key === symptomKey(item));
          return (
            <li
              key={item.id}
              className={`agent-teams-needs-you-item agent-teams-needs-you-item--${item.severity}`}
              data-attention-kind={item.kind}
            >
              <span className="agent-teams-needs-you-text" title={item.detail}>
                {describe(item)}
              </span>
              <div className="agent-teams-needs-you-actions">
                {item.memberId && (
                  <button
                    type="button"
                    className="agent-teams-timeline-button"
                    onClick={() => onSelectMember(item.memberId!)}
                  >
                    {t("teams.needsYou.inspectMember")}
                  </button>
                )}
                {item.ticketId && (
                  <button
                    type="button"
                    className="agent-teams-timeline-button"
                    onClick={() => onSelectTicket(item.ticketId!)}
                  >
                    {t("teams.needsYou.inspectTicket")}
                  </button>
                )}
                {canRevive(item) && (
                  <button
                    type="button"
                    className="agent-teams-timeline-button agent-teams-timeline-button--primary"
                    aria-disabled={busyId !== null || (receipt?.confirmed === true && receipt.key === symptomKey(item))}
                    onClick={event => void reviveMember(item, item.kind === "circuit_broken", event.currentTarget)}
                  >
                    {item.kind === "circuit_broken"
                      ? t("teams.needsYou.resetCircuit")
                      : t("teams.needsYou.revive")}
                  </button>
                )}
              </div>
              {isLive && receipt?.key === symptomKey(item) && (
                <span className="agent-teams-needs-you-receipt" role={receipt.confirmed ? "status" : "alert"}>
                  {receipt.message}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
