/** Versioned local assignment custody. This is an ownership binding, not
 * evidence that a model ran, delivered a result, or was accepted. */
import { createHash } from "node:crypto";
import type { OrdinaryMailboxScope } from "./ordinaryMailboxScope";
import type { MemberLifecycleEntry } from "./teamLifecycle";

export interface AssignmentCustody {
  version: 1;
  scopeSha256: string;
  sessionId: string;
  generation: number;
  executionId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validAssignmentCustody(value: unknown): value is AssignmentCustody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const c = value as Partial<AssignmentCustody>;
  return c.version === 1 && typeof c.scopeSha256 === "string" && /^[0-9a-f]{64}$/.test(c.scopeSha256)
    && typeof c.sessionId === "string" && c.sessionId.length > 0 && c.sessionId !== "unknown-session"
    && Number.isSafeInteger(c.generation) && c.generation! > 0
    && (c.executionId === null || (typeof c.executionId === "string" && UUID.test(c.executionId)));
}

/** Exact recorded team directory, incarnation and member roster identity.
 * No path or prompt is persisted in the assignment. */
export function assignmentCustody(scope: OrdinaryMailboxScope, entry: MemberLifecycleEntry | undefined): AssignmentCustody | undefined {
  if (!entry?.sessionId || entry.name !== scope.recipient || entry.completionEvidenceInvalid) return;
  const roster = JSON.parse(scope.memberIdentity) as unknown[];
  const nonempty = (value: unknown) => typeof value === "string" && !!value;
  if (!(roster[0] === "config" && nonempty(roster[2]) && typeof roster[3] === "number" && Number.isFinite(roster[3])
      || roster[0] === "plan" && nonempty(roster[1]) && typeof roster[2] === "number" && Number.isFinite(roster[2]) && nonempty(roster[3]))) return;
  const result: AssignmentCustody = {
    version: 1,
    scopeSha256: createHash("sha256").update(JSON.stringify([scope.team, scope.directoryIdentity, scope.configIdentity, scope.memberIdentity])).digest("hex"),
    sessionId: entry.sessionId, generation: entry.generation, executionId: entry.executionId ?? null,
  };
  return validAssignmentCustody(result) ? result : undefined;
}

export function matchesAssignmentCustody(recorded: unknown, current: unknown): boolean {
  if (!validAssignmentCustody(recorded) || !validAssignmentCustody(current)) return false;
  return recorded.scopeSha256 === current.scopeSha256 && recorded.sessionId === current.sessionId
    && recorded.executionId === current.executionId
    // Tracked host completion/idle may legitimately advance lifecycle
    // generation. Without execution identity we cannot infer continuity.
    && (recorded.executionId === null ? current.generation === recorded.generation : current.generation >= recorded.generation);
}
