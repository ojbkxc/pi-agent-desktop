import type { AcceptedRecordLike, LifecycleEntryLike, PlanLike, RuntimeTicketLike, TeamFileMemberLike } from "../agent-teams-swimlane";
import { decodeTeamExecutionSnapshot, TeamExecutionContractError, type DeliveryState, type TeamExecutionSnapshotV1, type WorkerProjectionV1 } from "./worker-projection";

/** A structural subset of a validated desktop dispatch sidecar record.
 * clientRequestId identifies an admission/delivery command, NOT a worker run. */
export interface LegacyDispatchEvidence {
  clientRequestId: string;
  ticketId: string;
  assignmentId: string;
  toMember: string;
  outcome: string;
}

/** The caller supplies read-only evidence from the built-in engine. This pure
 * adapter does no IO and does not use best-effort records for any authorization. */
export interface LegacyTeamEvidence {
  teamId: string;
  team: { leadAgentId: string; members: readonly Pick<TeamFileMemberLike, "agentId" | "name">[] };
  plan?: PlanLike | null;
  tickets?: readonly RuntimeTicketLike[];
  lifecycle?: Readonly<Record<string, LifecycleEntryLike>>;
  accepted?: readonly AcceptedRecordLike[];
  dispatch?: readonly LegacyDispatchEvidence[];
}

function unknownRow(workerId: string, taskId: string | null, assignmentId: string | null, delivery: DeliveryState): WorkerProjectionV1 {
  return {
    workerId, taskId, assignmentId, attemptId: null, delivery,
    host: "unknown", activity: "unknown", resultId: null, acceptance: "unknown", reviewerId: null,
  };
}

function deliveryOf(record: LegacyDispatchEvidence): DeliveryState {
  switch (record.outcome) {
    // Transport accepted the message; it does not prove worker execution.
    case "injected": case "woken": case "revived": case "buffered": return "sent";
    // A persisted in-flight send or error may already have reached its recipient.
    case "pending-send": case "failed": return "uncertain";
    // prepared proves an intent, not an attempt or a settled delivery.
    case "prepared": return "pending";
    default: return "unknown";
  }
}

/**
 * Explicitly conservative migration adapter: a canonical roster ID is required
 * to correlate ticket assignees by name. A legacy accepted.jsonl member/session
 * entry has no attempt/result/reviewer ID; it cannot prove independent review.
 * A persisted lifecycle status or an ended ticket is not a fresh host verdict.
 * No capacity, scheduling, automatic retry or mutation decisions use this model.
 */
export function projectLegacyTeamEvidence(input: LegacyTeamEvidence): TeamExecutionSnapshotV1 {
  const byName = new Map<string, string>();
  const identities = new Set<string>();
  function add(name: string, workerId: string): void {
    if (!name.trim() || !workerId.trim() || byName.has(name) || identities.has(workerId)) {
      throw new TeamExecutionContractError("legacy roster has missing or ambiguous worker identity");
    }
    byName.set(name, workerId);
    identities.add(workerId);
  }
  for (const member of input.team.members) {
    if (member.agentId === input.team.leadAgentId || member.name === "team-lead") continue;
    add(member.name, member.agentId);
  }
  const planNames = new Set<string>();
  for (const member of input.plan?.members ?? []) {
    if (!member.name.trim() || !member.id.trim() || planNames.has(member.name)) {
      throw new TeamExecutionContractError("legacy plan has ambiguous worker identity");
    }
    planNames.add(member.name);
    // Existing config is the identity authority; the plan fills missing members.
    if (!byName.has(member.name) && member.name !== "team-lead") add(member.name, member.id);
  }

  const receipts = new Map<string, LegacyDispatchEvidence[]>();
  const commands = new Set<string>();
  for (const evidence of input.dispatch ?? []) {
    if (!evidence.clientRequestId.trim() || !evidence.ticketId.trim() || !evidence.assignmentId.trim() || !evidence.toMember.trim()) {
      throw new TeamExecutionContractError("legacy dispatch has missing identity");
    }
    const command = JSON.stringify([evidence.ticketId, evidence.clientRequestId]);
    if (commands.has(command)) throw new TeamExecutionContractError("legacy dispatch has duplicate command identity");
    commands.add(command);
    const key = JSON.stringify([evidence.ticketId, evidence.assignmentId]);
    const matching = receipts.get(key) ?? [];
    matching.push(evidence);
    receipts.set(key, matching);
  }

  const workers: WorkerProjectionV1[] = [];
  const assigned = new Set<string>();
  const tickets = new Set<string>();
  const knownAssignments = new Set<string>();
  for (const ticket of input.tickets ?? []) {
    if (!ticket.id.trim() || tickets.has(ticket.id)) throw new TeamExecutionContractError("legacy tickets have ambiguous identity");
    tickets.add(ticket.id);
    for (const assignment of ticket.assignments) {
      const key = JSON.stringify([ticket.id, assignment.id]);
      if (!assignment.id.trim() || knownAssignments.has(key)) throw new TeamExecutionContractError("legacy assignments have ambiguous identity");
      knownAssignments.add(key);
      const workerId = byName.get(assignment.assignee);
      if (!workerId) {
        // An orphan isn't an available worker and must not silently disappear.
        throw new TeamExecutionContractError("legacy assignment has unresolved worker identity");
      }
      assigned.add(workerId);
      const matches = receipts.get(key) ?? [];
      if (matches.some((evidence) => evidence.toMember !== assignment.assignee)) {
        throw new TeamExecutionContractError("legacy dispatch recipient contradicts assignment identity");
      }
      // Multiple command records for a single assignment cannot establish the
      // attempt currently being viewed; do not select a winner by timestamp.
      workers.push(unknownRow(workerId, ticket.id, assignment.id, matches.length === 1 ? deliveryOf(matches[0]) : "unknown"));
    }
  }
  // A sidecar can legitimately exist before the ticket rewrite (prepared).
  // It proves no assignment/worker run. Other orphan records are unverified data.
  for (const [key, matches] of receipts) {
    if (!knownAssignments.has(key) && matches.some((evidence) => evidence.outcome !== "prepared")) {
      throw new TeamExecutionContractError("legacy dispatch references an unresolved assignment");
    }
  }
  for (const workerId of identities) {
    if (!assigned.has(workerId)) workers.push(unknownRow(workerId, null, null, "unknown"));
  }
  return decodeTeamExecutionSnapshot({
    schemaVersion: 1,
    teamId: input.teamId,
    incarnationId: input.plan?.incarnationId ?? null,
    revision: null, // legacy plan revision is not the owned execution revision
    workers,
  });
}
