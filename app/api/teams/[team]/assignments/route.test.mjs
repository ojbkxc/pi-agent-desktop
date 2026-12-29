import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: {"@": process.cwd()}, interopDefault: true });
const { POST } = await jiti.import("./route.ts");

test("POST assignments: wrong-recipient bus receipt remains uncertain across same-ID retries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-assignment-route-"));
  const team = "test-team";
  const dir = join(root, team);
  const original = process.env.PI_TEAM_DIR;
  const previousBuses = globalThis.__piTeamBuses;
  t.after(async () => {
    if (original === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = original;
    if (previousBuses === undefined) delete globalThis.__piTeamBuses;
    else globalThis.__piTeamBuses = previousBuses;
    await rm(root, { recursive: true, force: true });
  });
  process.env.PI_TEAM_DIR = root;
  let deliveries = 0;
  globalThis.__piTeamBuses = new Map([[team, { send: async () => {
    deliveries++;
    return { to: "other", messageId: "m", outcome: "injected" };
  } }]]);
  await mkdir(join(dir, "tickets"), { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({ name: team, leadSessionId:"test-lead", createdAt:1, members: [
    {name: "alice", agentId: "a", cwd: "", joinedAt: 1},
  ] }));
  await writeFile(join(dir, "tickets", "t.json"), JSON.stringify({
    schemaVersion: 2, id: "t", teamName: team, subject: "test", status: "open", createdAt: 1, updatedAt: 1,
    createdBy: "lead", assignments: [], mandates: [], subscribers: [], thread: [], dependsOn: [], dependents: [],
  }));
  for (let i=0;i<2;i++) {
    const res = await POST(new Request("http://localhost/api/teams/test-team/assignments", {
      method: "POST", headers: {host: "localhost", "content-type":"application/json"},
      body: JSON.stringify({ticketId:"t", clientRequestId:"r", toMember:"alice"}),
    }), { params: Promise.resolve({ team }) });
    const payload = await res.json();
    assert.equal(res.status, 409, JSON.stringify(payload));
    assert.match(payload.error, /结果未知/);
  }
  assert.equal(deliveries, 1);
  assert.equal(JSON.parse(await readFile(join(dir, "tickets", "t.dispatch.json"), "utf8")).records[0].outcome, "pending-send");
});
