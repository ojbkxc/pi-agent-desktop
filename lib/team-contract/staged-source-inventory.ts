/** Sanitize the *already verified* staging metadata into original structural
 * records. No file access or authorization. Display names are used only to
 * detect ambiguous identity collisions and are never retained in this result.
 */
import type { LegacyCaptureV1, LegacyMigrationMetadataV1 } from "./migration-plan";

export type InventoryNamespace = "team-config" | "plan" | "ticket";
export interface OriginalIdentity {
  value: string;
  field: string; // JSON pointer in the pinned metadata.json document
}
export interface OriginalRosterRecord {
  origin: "team-config" | "plan";
  identity: OriginalIdentity;
  roleClaim: { kind: "legacy-config-lead-id" | "unspecified"; field: string | null };
  projectionCorrelation: "exact-id-present" | "not-projected" | "explicit-lead-excluded";
}
export interface OriginalTaskRecord {
  origin: "plan" | "ticket";
  identity: OriginalIdentity;
  dependencies: OriginalIdentity[];
  owner: {
    kind: "explicit-plan-owner-id" | "missing-plan-owner-id" | "ticket-owner-unavailable";
    field: string;
    value: string | null;
    excludedCreatorField: string | null;
  };
  legacyState: { value: string; field: string };
  proposedState: "pending-review-only";
}
export interface OriginalIdentityConflict {
  code: "display_name_collision_distinct_ids" | "same_id_multiple_sources"
    | "lead_name_without_matching_id" | "plan_lead_label_not_role" | "projection_omits_source_identity";
  identities: OriginalIdentity[];
}
export interface StagedPayloadDigests {
  metadataSha256: string;
  projectionSha256: string;
  freezeSha256: string;
}
export interface StagedSourceInventory {
  source: LegacyCaptureV1;
  payloadDigests: StagedPayloadDigests;
  signerKeySha256: string; // SHA-256 of the verified supplied Ed25519 SPKI DER
  plan: { identity: OriginalIdentity; revision: number; revisionField: string; state: string; stateField: string };
  lead: OriginalIdentity;
  sourceRevisions: { planField: string; ticketRevisionField: string; ticketGenerationField: string };
  roster: OriginalRosterRecord[];
  tasks: OriginalTaskRecord[];
  identityConflicts: OriginalIdentityConflict[];
  projectedWorkerIds: string[];
  history: {
    lifecycleRecordCount: number; lifecycleCountField: string;
    acceptanceRecordCount: number; acceptanceCountField: string;
    dispatchRecordCount: number; dispatchField: string;
    ticketAssignmentCount: number; ticketAssignmentsFields: string[];
    evidence: "signed-metadata-counts-not-runtime-proof";
  };
}
const cmp = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const original = (value: string, field: string): OriginalIdentity => ({ value, field });
const sortIdentities = (identities: OriginalIdentity[]) => [...identities].sort((a, b) => cmp(a.field, b.field) || cmp(a.value, b.value));

/** Called only after the legacy assessor has validated clean inventory.
 * The public preview consumes this data ONLY from the staged verifier's
 * private provenance map, never trusts directly supplied copies of it.
 */
