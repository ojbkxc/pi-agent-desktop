"use client";

import { useMemo } from "react";
import { reviveTargetOf, type TeamReviveActions } from "@/hooks/useTeamReviveActions";
import { useI18n } from "@/hooks/useI18n";
import type { TeamWorkbenchSnapshot } from "@/lib/agent-teams-swimlane";
import { deriveTeamAttentionItems, type TeamAttentionItem } from "@/lib/agent-teams-attention";

export interface AgentTeamsNeedsYouProps {
  snapshot: TeamWorkbenchSnapshot;
  teamName: string | null;
  isLive: boolean;
  onSelectMember: (memberId: string, opener: HTMLButtonElement) => void;
  onSelectTicket: (ticketId: string, opener: HTMLButtonElement) => void;
  onActionDone?: () => void;
  reviveActions: TeamReviveActions;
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
  reviveActions,
}: AgentTeamsNeedsYouProps) {
  const { t } = useI18n();
  const { items, highCount, mediumCount } = useMemo(() => {
    const derived = deriveTeamAttentionItems(snapshot);
    // Keep stable source order within each severity. Every item (including
    // unconfirmed receipts) remains present and reachable; no filtering.
    const high = derived.filter(item => item.severity === "high");
    const medium = derived.filter(item => item.severity === "medium");
    return { items: [...high, ...medium], highCount: high.length, mediumCount: medium.length };
  }, [snapshot]);

  const canRevive = (item: TeamAttentionItem): boolean => {
    if (!isLive || !teamName || teamName !== snapshot.team.id || !item.memberId || !item.memberName
      || !["circuit_broken", "member_error"].includes(item.kind)) return false;
    const matches = snapshot.members.filter(member => member.id === item.memberId);
    return matches.length === 1 && matches[0].name === item.memberName
      && snapshot.members.filter(member => member.name === item.memberName).length === 1
      && snapshot.members[0]?.id !== item.memberId
      && !matches[0].isLead
      && item.memberName !== "*" && item.memberName !== "@idle";
  };
  if (items.length === 0) return null;

  const returnToInspect = (opener: HTMLButtonElement) => {
    if (document.activeElement === opener) opener.parentElement?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  };
  const reviveMember = async (item: TeamAttentionItem, opener: HTMLButtonElement) => {
    if (!canRevive(item) || !item.memberId || !reviveActions.available
      || reviveActions.receiptFor(item.memberId) || reviveActions.busy) return;
    const expected = snapshot.members.find(member => member.id === item.memberId);
    if (!expected || reviveActions.removeReceiptFor(expected)) return;
    const receipt = await reviveActions.revive(expected);
    if (!receipt) return;
    returnToInspect(opener);
    onActionDone?.();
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
      tabIndex={-1}
      aria-label={t("teams.needsYou.heading")}
    >
      <div className="agent-teams-needs-you-head">
        <span className="agent-teams-needs-you-title">
          {t("teams.needsYou.heading")} ({items.length})
        </span>
        <span className="agent-teams-needs-you-priorities">
          {t("teams.needsYou.prioritySummary", { high: highCount, medium: mediumCount })}
        </span>
      </div>
      <ul className="agent-teams-needs-you-list" tabIndex={0} aria-label={t("teams.needsYou.heading")}>
        {items.map((item) => {
          const receipt = item.memberId ? reviveActions.receiptFor(item.memberId) : undefined;
          const target = item.memberId ? snapshot.members.find(member => member.id === item.memberId) : undefined;
          const removalReceipt = target ? reviveActions.removeReceiptFor(target) : undefined;
          const identityUnavailable = canRevive(item) && (!reviveActions.available || !target || !reviveTargetOf(target));
          const receiptMessage = receipt === "pending" ? t("teams.needsYou.revivePending")
            : receipt === "acknowledged" ? t("teams.needsYou.reviveAcknowledged")
            : receipt === "uncertain" ? t("teams.needsYou.reviveUnconfirmed") : null;
          return (
            <li
              key={item.id}
              className={`agent-teams-needs-you-item agent-teams-needs-you-item--${item.severity}`}
              data-attention-kind={item.kind}
              data-attention-ticket-id={item.ticketId}
            >
              <span className="agent-teams-needs-you-text" title={item.detail}>
                {describe(item)}
              </span>
              <div className="agent-teams-needs-you-actions">
                {item.memberId && (
                  <button
                    type="button"
                    className="agent-teams-timeline-button"
                    onClick={event => onSelectMember(item.memberId!, event.currentTarget)}
                  >
                    {t("teams.needsYou.inspectMember")}
                  </button>
                )}
                {item.ticketId && (
                  <button
                    type="button"
                    className="agent-teams-timeline-button"
                    onClick={event => onSelectTicket(item.ticketId!, event.currentTarget)}
                  >
                    {t("teams.needsYou.inspectTicket")}
                  </button>
                )}
                {canRevive(item) && (
                  <button
                    type="button"
                    className="agent-teams-timeline-button agent-teams-timeline-button--primary"
                    aria-disabled={identityUnavailable || reviveActions.busy || Boolean(receipt) || Boolean(removalReceipt)}
                    title={identityUnavailable ? t("teams.needsYou.reviveScopeUnavailable") : undefined}
                    onClick={event => void reviveMember(item, event.currentTarget)}
                  >
                    {item.kind === "circuit_broken"
                      ? t("teams.needsYou.resetCircuit")
                      : t("teams.needsYou.revive")}
                  </button>
                )}
                {isLive && (identityUnavailable || (receipt && receipt !== "pending")) && onActionDone && (
                  <button type="button" className="agent-teams-timeline-button" onClick={event => {
                    returnToInspect(event.currentTarget);
                    onActionDone();
                  }}>{t("teams.needsYou.checkStatus")}</button>
                )}
              </div>
              {item.memberId && item.detail && (
                <details className="agent-teams-needs-you-detail">
                  <summary>{t("teams.needsYou.recordedDiagnostic")}</summary>
                  <div className="agent-teams-needs-you-diagnostic" tabIndex={0}>{item.detail}</div>
                </details>
              )}
              {isLive && identityUnavailable && (
                <span className="agent-teams-needs-you-receipt" role="status">{t("teams.needsYou.reviveScopeUnavailable")}</span>
              )}
              {isLive && receiptMessage && (
                <span className="agent-teams-needs-you-receipt" role={receipt === "uncertain" ? "alert" : "status"}>
                  {receiptMessage}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
