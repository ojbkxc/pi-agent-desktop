/** Read-only legacy migration readiness assessment.
 * Produces review metadata, never an import command, event, approval, or write.
 */
import { decodeTeamExecutionSnapshot, type TeamExecutionSnapshotV1 } from "./worker-projection";
import { projectLegacyTeamEvidence, type LegacyTeamEvidence } from "./legacy-projection";
import type { PlanLike, RuntimeTicketLike } from "../agent-teams-swimlane";

export const LEGACY_MIGRATION_SCHEMA_VERSION = 1 as const;
const MAX_INVENTORY_ROWS = 8192;
const MAX_GRAPH_EDGES = 32768;

export interface LegacyCaptureV1 {
  teamId: string;
  incarnationId: string | null;
  /** Legacy plan/list revisions are not the native execution revision. */
  planRevision: number | null;
  ticketRevision: number | null;
  ticketGeneration: number | null;
  /** Digest of externally frozen backup manifest; not computed/authenticated here. */
  manifestSha256: string;
}
export interface LegacyOfflineVerificationV1 {
  method: "offline-frozen-backup";
  source: LegacyCaptureV1;
  evidenceId: string;
  verifierId: string;
  completeMetadata: true;
  sourceQuiescent: true;
  noPendingDispatch: true;
}

/** Actual structural metadata already acquired by an authorized offline reader.
 * The planner never opens a team directory. Explicit completeness counts avoid
 * treating legacy omitted lifecycle/acceptance files as empty. */
export interface LegacyMigrationMetadataV1 {
  schemaVersion: 1;
  source: LegacyCaptureV1;
  evidence: LegacyTeamEvidence & {
    plan: (PlanLike & { approvedSnapshotPresent: boolean }) | null;
    tickets: readonly RuntimeTicketLike[];
    dispatch: NonNullable<LegacyTeamEvidence["dispatch"]>;
  };
  ticketList: { revision: number | null; generation: number | null; deleted: boolean | null };
  lifecycleRecordCount: number | null;
  acceptanceRecordCount: number | null;
}

export interface LegacyMigrationRequestV1 {
  expectedSource: { teamId: string; incarnationId: string };
  projection: unknown;
  metadata: LegacyMigrationMetadataV1;
  verification: LegacyOfflineVerificationV1 | null;
}

type Scope = "source" | "roster" | "task" | "assignment" | "attempt" | "history";
export interface MigrationIssueV1 {
  code: string;
  scope: Scope;
  ids: string[];
}
export interface BaselineTaskV1 {
  taskId: string;
  origin: "plan" | "ticket";
  dependencyIds: string[];
}
export interface LegacyMigrationReportV1 {
  schemaVersion: typeof LEGACY_MIGRATION_SCHEMA_VERSION;
  kind: "legacy-migration-dry-run";
  status: "blocked" | "baseline-review-required";
  /** Caller declaration matched the captured identifiers, not authenticated proof. */
  verification: "missing" | "mismatched" | "matching-declaration";
  source: LegacyCaptureV1 | null;
  baseline: { workerIds: string[]; tasks: BaselineTaskV1[] } | null;
  blockers: MigrationIssueV1[];
  executionHistory: { status: "not-migratable"; reasons: MigrationIssueV1[] };
  requiresUserConfirmation: true;
  importAuthorized: false;
}

