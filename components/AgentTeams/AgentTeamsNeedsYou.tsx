"use client";

import { useMemo, useRef, useState } from "react";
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
  const [actionError, setActionError] = useState<string | null>(null);

  const items = useMemo(() => deriveTeamAttentionItems(snapshot), [snapshot]);
  if (items.length === 0) return null;

  const reviveMember = async (item: TeamAttentionItem, resetCircuit: boolean) => {
    if (!isLive || !teamName || teamName !== snapshot.team.id || !item.memberName || mutationPending.current) return;
    mutationPending.current = true;
    setBusyId(item.id);
    setActionError(null);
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
      onActionDone?.();
    } catch (error) {
      setActionError(error instanceof Error && (error.name === "TimeoutError" || error.name === "TypeError")
        ? t("teams.inspector.receiptUnconfirmed") : error instanceof Error ? error.message : String(error));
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
        {items.map((item) => (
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
              {isLive && teamName === snapshot.team.id && item.memberName && (item.kind === "circuit_broken" || item.kind === "member_error") && (
                <button
                  type="button"
                  className="agent-teams-timeline-button agent-teams-timeline-button--primary"
                  disabled={busyId !== null}
                  onClick={() => void reviveMember(item, item.kind === "circuit_broken")}
                >
                  {item.kind === "circuit_broken"
                    ? t("teams.needsYou.resetCircuit")
                    : t("teams.needsYou.revive")}
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {actionError && (
        <p className="scheduled-error" role="alert" style={{ margin: "6px 0 0" }}>
          {actionError}
        </p>
      )}
    </section>
  );
}
