import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { GET } = await jiti.import("./route.ts");
const { decodeTeamExecutionSnapshot } = await jiti.import("@/lib/team-contract/worker-projection.ts");

const request = (team = "alpha", headers = { host: "localhost" }) => GET(
  new Request(`http://localhost/api/teams/${encodeURIComponent(team)}/execution`, { headers }),
  { params: Promise.resolve({ team }) },
);
const config = {
  name: "Alpha", createdAt: 100, leadAgentId: "team-lead", leadSessionId: "lead-session",
  members: [
    { agentId: "lead-agent", name: "team-lead", joinedAt: 100, cwd: "/fake", subscriptions: [] },
    { agentId: "worker-a", name: "alice", joinedAt: 100, cwd: "/fake", subscriptions: [], prompt: "secret-fixture" },
  ],
};
const plan = {
  schemaVersion: 1, planId: "plan-1", sessionId: "lead-session", teamName: "Alpha",
  incarnationId: createHash("sha256").update(JSON.stringify([config.name, config.leadSessionId, config.createdAt])).digest("hex"),
  revision: 2, state: "running", workDir: "/fake", leaderRuntime: { providerId: "test", modelId: "test" },
  members: [{ id: "plan-a", name: "alice", agentType: "worker", prompt: "secret-fixture", runtime: { providerId: "test", modelId: "test" } }],
  tasks: [{ id: "task-1", subject: "secret-fixture", ownerId: "plan-a", dependencies: [] }], createdAt: 100, updatedAt: 102,
};
const ticket = {
  schemaVersion: 2, id: "ticket-1", teamName: "Alpha", subject: "secret-fixture", status: "ended",
  createdBy: "team-lead", createdAt: 100, updatedAt: 103, endedAt: 103,
  dependsOn: [], dependents: [], mandates: [], subscribers: [], thread: [],
  assignments: [{ id: "assignment-1", assignee: "alice", status: "ended", createdAt: 101, updatedAt: 103, result: "secret-fixture", outcome: "completed" }],
};
const dispatch = {
  records: [{ clientRequestId: "request-1", action: "assign", ticketId: "ticket-1", assignmentId: "assignment-1",
    toMember: "alice", replacedAssignmentId: "", note: "secret-fixture", expectedUpdatedAt: null, outcome: "woken" }],
};

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "team-execution-route-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, "alpha");
  const tickets = join(dir, "tickets");
  await mkdir(tickets, { recursive: true });
  const json = (path, value) => writeFile(path, JSON.stringify(value));
  await json(join(dir, "config.json"), config);
  await json(join(dir, "plan.json"), plan);
  await json(join(tickets, "ticket-1.json"), ticket);
  await json(join(tickets, "ticket-1.dispatch.json"), dispatch);
  await json(join(tickets, ".lifecycle.json"), { generation: 1, deleted: false });
  await writeFile(join(tickets, ".revision"), "1");
  // These are intentionally unreadable as JSON. Endpoint does not need them
  // and must not use any referenced user session or mailbox.
  await writeFile(join(dir, "lifecycle.json"), "{not-read");
  await writeFile(join(dir, "accepted.jsonl"), "secret-fixture");
  return { root, dir, tickets, json };
}

async function tree(path) {
  const entries = [];
  for (const name of (await readdir(path)).sort()) {
    const full = join(path, name);
    const stat = await lstat(full);
    entries.push([name, stat.mtimeMs, stat.size, stat.isDirectory() ? await tree(full) : await readFile(full, "utf8")]);
  }
  return entries;
}

