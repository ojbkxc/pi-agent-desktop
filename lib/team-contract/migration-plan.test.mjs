import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { assessLegacyMigration } = await jiti.import("./migration-plan.ts");
const { projectLegacyTeamEvidence } = await jiti.import("./legacy-projection.ts");
const base = JSON.parse(await readFile(new URL("../../tests/fixtures/legacy-migration-v1.json", import.meta.url), "utf8"));
function fixture() {
  const copy = structuredClone(base);
  copy.projection = projectLegacyTeamEvidence(copy.metadata.evidence);
  return copy;
}
function assertBlocked(input, code) {
  const report = assessLegacyMigration(input);
  assert.equal(report.status, "blocked", code);
  assert.equal(report.baseline, null, "blocked report must not contain executable or partial baseline");
  assert.equal(report.importAuthorized, false);
  assert.equal(report.requiresUserConfirmation, true);
  assert.ok(report.blockers.some((issue) => issue.code === code), JSON.stringify(report.blockers));
  return report;
}

test("only verified clean source yields non-executing roster/task baseline for review", () => {
  const input = fixture();
  const before = structuredClone(input);
  const report = assessLegacyMigration(input);
  assert.deepEqual(input, before);
  assert.equal(report.status, "baseline-review-required");
  assert.equal(report.verification, "matching-declaration");
  assert.equal(report.importAuthorized, false);
  assert.equal(report.requiresUserConfirmation, true);
  assert.deepEqual(report.baseline, {
    workerIds: ["worker-a", "worker-b"],
    tasks: [
      { taskId: "task-a", origin: "plan", dependencyIds: [] },
      { taskId: "task-b", origin: "plan", dependencyIds: ["task-a"] },
      { taskId: "ticket-c", origin: "ticket", dependencyIds: [] },
    ],
  });
  assert.equal(report.executionHistory.status, "not-migratable");
  assert.ok(report.executionHistory.reasons.some((r) => r.code === "missing_authoritative_native_event_log"));
  assert.ok(report.executionHistory.reasons.some((r) => r.code === "missing_owned_execution_revision"));
  assert.doesNotMatch(JSON.stringify(report), /not included in report|p-alice|commandId|"events"|"approvedSnapshot"/);
});

test("report deterministic under roster, plan task and projection ordering", () => {
  const first = fixture();
  const second = fixture();
  second.metadata.evidence.team.members.reverse();
  second.metadata.evidence.plan.members.reverse();
  second.metadata.evidence.plan.tasks.reverse();
  second.projection = projectLegacyTeamEvidence(second.metadata.evidence);
  assert.equal(JSON.stringify(assessLegacyMigration(first)), JSON.stringify(assessLegacyMigration(second)));
});

test("missing/revoked verification, source generation or identity conflict fail closed", () => {
  for (const [mutate, code] of [
    [(x) => { x.verification = null; }, "offline_verification_required"],
    [(x) => { x.verification.source.manifestSha256 = "f".repeat(64); }, "offline_verification_required"],
    [(x) => { x.verification.sourceQuiescent = false; }, "offline_verification_required"],
    [(x) => { x.verification.noPendingDispatch = false; }, "offline_verification_required"],
    [(x) => { x.expectedSource.incarnationId = "different"; }, "source_identity_or_incarnation_mismatch"],
    [(x) => { x.projection.incarnationId = "different"; }, "source_identity_or_incarnation_mismatch"],
    [(x) => { x.metadata.source.planRevision = null; }, "source_revisions_unverified"],
    [(x) => { x.metadata.ticketList.generation = 2; }, "metadata_capture_identity_mismatch"],
    [(x) => { x.metadata.ticketList.deleted = true; }, "ticket_generation_unverified_or_deleted"],
    [(x) => { x.metadata.evidence.plan = null; }, "plan_metadata_incomplete"],
    [(x) => { x.projection.workers[0].workerId = "unrelated"; }, "projection_metadata_mismatch"],
    [(x) => { x.metadata.schemaVersion = 2; }, "unsupported_metadata_version"],
  ]) {
    const input = fixture(); mutate(input); assertBlocked(input, code);
  }
});

test("running/approved plans, legacy lifecycle/acceptance histories and incomplete inventories block", () => {
  for (const [mutate, code] of [
    [(x) => { x.metadata.evidence.plan.state = "running"; }, "plan_may_have_executed"],
    [(x) => { x.metadata.evidence.plan.approvedSnapshotPresent = true; }, "plan_may_have_executed"],
    [(x) => { x.metadata.evidence.plan.approvedSnapshot = {}; }, "plan_may_have_executed"],
    [(x) => { x.metadata.evidence.plan.parentPlanId = "prior-plan"; }, "plan_may_have_executed"],
    [(x) => { x.metadata.lifecycleRecordCount = 1; }, "legacy_lifecycle_history_present"],
    [(x) => { x.metadata.acceptanceRecordCount = 1; }, "legacy_acceptance_history_present"],
    [(x) => { x.metadata.acceptanceRecordCount = null; }, "history_inventory_unverified"],
    [(x) => { delete x.metadata.evidence.dispatch; }, "metadata_inventory_incomplete"],
    [(x) => { x.metadata.evidence.tickets[0].status = "ended"; }, "historical_or_unknown_ticket_state"],
  ]) {
    const input = fixture(); mutate(input); assertBlocked(input, code);
  }
});

