"use client";

import { useEffect, useRef, useState } from "react";
import type { TeamWorkbenchSnapshot, WorkbenchMember } from "@/lib/agent-teams-swimlane";

export type ReviveReceipt = "pending" | "acknowledged" | "uncertain";
export interface TeamReviveActions {
  receiptFor(memberId: string): ReviveReceipt | undefined;
  busy: boolean;
  revive(expected: Pick<WorkbenchMember, "id" | "name" | "sessionId" | "status" | "circuitBroken">): Promise<ReviveReceipt | null>;
}

type ReceiptEntry = { memberName: string; receipt: ReviveReceipt };

function recovering(member: WorkbenchMember): boolean {
  return Boolean(member.circuitBroken || ["parked", "aborted", "failed"].includes(member.status));
}

/** Only an observed, uniquely identified live session with a healthy state
 * clears a revive lock. Different error text, a poll, or replay isn't evidence
 * that a lost action receipt can safely be retried. */
export function observedMemberRecovery(member: WorkbenchMember): boolean {
  return !recovering(member) && Boolean(member.sessionId)
    && (member.status === "running" || member.status === "idle" || member.status === "completed");
}

export function verifiedReviveReceipt(ok: boolean, payload: unknown, teamName: string, memberName: string): boolean {
  if (!ok || !payload || typeof payload !== "object") return false;
  const data = payload as { ok?: unknown; team?: unknown; action?: unknown; results?: Array<{ name?: unknown; status?: unknown }> };
  return data.ok === true && data.team === teamName && data.action === "revive"
    && Array.isArray(data.results) && data.results.length === 1
    && data.results[0]?.name === memberName && data.results[0]?.status === "revived";
}

/**
 * One in-memory receipt ledger for the team's attention list and inspector.
 * A mutation is recorded before dispatch, even while React is flushing. It
 * stays locked through revalidation, replay and switching visible panels.
 * A changed team incarnation owns a separate ledger; no receipt is projected
 * into historical frames. This is a workbench guard, not server idempotency.
 */
export function useTeamReviveActions(
  snapshot: TeamWorkbenchSnapshot | null,
  teamName: string | null,
  isLive: boolean,
): TeamReviveActions {
  const scope = snapshot && teamName && snapshot.team.id === teamName
    ? JSON.stringify([teamName, snapshot.team.incarnationId]) : null;
  const context = useRef({ snapshot, teamName, scope, isLive });
  context.current = { snapshot, teamName, scope, isLive };
  const ledger = useRef(new Map<string, Map<string, ReceiptEntry>>());
  const [version, setVersion] = useState(0);
  const touch = () => setVersion(current => current + 1);

  useEffect(() => {
    if (!isLive || !scope || !snapshot) return;
    const entries = ledger.current.get(scope);
    if (!entries) return;
    let changed = false;
    for (const [id, entry] of entries) {
      if (entry.receipt === "pending") continue;
      const matches = snapshot.members.filter(member => member.id === id);
      if (matches.length === 1 && matches[0].name === entry.memberName
        && snapshot.members.filter(member => member.name === entry.memberName).length === 1
        && observedMemberRecovery(matches[0])) {
        entries.delete(id);
        changed = true;
      }
    }
    if (!entries.size) ledger.current.delete(scope);
    if (changed) setVersion(current => current + 1);
  }, [snapshot, scope, isLive, version]);

  const receiptFor = (memberId: string) => isLive && scope ? ledger.current.get(scope)?.get(memberId)?.receipt : undefined;
  const busy = Boolean(isLive && scope && [...(ledger.current.get(scope)?.values() ?? [])].some(entry => entry.receipt === "pending"));

  const revive: TeamReviveActions["revive"] = async (expected) => {
    const memberId = expected.id;
    const live = context.current;
    if (!live.isLive || !live.scope || !live.snapshot || !live.teamName || live.scope !== scope) return null;
    const members = live.snapshot.members;
    const matches = members.filter(member => member.id === memberId);
    const member = matches.length === 1 ? matches[0] : null;
    if (!member || member.isLead || members[0]?.id === memberId || member.name === "*" || member.name === "@idle"
      || !member.name || members.filter(item => item.name === member.name).length !== 1 || !recovering(member)
      || member.name !== expected.name || member.sessionId !== expected.sessionId || member.status !== expected.status
      || Boolean(member.circuitBroken) !== Boolean(expected.circuitBroken)) return null;
    const entries = ledger.current.get(live.scope) ?? new Map<string, ReceiptEntry>();
    if (entries.has(memberId) || [...entries.values()].some(entry => entry.receipt === "pending")) return null;
    ledger.current.set(live.scope, entries);
    entries.set(memberId, { memberName: member.name, receipt: "pending" });
    touch();
    let receipt: ReviveReceipt = "uncertain";
    try {
      const response = await fetch(`/api/teams/${encodeURIComponent(live.teamName)}/members`, {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "revive", names: [member.name], resetCircuit: Boolean(member.circuitBroken) }),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (verifiedReviveReceipt(response.ok, payload, live.teamName, member.name)) receipt = "acknowledged";
    } catch {
      // Failure may be after ensureLive triggered. Never infer a safe retry.
    } finally {
      entries.set(memberId, { memberName: member.name, receipt });
      touch();
    }
    return receipt;
  };

  return { receiptFor, busy, revive };
}
