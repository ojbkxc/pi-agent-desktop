import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { decodeScopedExecution, resolveEvidenceNavigation } = await jiti.import("./TeamExecutionEvidence.tsx");
const fixture = JSON.parse(await readFile(new URL("../../tests/fixtures/team-execution-v1.json", import.meta.url), "utf8"));

test("read-only evidence rejects mismatched team and incarnation, never synthesizes an empty successful snapshot", () => {
  assert.throws(() => decodeScopedExecution(fixture, "other", "inc-fixture"));
  assert.throws(() => decodeScopedExecution(fixture, "team-fixture", "new-incarnation"));
  assert.throws(() => decodeScopedExecution({ ...fixture, workers: "not a list" }, "team-fixture", "inc-fixture"));
  assert.deepEqual(decodeScopedExecution(fixture, "team-fixture", "inc-fixture"), fixture);
});

test("legacy unbound evidence and uncertain transport remain distinct from results and review", () => {
  const legacy = { ...fixture, incarnationId: null, revision: null, workers: [{
    ...fixture.workers[1], attemptId: null, host: "unknown", acceptance: "unknown",
  }] };
  const scoped = decodeScopedExecution(legacy, "team-fixture", "inc-new");
  assert.equal(scoped.incarnationId, null);
  assert.equal(scoped.workers[0].delivery, "uncertain");
  assert.equal(scoped.workers[0].resultId, null);
  assert.equal(scoped.workers[0].acceptance, "unknown");
  assert.throws(() => decodeScopedExecution({ ...legacy, workers: [{ ...legacy.workers[0], acceptance: "accepted" }] }, "team-fixture", "inc-new"));
});

test("workbench mounts evidence within the verified live/replay boundary and fences incarnation changes", async () => {
  const view = await readFile(new URL("./AgentTeamsView.tsx", import.meta.url), "utf8");
  assert.match(view, /<TeamExecutionEvidence[\s\S]*?key=\{\`execution:\$\{teamIdentity \?\? ""\}:\$\{canControlTeam\}\`\}[\s\S]*?enabled=\{canControlTeam\}/);
});


test("evidence links require current scoped and unique IDs, plus a matching task assignment", () => {
  const row = fixture.workers[0];
  const snapshot = {
    team: { id: "Team Fixture", incarnationId: "inc-fixture" },
    members: [{ id: row.workerId }],
    tickets: [{ id: row.taskId, assignments: [{ id: row.assignmentId, memberId: row.workerId }] }],
  };
  assert.deepEqual(resolveEvidenceNavigation(row, fixture, snapshot, true), { memberId: row.workerId, taskId: row.taskId });
  const none = { memberId: null, taskId: null };
  assert.deepEqual(resolveEvidenceNavigation(row, fixture, snapshot, false), none);
  assert.deepEqual(resolveEvidenceNavigation(row, { ...fixture, incarnationId: null }, snapshot, true), none);
  assert.deepEqual(resolveEvidenceNavigation(row, { ...fixture, incarnationId: "old" }, snapshot, true), none);
  assert.deepEqual(resolveEvidenceNavigation(row, fixture, { ...snapshot, members: [...snapshot.members, ...snapshot.members] }, true), none);
  assert.deepEqual(resolveEvidenceNavigation(row, fixture, { ...snapshot,
    tickets: [{ ...snapshot.tickets[0], assignments: [{ id: row.assignmentId, memberId: "other-worker" }] }],
  }, true), { memberId: row.workerId, taskId: null });
  assert.deepEqual(resolveEvidenceNavigation(row, fixture, { ...snapshot, tickets: [] }, true), { memberId: row.workerId, taskId: null });
  assert.deepEqual(resolveEvidenceNavigation(row, fixture, { ...snapshot, tickets: [...snapshot.tickets, ...snapshot.tickets] }, true), { memberId: row.workerId, taskId: null });
});