const cmp = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
function record(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw && typeof raw === "object" && !Array.isArray(raw));
}
function validId(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw || raw.length > 256
    || /\p{Cc}/u.test(raw) || /^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u.test(raw)) return false;
  for (const char of raw) {
    const cp = char.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) return false;
  }
  return new TextEncoder().encode(raw).byteLength <= 256;
}
const safeNumber = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function capture(raw: unknown): LegacyCaptureV1 | null {
  if (!record(raw) || !validId(raw.teamId) || !(raw.incarnationId === null || validId(raw.incarnationId))
    || !(raw.planRevision === null || safeNumber(raw.planRevision))
    || !(raw.ticketRevision === null || safeNumber(raw.ticketRevision))
    || !(raw.ticketGeneration === null || (safeNumber(raw.ticketGeneration) && raw.ticketGeneration > 0))
    || typeof raw.manifestSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(raw.manifestSha256)) return null;
  return { teamId: raw.teamId, incarnationId: raw.incarnationId, planRevision: raw.planRevision,
    ticketRevision: raw.ticketRevision, ticketGeneration: raw.ticketGeneration, manifestSha256: raw.manifestSha256 };
}
function add(issues: MigrationIssueV1[], code: string, scope: Scope, ...ids: string[]) {
  issues.push({ code, scope, ids: ids.filter(validId) });
}
function normalized(issues: MigrationIssueV1[]): MigrationIssueV1[] {
  const byKey = new Map(issues.map((issue) => [JSON.stringify(issue), issue]));
  return [...byKey.entries()].sort(([a], [b]) => cmp(a, b)).map(([, issue]) => issue);
}
function rows(snapshot: TeamExecutionSnapshotV1): string {
  return JSON.stringify(snapshot.workers.map((row) => JSON.stringify(row)).sort(cmp));
}
function sameSnapshot(first: TeamExecutionSnapshotV1, second: TeamExecutionSnapshotV1): boolean {
  return first.teamId === second.teamId && first.incarnationId === second.incarnationId
    && first.revision === second.revision && rows(first) === rows(second);
}
function sameCapture(a: LegacyCaptureV1, b: LegacyCaptureV1): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function historyIssues(snapshot: TeamExecutionSnapshotV1, issues: MigrationIssueV1[]) {
  const attempts = new Set<string>();
  const results = new Set<string>();
  const assignments = new Set<string>();
  for (const row of snapshot.workers) {
    if (!validId(row.workerId) || [row.taskId, row.assignmentId, row.attemptId, row.resultId, row.reviewerId]
      .some((value) => value !== null && !validId(value))) add(issues, "invalid_native_identity", "roster", row.workerId);
    if (row.assignmentId !== null) {
      if (assignments.has(row.assignmentId)) add(issues, "duplicate_assignment_identity", "assignment", row.assignmentId);
      assignments.add(row.assignmentId);
    }
    if (row.attemptId !== null) {
      if (attempts.has(row.attemptId)) add(issues, "duplicate_attempt_identity", "attempt", row.attemptId);
      attempts.add(row.attemptId);
      add(issues, "unexpected_native_attempt_in_legacy_source", "attempt", row.attemptId);
    }
    if (row.resultId !== null) {
      if (results.has(row.resultId)) add(issues, "duplicate_result_identity", "history", row.resultId);
      results.add(row.resultId);
      add(issues, "unverified_result_history", "history", row.resultId);
    }
    if (row.delivery === "pending" || row.delivery === "uncertain") {
      add(issues, "unsettled_delivery", "assignment", row.workerId, row.assignmentId ?? "");
    }
    if (row.host === "alive" || row.host === "unreachable" || row.activity !== "unknown") {
      // Activity of any kind, including an idle turn, cannot prove quiescence.
      add(issues, "worker_quiescence_unproven", "roster", row.workerId);
    }
    if (row.acceptance !== "unknown") {
      add(issues, "unverified_acceptance_history", "history", row.workerId, row.assignmentId ?? "");
    }
    if (row.assignmentId !== null) {
      add(issues, "assignment_history_present", "assignment", row.assignmentId);
      if (!row.attemptId) add(issues, "missing_attempt_identity", "assignment", row.assignmentId);
      if (row.delivery === "unknown") add(issues, "delivery_settlement_unproven", "assignment", row.assignmentId);
      if (row.host !== "exited") add(issues, "terminal_host_unproven", "assignment", row.assignmentId);
      if (!row.resultId || !row.reviewerId || !["accepted", "rejected"].includes(row.acceptance)) {
        add(issues, "independent_acceptance_unproven", "assignment", row.assignmentId);
      }
    }
  }
}
function taskGraph(metadata: LegacyMigrationMetadataV1, blockers: MigrationIssueV1[]): BaselineTaskV1[] {
  const byId = new Map<string, BaselineTaskV1>();
  const planMemberIds = new Set(metadata.evidence.plan?.members?.map((member) => member.id));
  let edgeCount = 0;
  function task(raw: unknown, origin: "plan" | "ticket") {
    if (!record(raw) || !validId(raw.id)) { add(blockers, "invalid_task_identity", "task"); return; }
    const taskId = raw.id;
    if (byId.has(taskId)) { add(blockers, "duplicate_task_identity", "task", taskId); return; }
    const deps = origin === "plan" ? raw.dependencies : raw.dependsOn;
    if (!Array.isArray(deps) || deps.length > MAX_GRAPH_EDGES - edgeCount) {
      add(blockers, "dependency_inventory_over_limit_or_missing", "task", taskId);
      return;
    }
    edgeCount += deps.length;
    if (!deps.every(validId) || new Set(deps).size !== deps.length) {
      add(blockers, "invalid_dependencies", "task", taskId);
      return;
    }
    byId.set(taskId, { taskId, origin, dependencyIds: [...deps].sort(cmp) });
    if (origin === "ticket") {
      if (raw.status !== "open") add(blockers, "historical_or_unknown_ticket_state", "task", taskId);
      if (!Array.isArray(raw.assignments)) add(blockers, "assignment_inventory_incomplete", "task", taskId);
      else if (raw.assignments.length) add(blockers, "assignment_history_present", "task", taskId);
    } else if (raw.ownerId !== undefined && (!validId(raw.ownerId)
      || !planMemberIds.has(raw.ownerId))) {
      add(blockers, "unresolved_plan_owner", "task", taskId);
    }
  }
  for (const row of metadata.evidence.plan?.tasks ?? []) task(row, "plan");
  for (const row of metadata.evidence.tickets) task(row, "ticket");

  const outstanding = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const row of byId.values()) {
    let count = 0;
    for (const dep of row.dependencyIds) {
      if (!byId.has(dep)) {
        add(blockers, "unresolved_dependency", "task", row.taskId, dep);
      } else if (byId.get(dep)!.origin !== row.origin) {
        // The legacy plan and runtime ticket stores have independent task
        // namespaces; matching a dangling reference in another is not proof.
        add(blockers, "cross_source_dependency", "task", row.taskId, dep);
      } else {
        count++;
        const list = dependents.get(dep) ?? [];
        list.push(row.taskId);
        dependents.set(dep, list);
      }
    }
    outstanding.set(row.taskId, count);
  }
  const ready = [...outstanding].filter(([, count]) => count === 0).map(([taskId]) => taskId);
  for (let i = 0; i < ready.length; i++) {
    for (const downstream of dependents.get(ready[i]) ?? []) {
      const count = outstanding.get(downstream)! - 1;
      outstanding.set(downstream, count);
      if (count === 0) ready.push(downstream);
    }
  }
  if (ready.length !== byId.size) add(blockers, "dependency_cycle", "task");
  return [...byId.values()].sort((a, b) => cmp(a.taskId, b.taskId));
}