test("GET maps exact dispatch evidence, redacts other metadata, and makes no writes", async (t) => {
  const { root } = await setup(t);
  const before = await tree(root);
  const response = await request("Alpha");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.text();
  assert.doesNotMatch(body, /secret-fixture|lead-session|\/fake|plan-a/);
  const snapshot = decodeTeamExecutionSnapshot(JSON.parse(body));
  assert.deepEqual(snapshot, {
    schemaVersion: 1, teamId: "alpha", incarnationId: plan.incarnationId, revision: null,
    workers: [{ workerId: "worker-a", taskId: "ticket-1", assignmentId: "assignment-1", attemptId: null,
      delivery: "sent", host: "unknown", activity: "unknown", resultId: null, acceptance: "unknown", reviewerId: null }],
  });
  assert.deepEqual(await tree(root), before, "GET must not make lockfiles, state, or rewrite any evidence");
});

test("unknown team, colliding alias and traversal do not read another team", async (t) => {
  const { root } = await setup(t);
  const before = await tree(root);
  for (const name of ["missing", "ALPHA", "../alpha", "alpha/../other", "."]) {
    assert.equal((await request(name)).status, 404, name);
  }
  assert.deepEqual(await tree(root), before);
});

test("403 source guard rejects untrusted Host and cross-site Origin", async (t) => {
  await setup(t);
  assert.equal((await request("alpha", { host: "evil.invalid" })).status, 403);
  assert.equal((await request("alpha", { host: "localhost", origin: "https://evil.invalid" })).status, 403);
});

test("malformed dispatch, recipient mismatch and unsupported ticket state fail closed", async (t) => {
  const { tickets, json } = await setup(t);
  const sidecar = join(tickets, "ticket-1.dispatch.json");
  for (const bad of [
    null,
    { records: [{ ...dispatch.records[0], toMember: "wrong" }] },
    { records: [{ ...dispatch.records[0], outcome: "unverified-custom" }] },
    { records: [{ ...dispatch.records[0], ticketId: "wrong" }] },
  ]) {
    await json(sidecar, bad);
    const response = await request();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "execution_snapshot_unavailable");
  }
  await json(sidecar, dispatch);
  await json(join(tickets, "ticket-1.json"), { ...ticket, teamName: "Other" });
  assert.equal((await request()).status, 503);
  await json(join(tickets, "ticket-1.json"), { ...ticket, assignments: [{ ...ticket.assignments[0], status: "invalid" }] });
  assert.equal((await request()).status, 503);
});

test("malformed plan or generation mismatch never becomes missing/empty success", async (t) => {
  const { dir, json } = await setup(t);
  await json(join(dir, "plan.json"), { ...plan, incarnationId: "different-incarnation" });
  assert.equal((await request()).status, 503);
  await writeFile(join(dir, "plan.json"), "not json");
  assert.equal((await request()).status, 503);
  await json(join(dir, "plan.json"), null);
  assert.equal((await request()).status, 503);
});

test("symlinked team/metadata and tombstoned ticket list cannot be projected", async (t) => {
  const { root, dir, tickets, json } = await setup(t);
  if (process.platform !== "win32") {
    await symlink(dir, join(root, "other"), "dir");
    assert.equal((await request("other")).status, 503);
    await rm(join(tickets, "ticket-1.dispatch.json"));
    await symlink(join(dir, "accepted.jsonl"), join(tickets, "ticket-1.dispatch.json"));
    assert.equal((await request()).status, 503);
    await rm(join(tickets, "ticket-1.dispatch.json"));
  }
  await json(join(tickets, ".lifecycle.json"), { generation: 2, deleted: true });
  assert.equal((await request()).status, 503);
});

test("missing optional plan, tickets and dispatch remain explicitly unknown", async (t) => {
  const { dir, tickets } = await setup(t);
  await rm(join(dir, "plan.json"));
  await rm(join(tickets, "ticket-1.dispatch.json"));
  const first = await request();
  assert.equal(first.status, 200);
  const snapshot = await first.json();
  assert.equal(snapshot.incarnationId, null);
  assert.equal(snapshot.workers[0].delivery, "unknown");
  await rm(tickets, { recursive: true });
  const second = await request();
  assert.equal(second.status, 200);
  const empty = await second.json();
  assert.equal(empty.workers[0].assignmentId, null);
  assert.equal(empty.workers[0].delivery, "unknown");
});