export function sanitizeVerifiedSourceInventory(
  metadata: LegacyMigrationMetadataV1, projectedWorkerIds: readonly string[], payloadDigests: StagedPayloadDigests, signerKeySha256: string,
): StagedSourceInventory {
  const { evidence } = metadata;
  const plan = evidence.plan;
  if (!plan || typeof plan.planId !== "string" || typeof plan.revision !== "number" || typeof plan.state !== "string"
    || !Array.isArray(plan.members) || !Array.isArray(plan.tasks)
    || typeof metadata.lifecycleRecordCount !== "number" || typeof metadata.acceptanceRecordCount !== "number") {
    throw new Error("verified inventory incomplete");
  }
  const projected = new Set(projectedWorkerIds);
  const lead = original(evidence.team.leadAgentId, "/evidence/team/leadAgentId");
  const roster: OriginalRosterRecord[] = [];
  const conflicts: OriginalIdentityConflict[] = [];
  const configByName = new Map<string, OriginalIdentity>();
  const configById = new Map<string, OriginalIdentity>();
  function addConflict(code: OriginalIdentityConflict["code"], ...identities: OriginalIdentity[]) {
    conflicts.push({ code, identities: sortIdentities(identities) });
  }
  for (const [index, member] of evidence.team.members.entries()) {
    const identity = original(member.agentId, `/evidence/team/members/${index}/agentId`);
    const explicitLead = member.agentId === lead.value;
    configByName.set(member.name, identity);
    configById.set(member.agentId, identity);
    roster.push({
      origin: "team-config", identity,
      roleClaim: explicitLead ? { kind: "legacy-config-lead-id", field: lead.field } : { kind: "unspecified", field: null },
      projectionCorrelation: explicitLead ? "explicit-lead-excluded" : projected.has(member.agentId) ? "exact-id-present" : "not-projected",
    });
    if (member.name === "team-lead" && !explicitLead) addConflict("lead_name_without_matching_id", lead, identity);
    if (!explicitLead && !projected.has(member.agentId)) addConflict("projection_omits_source_identity", identity);
  }
  for (const [index, member] of plan.members.entries()) {
    const identity = original(member.id, `/evidence/plan/members/${index}/id`);
    const sameName = configByName.get(member.name);
    const sameId = configById.get(member.id);
    // Never use a display-name join as migration identity. Keep both rows.
    if (sameName && sameName.value !== member.id) addConflict("display_name_collision_distinct_ids", sameName, identity);
    if (sameId) addConflict("same_id_multiple_sources", sameId, identity);
    if (member.name === "team-lead") addConflict("plan_lead_label_not_role", identity);
    if (!projected.has(member.id)) addConflict("projection_omits_source_identity", identity);
    roster.push({
      origin: "plan", identity, roleClaim: { kind: "unspecified", field: null },
      projectionCorrelation: projected.has(member.id) ? "exact-id-present" : "not-projected",
    });
  }

  const tasks: OriginalTaskRecord[] = [];
  for (const [index, task] of plan.tasks.entries()) {
    const path = `/evidence/plan/tasks/${index}`;
    tasks.push({
      origin: "plan", identity: original(task.id, `${path}/id`),
      dependencies: task.dependencies.map((id, n) => original(id, `${path}/dependencies/${n}`)),
      owner: {
        kind: task.ownerId === undefined ? "missing-plan-owner-id" : "explicit-plan-owner-id",
        field: `${path}/ownerId`, value: task.ownerId ?? null, excludedCreatorField: null,
      },
      legacyState: { value: plan.state, field: "/evidence/plan/state" },
      proposedState: "pending-review-only",
    });
  }
  for (const [index, ticket] of evidence.tickets.entries()) {
    const path = `/evidence/tickets/${index}`;
    if (!Array.isArray(ticket.dependsOn)) throw new Error("verified dependencies missing");
    tasks.push({
      origin: "ticket", identity: original(ticket.id, `${path}/id`),
      dependencies: ticket.dependsOn.map((id, n) => original(id, `${path}/dependsOn/${n}`)),
      // A creator (often a member *name*) is not a task owner. Preserve only
      // the field reference and the missing owner evidence, not the name.
      owner: { kind: "ticket-owner-unavailable", field: `${path}/assignments`, value: null, excludedCreatorField: `${path}/createdBy` },
      legacyState: { value: ticket.status, field: `${path}/status` },
      proposedState: "pending-review-only",
    });
  }
  roster.sort((a, b) => cmp(a.origin, b.origin) || cmp(a.identity.value, b.identity.value));
  tasks.sort((a, b) => cmp(a.origin, b.origin) || cmp(a.identity.value, b.identity.value));
  conflicts.sort((a, b) => cmp(JSON.stringify(a), JSON.stringify(b)));
  return {
    source: { ...metadata.source }, payloadDigests: { ...payloadDigests }, signerKeySha256,
    plan: {
      identity: original(plan.planId, "/evidence/plan/planId"), revision: plan.revision, revisionField: "/evidence/plan/revision",
      state: plan.state, stateField: "/evidence/plan/state",
    },
    lead,
    sourceRevisions: { planField: "/source/planRevision", ticketRevisionField: "/ticketList/revision", ticketGenerationField: "/ticketList/generation" },
    roster, tasks, identityConflicts: conflicts, projectedWorkerIds: [...projectedWorkerIds].sort(cmp),
    history: {
      lifecycleRecordCount: metadata.lifecycleRecordCount, lifecycleCountField: "/lifecycleRecordCount",
      acceptanceRecordCount: metadata.acceptanceRecordCount, acceptanceCountField: "/acceptanceRecordCount",
      dispatchRecordCount: evidence.dispatch.length, dispatchField: "/evidence/dispatch",
      ticketAssignmentCount: evidence.tickets.reduce((n, ticket) => n + ticket.assignments.length, 0),
      ticketAssignmentsFields: evidence.tickets.map((_, index) => `/evidence/tickets/${index}/assignments`),
      evidence: "signed-metadata-counts-not-runtime-proof",
    },
  };
}
