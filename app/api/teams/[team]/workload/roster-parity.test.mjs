import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * `/api/teams/[team]/workload` 的 `rosterWorkers` 必须与 `globalWorkers` 同源
 * （团队计数审计 P2-5）。
 *
 * 现象：同一个面板上「本队 4/16、全局 12/64」，而本队 plan 独有的成员在两处一隐一现——
 * 因为 `rosterWorkers` 只数 `config.members`，`globalWorkers` 数的是 `config ∪ plan`。
 * 操作者据此判断「还能再派几个」，判断依据却是错的。
 *
 * 口径：两边都在 `config ∪ plan` 里数、都排 lead（plan 侧的「未派发不计」由
 * `readPlanRosterMembers` 负责）。
 */
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET } = await jiti.import("./route.ts");

const root = mkdtempSync(join(tmpdir(), "pi-workload-roster-"));
process.env.PI_TEAM_DIR = root;
after(() => {
  delete process.env.PI_TEAM_DIR;
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function seedTeam(dirName) {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    name: "demo",
    leadSessionId: "lead-session",
    members: [
      { name: "team-lead", sessionId: "lead-session" },
      { name: "alice", agentId: "a1" },
      { name: "bob", agentId: "b1" },
    ],
  }), "utf8");
  // plan 独有成员（launch 派发出来的）：只在 plan 里。
  writeFileSync(join(dir, "plan.json"), JSON.stringify({
    planId: "p1",
    revision: 1,
    state: "running",
    members: [{ id: "c1", name: "carol" }, { id: "a1", name: "alice" }],
  }), "utf8");
  return dir;
}

test("rosterWorkers counts config ∪ plan (lead excluded), matching the global number's source", async () => {
  seedTeam("demo");
  const response = await GET(
    new Request("http://localhost/api/teams/demo/workload", { headers: { Host: "localhost" } }),
    { params: Promise.resolve({ team: "demo" }) },
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  // config: alice, bob（lead 排除）；plan 独有: carol。合计 3。
  assert.equal(body.quota.rosterWorkers, 3, "plan-only members must be visible in the team's own count");
  assert.equal(body.quota.globalWorkers, 3, "…and the global count sees the same roster");
});

test("a draft plan contributes nobody (not dispatched yet)", async () => {
  const dir = seedTeam("draft-team");
  writeFileSync(join(dir, "plan.json"), JSON.stringify({
    planId: "p2", revision: 1, state: "draft", members: [{ id: "z1", name: "zoe" }],
  }), "utf8");
  const response = await GET(
    new Request("http://localhost/api/teams/draft-team/workload", { headers: { Host: "localhost" } }),
    { params: Promise.resolve({ team: "draft-team" }) },
  );
  const body = await response.json();
  assert.equal(body.quota.rosterWorkers, 2, "alice + bob only; the draft plan's zoe does not occupy quota");
});

test("an incomplete ticket snapshot never advertises idle capacity; a repaired snapshot is usable", async () => {
  const team = "workload-evidence";
  const dir = seedTeam(team);
  const tickets = join(dir, "tickets");
  const get = () => GET(new Request("http://localhost/"), { params: Promise.resolve({ team }) });
  const checkBlocked = async () => {
    const response = await get();
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const body = await response.json();
    assert.equal(body.code, "workload_snapshot_unavailable");
    assert.equal(body.members, undefined);
    assert.equal(body.suggestions, undefined);
  };
  // ENOTDIR is not evidence of zero tickets.
  writeFileSync(tickets, "invalid directory");
  await checkBlocked();
  rmSync(tickets);
  mkdirSync(tickets);
  const open = { teamName: "demo", id: "backlog", status: "open", assignments: [] };
  writeFileSync(join(tickets, "backlog.json"), JSON.stringify(open));
  const path = join(tickets, "busy.json");
  const assignment = { id: "a1", assignee: "alice", status: "running", updatedAt: 1 };
  const busy = { ...open, id: "busy", assignments: [assignment] };
  for (const invalid of [
    "{",
    JSON.stringify({ ...busy, id: "backlog" }),
    JSON.stringify({ ...busy, teamName: "other" }),
    JSON.stringify({ ...busy, status: "unknown" }),
    JSON.stringify({ ...busy, assignments: undefined }),
    JSON.stringify({ ...busy, assignments: [null] }),
    JSON.stringify({ ...busy, assignments: [{ ...assignment, status: "future" }] }),
    JSON.stringify({ ...busy, assignments: [assignment, assignment] }),
  ]) {
    writeFileSync(path, invalid);
    await checkBlocked();
  }
  writeFileSync(path, JSON.stringify(busy));
  writeFileSync(join(tickets, ".lifecycle.json"), JSON.stringify({ generation: 1, deleted: true }));
  await checkBlocked();
  writeFileSync(join(tickets, ".lifecycle.json"), "{");
  await checkBlocked();
  writeFileSync(join(tickets, ".lifecycle.json"), JSON.stringify({ generation: 1, deleted: false }));
  writeFileSync(join(tickets, "busy.dispatch.json"), "{"); // dispatch receipts are not assignment evidence
  const response = await get();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.members.find((m) => m.name === "alice").state, "running");
  assert.equal(body.suggestions.find((s) => s.kind === "assign").toMember, "bob");
});

