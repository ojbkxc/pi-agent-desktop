"use client";

import { useEffect, useRef, useState } from "react";
import type { TeamWorkbenchSnapshot, WorkbenchMember } from "@/lib/agent-teams-swimlane";

export type ReviveReceipt = "pending" | "acknowledged" | "uncertain";
export type ReviveIdentity = { incarnationId: string; leadSessionId: string };
export type ReviveTarget = { name: string; memberId: string; expectedSessionId: string | null };
export type RemoveReceipt = ReviveReceipt;
export type RemoveReceiptEntry = { target: ReviveTarget; receipt: RemoveReceipt };
type ExpectedMember = Pick<WorkbenchMember, "id" | "name" | "sessionId" | "status" | "circuitBroken">;
export interface TeamReviveActions {
  removeReceipts: RemoveReceiptEntry[];
  removeReceiptFor(member: Pick<WorkbenchMember, "id" | "name">): RemoveReceipt | undefined;
  removalKey(member: ExpectedMember): string | null;
  remove(expected: ExpectedMember, confirmationKey: string): Promise<RemoveReceipt | null>;
  available: boolean;
  receiptFor(memberId: string): ReviveReceipt | undefined;
  busy: boolean;
  revive(expected: Pick<WorkbenchMember, "id" | "name" | "sessionId" | "status" | "circuitBroken">): Promise<ReviveReceipt | null>;
}

type ReceiptEntry = { memberName: string; receipt: ReviveReceipt };

function verifiedIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value
    && value !== "unknown-session" && value !== "unknown";
}

/** A legacy team slug/placeholder lead is never an incarnation receipt. */
export function reviveIdentityOf(snapshot: TeamWorkbenchSnapshot | null, teamName: string | null): ReviveIdentity | null {
  if (!snapshot || !teamName || snapshot.team.id !== teamName) return null;
  const { incarnationId, leadSessionId } = snapshot.team;
  if (!verifiedIdentifier(incarnationId) || incarnationId === teamName || !verifiedIdentifier(leadSessionId)) return null;
  return { incarnationId, leadSessionId };
}

export function reviveTargetOf(member: Pick<WorkbenchMember, "id" | "name" | "sessionId">): ReviveTarget | null {
  if (!verifiedIdentifier(member.id) || !verifiedIdentifier(member.name) || member.name === "*" || member.name === "@idle"
    || (member.sessionId !== null && !verifiedIdentifier(member.sessionId))) return null;
  return { name: member.name, memberId: member.id, expectedSessionId: member.sessionId };
}

function recovering(member: WorkbenchMember): boolean {
  return Boolean(member.circuitBroken || ["parked", "aborted", "failed"].includes(member.status));
}

/** Only an observed, uniquely identified live session with a healthy state
 * clears a revive lock. Different error text, a poll, or replay isn't evidence
 * that a lost action receipt can safely be retried. */
export function observedMemberRecovery(member: WorkbenchMember): boolean {
  return !recovering(member) && verifiedIdentifier(member.sessionId)
    && (member.status === "running" || member.status === "idle" || member.status === "completed");
}

export function verifiedReviveReceipt(ok: boolean, payload: unknown, teamName: string, identity: ReviveIdentity, target: ReviveTarget): boolean {
  if (!ok || !payload || typeof payload !== "object") return false;
  const data = payload as { ok?: unknown; team?: unknown; action?: unknown; identity?: unknown; results?: unknown };
  if (data.ok !== true || data.team !== teamName || data.action !== "revive"
    || !data.identity || typeof data.identity !== "object"
    || !Array.isArray(data.results) || data.results.length !== 1) return false;
  const echoed = data.identity as Partial<ReviveIdentity>;
  if (echoed.incarnationId !== identity.incarnationId || echoed.leadSessionId !== identity.leadSessionId) return false;
  const result = data.results[0] as Partial<ReviveTarget> & { status?: unknown; sessionId?: unknown } | null;
  return Boolean(result && result.name === target.name && result.memberId === target.memberId
    && result.expectedSessionId === target.expectedSessionId && result.status === "revived"
    && verifiedIdentifier(result.sessionId));
}