function validateEvidenceShape(metadata: LegacyMigrationMetadataV1, blockers: MigrationIssueV1[]): boolean {
  const evidence = metadata.evidence;
  if (!record(evidence) || !Array.isArray(evidence.team?.members) || !Array.isArray(evidence.tickets)
    || !Array.isArray(evidence.dispatch) || !Object.hasOwn(evidence, "plan")) {
    add(blockers, "metadata_inventory_incomplete", "source");
    return false;
  }
  const plan = evidence.plan;
  if (!plan || !Array.isArray(plan.members) || !Array.isArray(plan.tasks)
    || !safeNumber(plan.revision) || typeof plan.approvedSnapshotPresent !== "boolean") {
    add(blockers, "plan_metadata_incomplete", "source");
    return false;
  }
  if ([evidence.team.members.length, evidence.tickets.length, evidence.dispatch.length, plan.members.length, plan.tasks.length]
    .some((length) => length > MAX_INVENTORY_ROWS)) {
    add(blockers, "metadata_inventory_over_limit", "source");
    return false;
  }
  let assignmentCount = 0;
  for (const ticket of evidence.tickets) {
    if (!record(ticket) || !Array.isArray(ticket.assignments)) {
      add(blockers, "invalid_or_ambiguous_legacy_metadata", "source");
      return false;
    }
    assignmentCount += ticket.assignments.length;
    if (assignmentCount > MAX_INVENTORY_ROWS) {
      add(blockers, "metadata_inventory_over_limit", "source");
      return false;
    }
  }
  if (plan.approvedSnapshotPresent || ("approvedSnapshot" in plan && plan.approvedSnapshot !== null && plan.approvedSnapshot !== undefined)
    || Object.hasOwn(plan, "launch") || ("parentPlanId" in plan && plan.parentPlanId !== null && plan.parentPlanId !== undefined)
    || (plan.state !== "draft" && plan.state !== "review_pending")) {
    add(blockers, "plan_may_have_executed", "source");
  }
  const names = new Set<string>();
  const ids = new Set<string>();
  const configNamesById = new Map<string, string>();
  for (const member of evidence.team.members) {
    if (!record(member) || !validId(member.name) || !validId(member.agentId)) {
      add(blockers, "invalid_roster_identity", "roster"); continue;
    }
    if (names.has(member.name) || ids.has(member.agentId)) add(blockers, "duplicate_roster_identity", "roster", member.agentId);
    names.add(member.name); ids.add(member.agentId);
    configNamesById.set(member.agentId, member.name);
  }
  const planIds = new Set<string>();
  const planNames = new Set<string>();
  for (const member of plan.members) {
    if (!record(member) || !validId(member.id) || !validId(member.name)) {
      add(blockers, "invalid_plan_member", "roster"); continue;
    }
    if (planIds.has(member.id) || planNames.has(member.name)) add(blockers, "duplicate_plan_member", "roster", member.id);
    const configName = configNamesById.get(member.id);
    if (configName !== undefined && configName !== member.name) add(blockers, "cross_source_worker_identity_collision", "roster", member.id);
    planIds.add(member.id); planNames.add(member.name);
  }
  if (!validId(evidence.team.leadAgentId) || evidence.team.members.filter((member) => member.agentId === evidence.team.leadAgentId || member.name === "team-lead").length !== 1) {
    add(blockers, "lead_identity_unverified", "source");
  }
  if (!record(metadata.ticketList) || !safeNumber(metadata.ticketList.revision)
    || !safeNumber(metadata.ticketList.generation) || metadata.ticketList.generation < 1
    || metadata.ticketList.deleted !== false) {
    add(blockers, "ticket_generation_unverified_or_deleted", "source");
  }
  if ((evidence.lifecycle !== undefined && !record(evidence.lifecycle))
    || (evidence.accepted !== undefined && !Array.isArray(evidence.accepted))) {
    add(blockers, "history_inventory_unverified", "history");
  }
  if (!safeNumber(metadata.lifecycleRecordCount) || !safeNumber(metadata.acceptanceRecordCount)) {
    add(blockers, "history_inventory_unverified", "history");
  } else {
    if (metadata.lifecycleRecordCount > 0) add(blockers, "legacy_lifecycle_history_present", "history");
    if (metadata.acceptanceRecordCount > 0) add(blockers, "legacy_acceptance_history_present", "history");
  }
  if (evidence.lifecycle && Object.keys(evidence.lifecycle).length > 0) add(blockers, "legacy_lifecycle_history_present", "history");
  if (evidence.accepted?.length) add(blockers, "legacy_acceptance_history_present", "history");
  if (evidence.dispatch.length) add(blockers, "legacy_dispatch_history_present", "history");
  return true;
}

