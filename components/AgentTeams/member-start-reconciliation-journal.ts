/** Browser-side reconciliation receipt journal. It is not a new start permit
 * or a server lock. Keep the original exact request across lost replies and
 * key rotations; only its own verified historical receipt settles it. */
import { decodeStartRecoveryReconcileReceipt, validStartRecoveryReconcileRequest,
  type StartRecoveryCandidate, type StartRecoveryReconcileReceipt, type StartRecoveryReconcileRequest, type StartRecoveryRequest } from "@/lib/team-contract/member-start-recovery";

export const MEMBER_START_RECONCILIATION_PREFIX = "pi-team-start-reconciliation-v1:";
const LIMIT = 512;
export interface ReconciliationJournalEntry {
  request: StartRecoveryReconcileRequest;
  phase: "pending" | "unknown" | "reconciled";
  receipt?: StartRecoveryReconcileReceipt;
}
export const reconciliationScope = (request: StartRecoveryRequest) => JSON.stringify([request.team, request.identity.incarnationId, request.identity.leadSessionId]);
export const reconciliationAttemptKey = (request: StartRecoveryReconcileRequest) => JSON.stringify([reconciliationScope(request),
  request.target.name.toLowerCase(), request.target.memberId, request.target.admittedAt, request.target.sessionId, request.target.executionId, request.target.observedAt]);
export const reconciliationRequestKey = (request: StartRecoveryReconcileRequest) => JSON.stringify([reconciliationAttemptKey(request),
  request.target.name, request.target.generation, request.target.status, request.reconciliationKey]);
export function candidateIsReconciliationAttempt(candidate: StartRecoveryCandidate, request: StartRecoveryReconcileRequest): boolean {
  const target = request.target;
  return candidate.name === target.name && candidate.memberId === target.memberId && candidate.admittedAt === target.admittedAt &&
    candidate.receipt?.sessionId === target.sessionId && candidate.receipt.executionId === target.executionId && candidate.receipt.observedAt === target.observedAt;
}
const inFlight = new Set<string>();
const listeners = new Set<() => void>();
export function subscribeReconciliationJournal(listener: () => void) {
  listeners.add(listener); return () => { listeners.delete(listener); };
}
function notify() { for (const listener of listeners) listener(); }
function read(scope: string): ReconciliationJournalEntry[] {
  const raw = localStorage.getItem(MEMBER_START_RECONCILIATION_PREFIX + scope);
  if (raw === null) return [];
  const value: unknown = JSON.parse(raw);
  if (!Array.isArray(value) || value.length > LIMIT) throw Error("Invalid reconciliation journal");
  const entries: ReconciliationJournalEntry[] = [];
  for (const row of value) {
    if (!row || !validStartRecoveryReconcileRequest(row.request) || reconciliationScope(row.request) !== scope ||
      !["pending", "unknown", "reconciled"].includes(row.phase)) throw Error("Invalid reconciliation record");
    const receipt = row.phase === "reconciled" ? decodeStartRecoveryReconcileReceipt(row.receipt, row.request) : null;
    if (row.phase === "reconciled" ? !receipt : row.receipt !== undefined) throw Error("Invalid reconciliation receipt");
    // Retain only the exact request fields the contract permits; never expose
    // arbitrary journal metadata in the view or the next request.
    const { team, identity, target, reconciliationKey } = row.request as StartRecoveryReconcileRequest;
    entries.push({ request: { team, identity: { ...identity }, target: { ...target }, reconciliationKey }, phase: row.phase, ...(receipt ? { receipt } : {}) });
  }
  if (new Set(entries.map(entry => reconciliationAttemptKey(entry.request))).size !== entries.length) throw Error("Duplicate reconciliation attempt");
  return entries;
}
export function readReconciliationJournal(scope: string): ReconciliationJournalEntry[] | null {
  try { return read(scope).map(entry => entry.phase === "pending" && !inFlight.has(reconciliationRequestKey(entry.request)) ? { ...entry, phase: "unknown" } : entry); }
  catch { return null; }
}
export function beginReconciliation(request: StartRecoveryReconcileRequest): boolean {
  try {
    if (!validStartRecoveryReconcileRequest(request)) return false;
    const scope = reconciliationScope(request), current = read(scope);
    if (current.length >= LIMIT || current.some(entry => reconciliationAttemptKey(entry.request) === reconciliationAttemptKey(request))) return false;
    localStorage.setItem(MEMBER_START_RECONCILIATION_PREFIX + scope, JSON.stringify([...current, { request, phase: "pending" }]));
    inFlight.add(reconciliationRequestKey(request));
    notify(); return true;
  } catch { return false; }
}
/** Exact 2xx or read-only historical receipt settles; absence is not proof. */
export function settleReconciliation(request: StartRecoveryReconcileRequest, value: unknown): boolean {
  try {
    const scope = reconciliationScope(request), current = read(scope), key = reconciliationRequestKey(request);
    const entry = current.find(row => reconciliationRequestKey(row.request) === key);
    if (!entry) return false;
    const receipt = decodeStartRecoveryReconcileReceipt(value, request);
    if (entry.phase === "reconciled") return Boolean(receipt);
    const next: ReconciliationJournalEntry = receipt ? { request, phase: "reconciled", receipt } : { request, phase: "unknown" };
    localStorage.setItem(MEMBER_START_RECONCILIATION_PREFIX + scope, JSON.stringify(current.map(row => reconciliationRequestKey(row.request) === key ? next : row)));
    return Boolean(receipt);
  } catch { return false; }
  finally { inFlight.delete(reconciliationRequestKey(request)); notify(); }
}