test("even one assignment or prepared dispatch with unknown delivery prevents baseline", () => {
  for (const outcome of ["pending-send", "failed", "buffered"]) {
    const input = fixture();
    input.metadata.evidence.tickets[0].assignments.push({
      id: "a", assignee: "alice", status: "ended", createdAt: 1, updatedAt: 2,
    });
    input.metadata.evidence.dispatch.push({
      clientRequestId: "c", ticketId: "ticket-c", assignmentId: "a", toMember: "alice", outcome,
    });
    input.projection = projectLegacyTeamEvidence(input.metadata.evidence);
    const report = assertBlocked(input, "assignment_history_present");
    if (outcome !== "buffered") assert.ok(report.blockers.some((r) => r.code === "unsettled_delivery"));
    for (const code of ["missing_attempt_identity", "terminal_host_unproven", "independent_acceptance_unproven"]) {
      assert.ok(report.executionHistory.reasons.some((r) => r.code === code), code);
    }
  }
  const input = fixture();
  input.metadata.evidence.dispatch.push({ clientRequestId: "prep", ticketId: "ticket-c", assignmentId: "future", toMember: "alice", outcome: "prepared" });
  input.projection = projectLegacyTeamEvidence(input.metadata.evidence);
  assertBlocked(input, "legacy_dispatch_history_present");
});

test("activity and unknown legacy history do not become accepted work or proof of dormancy", () => {
  for (const state of ["idle", "working", "blocked"]) {
    const input = fixture(); input.projection.workers[0].activity = state;
    assertBlocked(input, "worker_quiescence_unproven");
  }
  const input = fixture();
  input.projection.workers[0].host = "unreachable";
  assertBlocked(input, "worker_quiescence_unproven");
  const native = fixture();
  native.projection.revision = 1;
  native.projection.workers = [{
    workerId: "worker-a", taskId: "task-a", assignmentId: "a", attemptId: "attempt",
    delivery: "sent", host: "exited", activity: "unknown", resultId: "r", acceptance: "accepted", reviewerId: "lead",
  }];
  const report = assertBlocked(native, "native_projection_not_legacy_source");
  assert.ok(report.blockers.some((r) => r.code === "unverified_acceptance_history"));
});

test("duplicate identity, dependency cycles and cross-source references cannot be silently merged", () => {
  for (const [mutate, code] of [
    [(x) => { x.metadata.evidence.team.members.push({ agentId: "worker-a", name: "other" }); }, "duplicate_roster_identity"],
    [(x) => { x.metadata.evidence.plan.members[0].id = "worker-b"; }, "duplicate_plan_member"],
    [(x) => { x.metadata.evidence.plan.members[1].id = "worker-a"; }, "cross_source_worker_identity_collision"],
    [(x) => { x.metadata.evidence.tickets[0].id = "task-a"; }, "duplicate_task_identity"],
    [(x) => { x.metadata.evidence.plan.tasks[1].dependencies = ["task-b"]; }, "dependency_cycle"],
    [(x) => { x.metadata.evidence.plan.tasks[0].dependencies = ["missing"]; }, "unresolved_dependency"],
    [(x) => { x.metadata.evidence.tickets[0].dependsOn = ["task-a"]; }, "cross_source_dependency"],
    [(x) => { x.metadata.evidence.plan.tasks[0].ownerId = "invalid"; }, "unresolved_plan_owner"],
  ]) {
    const input = fixture(); mutate(input); assertBlocked(input, code);
  }
});

test("malformed projection and corrupt metadata fail visibly without throwing or constructing a partial baseline", () => {
  const input = fixture();
  input.projection = { ...input.projection, workers: null };
  assertBlocked(input, "invalid_execution_projection");
  const corrupt = fixture();
  corrupt.metadata.evidence.tickets.push(null);
  assertBlocked(corrupt, "invalid_or_ambiguous_legacy_metadata");
});

test("malformed top-level and bounded metadata input fail without partial inventory", () => {
  assertBlocked(null, "invalid_migration_request");
  const input = fixture();
  input.metadata.evidence.tickets = Array.from({ length: 8193 }, (_, i) => ({ id: "ticket-" + i, assignments: [], dependsOn: [], status: "open" }));
  assertBlocked(input, "metadata_inventory_over_limit");
});

test("duplicate assignment IDs across legacy tickets cannot become native assignment identity", () => {
  const input = fixture();
  const assignment = { id: "duplicate", assignee: "alice", status: "ended", createdAt: 1, updatedAt: 2 };
  input.metadata.evidence.tickets[0].assignments = [assignment];
  input.metadata.evidence.tickets.push({ ...input.metadata.evidence.tickets[0], id: "ticket-other", assignments: [{ ...assignment }] });
  input.projection = projectLegacyTeamEvidence(input.metadata.evidence);
  assertBlocked(input, "duplicate_assignment_identity");
});