/**
 * A matching offline verification declaration is necessary but not sufficient
 * import authority. The actual source manifest and quiescence must be checked
 * independently before any future explicit, user-approved offline import.
 */
export function assessLegacyMigration(input: LegacyMigrationRequestV1): LegacyMigrationReportV1 {
  const blockers: MigrationIssueV1[] = [];
  const history: MigrationIssueV1[] = [];
  // No native log is present in a legacy projection. Never invent events,
  // revisions, accepted result, task completion or execution authorization.
  add(history, "missing_authoritative_native_event_log", "history");
  let projection: TeamExecutionSnapshotV1 | null = null;
  let source: LegacyCaptureV1 | null = null;
  let baseline: LegacyMigrationReportV1["baseline"] = null;
  let verification: LegacyMigrationReportV1["verification"] = "missing";

  if (!record(input)) {
    return { schemaVersion: LEGACY_MIGRATION_SCHEMA_VERSION, kind: "legacy-migration-dry-run", status: "blocked",
      verification: "missing", source: null, baseline: null,
      blockers: [{ code: "invalid_migration_request", scope: "source", ids: [] }],
      executionHistory: { status: "not-migratable", reasons: history },
      requiresUserConfirmation: true, importAuthorized: false };
  }
  try {
    if (record(input.projection) && Array.isArray(input.projection.workers) && input.projection.workers.length > MAX_INVENTORY_ROWS) {
      throw new Error("projection inventory exceeds limit");
    }
    projection = decodeTeamExecutionSnapshot(input.projection);
  }
  catch { add(blockers, "invalid_execution_projection", "source"); }
  if (projection) {
    if (projection.revision === null) add(history, "missing_owned_execution_revision", "history");
    else add(blockers, "native_projection_not_legacy_source", "source");
    historyIssues(projection, blockers);
    history.push(...blockers.filter((i) => i.scope === "history" || i.scope === "assignment" || i.scope === "attempt"));
  }

  const metadata = input.metadata;
  if (!record(metadata) || metadata.schemaVersion !== 1) add(blockers, "unsupported_metadata_version", "source");
  else {
    source = capture(metadata.source);
    if (!source) add(blockers, "invalid_source_capture", "source");
    else {
      if (!source.incarnationId || !input.expectedSource || !validId(input.expectedSource.teamId)
        || !validId(input.expectedSource.incarnationId)
        || source.teamId !== input.expectedSource.teamId || source.incarnationId !== input.expectedSource.incarnationId
        || (projection && (source.teamId !== projection.teamId || source.incarnationId !== projection.incarnationId))) {
        add(blockers, "source_identity_or_incarnation_mismatch", "source");
      }
      if (source.planRevision === null || source.ticketRevision === null || source.ticketGeneration === null) {
        add(blockers, "source_revisions_unverified", "source");
      }
      if (input.verification) {
        const verified = capture(input.verification.source);
        verification = verified && sameCapture(source, verified) && input.verification.method === "offline-frozen-backup"
          && input.verification.completeMetadata === true && input.verification.sourceQuiescent === true
          && input.verification.noPendingDispatch === true && validId(input.verification.evidenceId) && validId(input.verification.verifierId)
          ? "matching-declaration" : "mismatched";
      }
    }
    if (verification !== "matching-declaration") add(blockers, "offline_verification_required", "source");
    try {
      if (validateEvidenceShape(metadata, blockers)) {
        const evidence = metadata.evidence;
        if (!source || evidence.teamId !== source.teamId || evidence.plan?.incarnationId !== source.incarnationId
          || evidence.plan?.revision !== source.planRevision
          || metadata.ticketList?.revision !== source.ticketRevision
          || metadata.ticketList?.generation !== source.ticketGeneration) add(blockers, "metadata_capture_identity_mismatch", "source");
        const projected = projectLegacyTeamEvidence(evidence);
        if (!projection || !sameSnapshot(projection, projected)) add(blockers, "projection_metadata_mismatch", "source");
        const tasks = taskGraph(metadata, blockers);
        const workerIds = [...new Set(projected.workers.map((row) => row.workerId))].sort(cmp);
        // Metadata containing any assignment or dispatch history, unknown
        // generation or unresolved task graph cannot establish a clean baseline.
        // No partial subset is emitted on a blocked assessment.
        if (!blockers.length) baseline = { workerIds, tasks };
      }
    } catch {
      add(blockers, "invalid_or_ambiguous_legacy_metadata", "source");
    }
  }
  history.push(...blockers.filter((i) => i.scope === "history" || i.scope === "assignment" || i.scope === "attempt"));
  return {
    schemaVersion: LEGACY_MIGRATION_SCHEMA_VERSION,
    kind: "legacy-migration-dry-run",
    status: baseline ? "baseline-review-required" : "blocked",
    verification,
    source,
    baseline,
    blockers: normalized(blockers),
    executionHistory: { status: "not-migratable", reasons: normalized(history) },
    requiresUserConfirmation: true,
    importAuthorized: false,
  };
}
