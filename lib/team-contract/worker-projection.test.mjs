import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { decodeTeamExecutionSnapshot, TeamExecutionContractError } = await jiti.import("./worker-projection.ts");
const { projectLegacyTeamEvidence } = await jiti.import("./legacy-projection.ts");
const fixture = JSON.parse(await readFile(new URL("../../tests/fixtures/team-execution-v1.json", import.meta.url), "utf8"));

test("v1 fixture decodes without deriving acceptance or settlement from another axis", () => {
  const snapshot = decodeTeamExecutionSnapshot(fixture);
  assert.deepEqual(snapshot, fixture);
  assert.equal(snapshot.workers[0].acceptance, "unknown", "idle worker has not been accepted");
  assert.equal(snapshot.workers[1].host, "unreachable", "lost contact is not exit");
  assert.equal(snapshot.workers[2].acceptance, "pending", "exit cannot accept reported result");
  assert.equal(snapshot.workers[3].host, "alive", "accepted result does not prove process exit");
});

test("version, invalid enum, duplicate and unproven independent decisions fail closed", () => {
  for (const mutate of [
    (s) => { s.schemaVersion = 2; },
    (s) => { s.revision = -1; },
    (s) => { s.revision = Number.MAX_SAFE_INTEGER + 1; },
    (s) => { s.incarnationId = null; },
    (s) => { s.workers[0].host = "stopped"; },
    (s) => { s.workers.push({ ...s.workers[0], workerId: "different" }); },
    (s) => { s.workers[0].attemptId = null; },
    (s) => { s.workers[0].acceptance = "accepted"; },
    (s) => { s.workers[3].reviewerId = s.workers[3].workerId; },
    (s) => { delete s.workers[3].reviewerId; },
    (s) => { s.workers[2].resultId = null; },
    (s) => { s.workers[0].assignmentId = null; },
    (s) => { s.unexpected = true; },
  ]) {
    const snapshot = structuredClone(fixture);
    mutate(snapshot);
    assert.throws(() => decodeTeamExecutionSnapshot(snapshot), TeamExecutionContractError);
  }
});

const baseLegacy = () => ({
  teamId: "legacy-team",
  team: {
    leadAgentId: "lead",
    members: [
      { agentId: "lead", name: "team-lead" },
      { agentId: "worker-a", name: "alice" },
    ],
  },
  plan: { incarnationId: "legacy-inc", revision: 42, members: [{ id: "plan-a", name: "alice" }, { id: "plan-b", name: "bob" }] },
  tickets: [{ id: "ticket", assignments: [{ id: "a-1", assignee: "alice", status: "ended" }] }],
  lifecycle: { alice: { name: "alice", status: "parked", generation: 5 } },
  accepted: [{ member: "alice", sessionId: "old-session", summary: "approved", verified: true, verdict: "pass" }],
  dispatch: [{ clientRequestId: "request", ticketId: "ticket", assignmentId: "a-1", toMember: "alice", outcome: "woken" }],
});

test("legacy adapter uses canonical roster and exact dispatch receipt; old acceptance is not independent result proof", () => {
  const input = baseLegacy();
  const before = structuredClone(input);
  const out = projectLegacyTeamEvidence(input);
  assert.deepEqual(input, before, "pure read-only adapter");
  assert.equal(out.revision, null, "legacy plan revision must not authorize owned execution commands");
  assert.equal(out.incarnationId, "legacy-inc");
  assert.deepEqual(out.workers, [
    { workerId: "worker-a", taskId: "ticket", assignmentId: "a-1", attemptId: null, delivery: "sent", host: "unknown", activity: "unknown", resultId: null, acceptance: "unknown", reviewerId: null },
    { workerId: "plan-b", taskId: null, assignmentId: null, attemptId: null, delivery: "unknown", host: "unknown", activity: "unknown", resultId: null, acceptance: "unknown", reviewerId: null },
  ]);
});

test("ambiguous transport results never become successful/failed execution or safe retry state", () => {
  for (const [value, expected] of [["prepared", "pending"], ["pending-send", "uncertain"], ["failed", "uncertain"], ["buffered", "sent"], ["new-status", "unknown"]]) {
    const input = baseLegacy();
    input.dispatch[0].outcome = value;
    const [row] = projectLegacyTeamEvidence(input).workers;
    assert.equal(row.delivery, expected);
    assert.equal(row.host, "unknown");
    assert.equal(row.acceptance, "unknown");
  }
  const input = baseLegacy();
  input.dispatch.push({ ...input.dispatch[0], clientRequestId: "second", outcome: "failed" });
  assert.equal(projectLegacyTeamEvidence(input).workers[0].delivery, "unknown", "no attempt identity proves which command is current");
  input.dispatch = [];
  assert.equal(projectLegacyTeamEvidence(input).workers[0].delivery, "unknown");
});

test("orphan assignment, cross-member receipt and duplicate roster are visible errors, not empty success", () => {
  for (const mutate of [
    (s) => { s.tickets[0].assignments[0].assignee = "missing"; },
    (s) => { s.dispatch[0].toMember = "bob"; },
    (s) => { s.dispatch[0].assignmentId = "missing"; },
    (s) => { s.team.members.push({ agentId: "worker-b", name: "alice" }); },
    (s) => { s.dispatch.push({ ...s.dispatch[0] }); },
  ]) {
    const input = baseLegacy();
    mutate(input);
    assert.throws(() => projectLegacyTeamEvidence(input), TeamExecutionContractError);
  }
});

test("prepared-only intent is not a fabricated assignment or attempt", () => {
  const input = baseLegacy();
  input.tickets = [];
  input.dispatch[0].outcome = "prepared";
  const rows = projectLegacyTeamEvidence(input).workers;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.taskId === null && row.assignmentId === null && row.attemptId === null && row.delivery === "unknown"));
});
