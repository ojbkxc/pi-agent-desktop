/**
 * 团队「需要你处理」（Attention-First / Needs You）纯派生层。
 *
 * 零 node:fs 依赖，客户端与单测都可直接导入。只基于当前 TeamWorkbenchSnapshot
 * 汇总真正需要人类介入的异常，避免静默卡死或被长列表淹没：
 *   - circuit_broken：成员连续失败触及熔断阈值，已停止自动唤醒；
 *   - context_limit：成员报错命中 "prompt is too long"（需 /compact）；
 *   - member_error：成员处于 failed / aborted 且带 lastError；
 *   - ticket_stalled：工单仍有 running 派活，但执行者已 failed / parked / aborted；
 *   - dangling_dep：工单依赖指向不存在的任务 ID。
 */
import type { TeamWorkbenchSnapshot } from "./agent-teams-swimlane";
import { findDanglingDependencies } from "./agent-teams-task-layout";
import { ticketStalled } from "./agent-teams-task-progress";

export type TeamAttentionKind =
  | "circuit_broken"
  | "context_limit"
  | "member_error"
  | "ticket_stalled"
  | "dangling_dep";

export type TeamAttentionSeverity = "high" | "medium";

export interface TeamAttentionItem {
  id: string;
  kind: TeamAttentionKind;
  severity: TeamAttentionSeverity;
  memberId?: string;
  memberName?: string;
  ticketId?: string;
  dependencyId?: string;
  detail?: string;
  failures?: number;
}

const CONTEXT_LIMIT_PATTERN = /prompt is too long/i;

export function deriveTeamAttentionItems(
  snapshot: TeamWorkbenchSnapshot | null | undefined,
): TeamAttentionItem[] {
  if (!snapshot) return [];
  const items: TeamAttentionItem[] = [];

  for (const member of snapshot.members) {
    if (member.circuitBroken) {
      items.push({
        id: `circuit:${member.id}`,
        kind: "circuit_broken",
        severity: "high",
        memberId: member.id,
        memberName: member.name,
        ...(typeof member.consecutiveFailures === "number" ? { failures: member.consecutiveFailures } : {}),
        ...(member.lastError ? { detail: member.lastError } : {}),
      });
      continue;
    }
    if (member.lastError && CONTEXT_LIMIT_PATTERN.test(member.lastError)) {
      items.push({
        id: `context:${member.id}`,
        kind: "context_limit",
        severity: "high",
        memberId: member.id,
        memberName: member.name,
        detail: member.lastError,
      });
      continue;
    }
    if ((member.status === "failed" || member.status === "aborted") && member.lastError) {
      items.push({
        id: `error:${member.id}`,
        kind: "member_error",
        severity: member.status === "failed" ? "high" : "medium",
        memberId: member.id,
        memberName: member.name,
        detail: member.lastError,
      });
    }
  }

  for (const ticket of snapshot.tickets) {
    if (ticketStalled(ticket, snapshot.members)) {
      items.push({
        id: `stalled:${ticket.id}`,
        kind: "ticket_stalled",
        severity: "high",
        ticketId: ticket.id,
        detail: ticket.subject,
      });
    }
  }

  for (const dangling of findDanglingDependencies(snapshot.tickets)) {
    items.push({
      id: `dangling:${dangling.ticketId}:${dangling.dependencyId}`,
      kind: "dangling_dep",
      severity: "medium",
      ticketId: dangling.ticketId,
      dependencyId: dangling.dependencyId,
    });
  }

  return items;
}