/** A removal is destructive and must be bound to a reviewed non-lead member.
 * Running and queued members must be stopped or settled before removal.
 * Unknown/legacy identities and duplicate roster rows are
 * not treated as safe to remove. */
export function removableMember(snapshot: TeamWorkbenchSnapshot, expected: ExpectedMember): WorkbenchMember | null {
  const matches = snapshot.members.filter(member => member.id === expected.id);
  const member = matches.length === 1 ? matches[0] : null;
  if (!member || member.isLead || snapshot.members[0]?.id === member.id
    || snapshot.members.filter(item => item.name === member.name).length !== 1
    || !reviveTargetOf(member)
    || !["idle", "parked", "completed", "failed", "aborted"].includes(member.status)
    || member.name !== expected.name || member.sessionId !== expected.sessionId || member.status !== expected.status
    || Boolean(member.circuitBroken) !== Boolean(expected.circuitBroken)) return null;
  return member;
}

export function verifiedRemoveReceipt(ok: boolean, payload: unknown, teamName: string, identity: ReviveIdentity, target: ReviveTarget): boolean {
  if (!ok || !payload || typeof payload !== "object") return false;
  const data = payload as { ok?: unknown; team?: unknown; action?: unknown; identity?: unknown; results?: unknown };
  if (data.ok !== true || data.team !== teamName || data.action !== "remove"
    || !data.identity || typeof data.identity !== "object"
    || !Array.isArray(data.results) || data.results.length !== 1) return false;
  const echoed = data.identity as Partial<ReviveIdentity>;
  const result = data.results[0] as Partial<ReviveTarget> & { status?: unknown } | null;
  return echoed.incarnationId === identity.incarnationId && echoed.leadSessionId === identity.leadSessionId
    && Boolean(result && result.name === target.name && result.memberId === target.memberId
      && result.expectedSessionId === target.expectedSessionId && result.status === "removed");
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
  observedIdentity = reviveIdentityOf(snapshot, teamName),
): TeamReviveActions {
  const currentIdentity = reviveIdentityOf(snapshot, teamName);
  // The caller's selection gate must agree with the currently rendered
  // workbench. Never fall back to an unscoped revive when identity is absent.
  const identity = currentIdentity && observedIdentity
    && currentIdentity.incarnationId === observedIdentity.incarnationId
    && currentIdentity.leadSessionId === observedIdentity.leadSessionId ? currentIdentity : null;
  const scope = identity && teamName ? JSON.stringify([teamName, identity.incarnationId, identity.leadSessionId]) : null;
  const available = Boolean(scope && isLive);
  const context = useRef({ snapshot, teamName, scope, identity, isLive });
  context.current = { snapshot, teamName, scope, identity, isLive };
  const ledger = useRef(new Map<string, Map<string, ReceiptEntry>>());
  const removeLedger = useRef(new Map<string, Map<string, RemoveReceiptEntry>>());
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
  const removalFor = (key: string, member: Pick<WorkbenchMember, "id" | "name">) =>
    [...(removeLedger.current.get(key)?.values() ?? [])].find(entry => entry.target.memberId === member.id
      || (entry.receipt !== "acknowledged" && entry.target.name === member.name))?.receipt;
  const removeReceiptFor: TeamReviveActions["removeReceiptFor"] = member => isLive && scope ? removalFor(scope, member) : undefined;
  const pendingIn = (key: string) => [...(ledger.current.get(key)?.values() ?? []),
    ...(removeLedger.current.get(key)?.values() ?? [])].some(entry => entry.receipt === "pending");
  const busy = Boolean(isLive && scope && pendingIn(scope));
  const removeReceipts = isLive && scope ? [...(removeLedger.current.get(scope)?.values() ?? [])] : [];
  const removalKey: TeamReviveActions["removalKey"] = expected => {
    const live = context.current;
    if (!live.isLive || !live.snapshot || !live.scope || live.scope !== scope) return null;
    const member = removableMember(live.snapshot, expected);
    if (!member || pendingIn(live.scope) || ledger.current.get(live.scope)?.has(member.id) || removalFor(live.scope, member)) return null;
    return JSON.stringify([live.scope, reviveTargetOf(member), member.status, Boolean(member.circuitBroken)]);
  };

  const revive: TeamReviveActions["revive"] = async (expected) => {
    const memberId = expected.id;
    const live = context.current;
    if (!live.isLive || !live.scope || !live.identity || !live.snapshot || !live.teamName || live.scope !== scope) return null;
    const members = live.snapshot.members;
    const matches = members.filter(member => member.id === memberId);
    const member = matches.length === 1 ? matches[0] : null;
    if (!member || member.isLead || members[0]?.id === memberId || member.name === "*" || member.name === "@idle"
      || !member.name || members.filter(item => item.name === member.name).length !== 1 || !recovering(member)
      || member.name !== expected.name || member.sessionId !== expected.sessionId || member.status !== expected.status
      || Boolean(member.circuitBroken) !== Boolean(expected.circuitBroken)) return null;
    const target = reviveTargetOf(member);
    if (!target) return null;
    const entries = ledger.current.get(live.scope) ?? new Map<string, ReceiptEntry>();
    if (entries.has(memberId) || pendingIn(live.scope) || removalFor(live.scope, member)) return null;
    ledger.current.set(live.scope, entries);
    entries.set(memberId, { memberName: member.name, receipt: "pending" });
    touch();
    let receipt: ReviveReceipt = "uncertain";
    try {
      const response = await fetch(`/api/teams/${encodeURIComponent(live.teamName)}/members`, {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "revive",
          names: [target.name],
          resetCircuit: Boolean(member.circuitBroken),
          identity: live.identity,
          targets: [target],
        }),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (verifiedReviveReceipt(response.ok, payload, live.teamName, live.identity, target)) receipt = "acknowledged";
    } catch {
      // Failure may be after ensureLive triggered. Never infer a safe retry.
    } finally {
      entries.set(memberId, { memberName: member.name, receipt });
      // A late response is evidence only for the exact operation scope.
      // Keep its lock in the old ledger; don't refresh/focus the new team.
      if (context.current.scope === live.scope && context.current.isLive) touch();
    }
    return context.current.scope === live.scope && context.current.isLive ? receipt : null;
  };

  const remove: TeamReviveActions["remove"] = async (expected, confirmationKey) => {
    const live = context.current;
    if (!live.isLive || !live.scope || !live.identity || !live.teamName || !live.snapshot
      || removalKey(expected) !== confirmationKey) return null;
    const target = reviveTargetOf(expected);
    if (!target) return null;
    const entries = removeLedger.current.get(live.scope) ?? new Map<string, RemoveReceiptEntry>();
    removeLedger.current.set(live.scope, entries);
    entries.set(target.memberId, { target, receipt: "pending" });
    touch();
    let receipt: RemoveReceipt = "uncertain";
    try {
      const response = await fetch(`/api/teams/${encodeURIComponent(live.teamName)}/members`, {
        method: "POST",
        signal: AbortSignal.timeout(20_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "remove", names: [target.name], identity: live.identity, targets: [target] }),
      });
      const payload: unknown = await response.json().catch(() => null);
      if (verifiedRemoveReceipt(response.ok, payload, live.teamName, live.identity, target)) receipt = "acknowledged";
    } catch {
      // Partial stop/roster updates are possible; absence of a response is not failure evidence.
    } finally {
      entries.set(target.memberId, { target, receipt });
      if (context.current.scope === live.scope && context.current.isLive) touch();
    }
    return context.current.scope === live.scope && context.current.isLive ? receipt : null;
  };

  return { available, receiptFor, busy, revive, removeReceipts, removeReceiptFor, removalKey, remove };
}