test("unknown global roster withdraws workload recommendations until repaired", async () => {
  const dir = seedTeam("roster-evidence");
  const plan = join(dir, "plan.json");
  const get = () => GET(new Request("http://localhost/"), { params: Promise.resolve({ team: "roster-evidence" }) });
  writeFileSync(plan, "{invalid");
  const blocked = await get();
  assert.equal(blocked.status, 503);
  assert.equal((await blocked.json()).code, "workload_snapshot_unavailable");
  rmSync(plan);
  assert.equal((await get()).status, 200);
});

test("real workload route keeps missing/open runtime prerequisites out of staffing recommendations",async()=>{
  const team="dependency-evidence",dir=seedTeam(team),tickets=join(dir,"tickets");
  mkdirSync(tickets);
  const get=()=>GET(new Request("http://localhost/api/teams/"+team+"/workload"),{params:Promise.resolve({team})});
  const put=(id,status,dependsOn=[],assignments=[])=>writeFileSync(join(tickets,id+".json"),JSON.stringify({id,teamName:"demo",subject:id,status,dependsOn,assignments}));
  put("first-blocked","open",["ghost"]);
  put("active-pre","open",[],[{id:"busy",assignee:"alice",status:"running",updatedAt:1}]);
  put("blocked-pending","open",["active-pre"],[{id:"pending",assignee:"alice",status:"pending",updatedAt:1}]);
  put("ready","open",["closed"]);
  put("closed","ended");
  const before=await get();
  assert.equal(before.status,200);
  const body=await before.json();
  assert.deepEqual(body.suggestions.map(s=>[s.kind,s.ticketId,s.toMember]),[["assign","ready","bob"]]);
  assert.deepEqual(new Map(body.dependencyBlocks.map(b=>[b.ticketId,b.dependencies])),new Map([
    ["first-blocked",[{dependencyId:"ghost",state:"missing"}]],
    ["blocked-pending",[{dependencyId:"active-pre",state:"open"}]],
  ]));
  put("first-blocked","open",null);
  const corrupt=await get();
  assert.equal(corrupt.status,503);
  assert.equal((await corrupt.json()).suggestions,undefined);
  put("first-blocked","open",["ghost"]);
  put("ghost","ended");
  const repaired=await (await get()).json();
  assert.ok(!repaired.dependencyBlocks.some(b=>b.ticketId==="first-blocked"));
});

test("real workload route keeps historical running custody out of idle suggestions",async()=>{
  const team="historical-running-evidence",dir=seedTeam(team),tickets=join(dir,"tickets");
  mkdirSync(tickets);
  const get=()=>GET(new Request("http://localhost/api/teams/"+team+"/workload"),{params:Promise.resolve({team})});
  const old={id:"legacy",teamName:"demo",subject:"legacy",status:"ended",assignments:[{id:"run",assignee:"alice",status:"running",updatedAt:1}]};
  const put=(row)=>writeFileSync(join(tickets,row.id+".json"),JSON.stringify(row));
  put(old);put({id:"new",teamName:"demo",subject:"new",status:"open",assignments:[]});
  const response=await get();assert.equal(response.status,200);
  const body=await response.json();
  assert.deepEqual(body.members.find(m=>m.name==="alice"),{name:"alice",state:"running",runningCount:1,pendingCount:0});
  assert.deepEqual(body.suggestions.map(s=>[s.kind,s.ticketId,s.toMember]),[["assign","new","bob"]]);
  put({...old,assignments:[{...old.assignments[0],status:"ended",outcome:"cancelled"}]});
  const settled=await (await get()).json();
  assert.deepEqual(settled.members.find(m=>m.name==="alice"),{name:"alice",state:"idle",runningCount:0,pendingCount:0});
  assert.deepEqual(settled.suggestions.map(s=>[s.kind,s.ticketId,s.toMember]),[["assign","new","alice"]]);
});
