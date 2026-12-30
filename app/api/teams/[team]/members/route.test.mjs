import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const route = await jiti.import("./route.ts");
const { sanitizeTeamName, readTeamWorkbench } = await jiti.import("@/lib/agent-teams-swimlane-store.ts");

// ── fixture ────────────────────────────────────────────────────────────────────

const BASE_CONFIG = {
  name: "demo",
  description: "示例团队",
  createdAt: 1,
  leadAgentId: "team-lead",
  leadSessionId: "lead-session",
  // 顶层无关字段必须原样保留
  schemaVersion: 1,
  extra: { keep: true },
  members: [
    { agentId: "m-impl", name: "impl", joinedAt: 1, cwd: "D:/proj", model: "old-model", providerId: "old-provider", note: "keep-me" },
    { agentId: "m-qa", name: "qa", joinedAt: 1, cwd: "D:/proj" },
    { agentId: "m-idle", name: "idle", joinedAt: 1, cwd: "D:/proj" },
  ],
};

const BASE_LIFECYCLE = {
  version: 1,
  members: {
    impl: { name: "impl", status: "running", sessionId: "s-impl", updatedAt: 1 },
    qa: { name: "qa", status: "parked", sessionId: "s-qa", updatedAt: 1 },
    // idle 成员没有任何会话条目
  },
};

/** 建一个临时团队目录并切到它；返回 { dir, configPath }。调用方负责 after 清理。 */
async function setup(t, { config = BASE_CONFIG, lifecycle = BASE_LIFECYCLE, plan = null } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-teams-members-"));
  const previousDir = process.env.PI_TEAM_DIR;
  const previousSessions = globalThis.__piSessions;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previousDir === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previousDir;
    if (previousSessions === undefined) delete globalThis.__piSessions;
    else globalThis.__piSessions = previousSessions;
    await rm(root, { recursive: true, force: true });
  });

  const dir = join(root, sanitizeTeamName("demo"));
  await mkdir(join(dir, "inboxes"), { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  if (lifecycle) await writeFile(join(dir, "lifecycle.json"), JSON.stringify(lifecycle));
  if (plan) await writeFile(join(dir, "plan.json"), JSON.stringify(plan));
  return { dir, configPath: join(dir, "config.json") };
}

function patch(body, team = "demo") {
  return route.PATCH(
    new Request(`http://localhost/api/teams/${team}/members`, {
      method: "PATCH",
      headers: { "content-type": "application/json", Host: "localhost" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ team }) },
  );
}

/** 装一个假会话注册表：列出哪些 sessionId 存活、send 行为。返回发送记录。 */
function fakeRegistry(sessions) {
  const sent = [];
  const map = new Map();
  for (const [id, spec] of Object.entries(sessions)) {
    map.set(id, {
      isAlive: () => spec.alive !== false,
      send: async (command) => {
        if (spec.throw) throw new Error(spec.throw);
        sent.push({ sessionId: id, command });
        return { ok: true };
      },
    });
  }
  globalThis.__piSessions = map;
  return sent;
}

const readConfig = async (path) => JSON.parse(await readFile(path, "utf8"));
const memberOf = (config, id) => config.members.find((member) => member.agentId === id);

// ── tests ──────────────────────────────────────────────────────────────────────

test("单个改且会话存活：投递 set_model、标记 applied、写盘并保留其余字段", async (t) => {
  const { configPath } = await setup(t);
  const sent = fakeRegistry({ "s-impl": {} });

  const res = await patch({ memberId: "m-impl", provider: "ty", modelId: "claude-opus-4-1" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.results.length, 1);
  assert.deepEqual(
    { memberId: body.results[0].memberId, name: body.results[0].name, status: body.results[0].status },
    { memberId: "m-impl", name: "impl", status: "applied" },
  );
  assert.deepEqual(body.summary, { applied: 1, saved: 0, failed: 0 });

  assert.deepEqual(sent, [{ sessionId: "s-impl", command: { type: "set_model", provider: "ty", modelId: "claude-opus-4-1" } }]);

  const config = await readConfig(configPath);
  const impl = memberOf(config, "m-impl");
  assert.equal(impl.model, "claude-opus-4-1");
  assert.equal(impl.providerId, "ty");
  assert.equal(impl.note, "keep-me", "成员其余字段保留");
  assert.equal(config.schemaVersion, 1, "顶层无关字段保留");
  assert.deepEqual(config.extra, { keep: true });
  assert.equal(memberOf(config, "m-qa").model, undefined, "未涉及的成员不变");
});

test("批量：存活→applied、parked→saved（不发命令）、不存在→failed", async (t) => {
  const { configPath } = await setup(t);
  const sent = fakeRegistry({ "s-impl": {}, "s-qa": {} }); // s-qa 即使“存活”，parked 也不该被发命令

  const res = await patch({ memberIds: ["m-impl", "m-qa", "ghost"], provider: "ty", modelId: "m2" });
  assert.equal(res.status, 200);
  const body = await res.json();
  const byId = Object.fromEntries(body.results.map((result) => [result.memberId, result]));
  assert.equal(byId["m-impl"].status, "applied");
  assert.equal(byId["m-qa"].status, "saved");
  assert.equal(byId["ghost"].status, "failed");
  assert.match(byId["ghost"].reason, /成员不存在/);
  assert.deepEqual(body.summary, { applied: 1, saved: 1, failed: 1 });

  assert.deepEqual(sent.map((item) => item.sessionId), ["s-impl"], "parked 成员绝不发命令");
  const config = await readConfig(configPath);
  assert.equal(memberOf(config, "m-qa").model, "m2", "parked 成员仍写盘，待复活");
  assert.equal(memberOf(config, "m-idle").model, undefined, "未请求的成员不变");
});

test("会话已死 / 未派发：只写盘，如实标成 saved（不谎报已生效）", async (t) => {
  const { configPath } = await setup(t);
  const sent = fakeRegistry({ "s-impl": { alive: false } });

  const res = await patch({ memberIds: ["m-impl", "m-idle"], provider: "ty", modelId: "m3" });
  const body = await res.json();
  assert.deepEqual(body.results.map((result) => result.status), ["saved", "saved"]);
  assert.deepEqual(sent, [], "没有存活会话就不发命令");
  const config = await readConfig(configPath);
  assert.equal(memberOf(config, "m-impl").model, "m3");
  assert.equal(memberOf(config, "m-idle").model, "m3", "无 sessionId 的成员也写盘");
});

test("模型不存在：透传 rpc 错误、标 failed、且不写盘", async (t) => {
  const { configPath } = await setup(t);
  fakeRegistry({ "s-impl": { throw: "Model not found: ty/nope" } });

  const res = await patch({ memberId: "m-impl", provider: "ty", modelId: "nope" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.results[0].status, "failed");
  assert.equal(body.results[0].reason, "Model not found: ty/nope", "错误原样透传");
  assert.equal(body.summary.failed, 1);

  const config = await readConfig(configPath);
  assert.equal(memberOf(config, "m-impl").model, "old-model", "失败不写盘，保持与运行态一致");
});

test("团队不存在 → 404，且不动任何文件", async (t) => {
  await setup(t);
  const res = await patch({ memberId: "m-impl", provider: "ty", modelId: "m4" }, "ghost-team");
  assert.equal(res.status, 404);
  assert.match((await res.json()).error, /团队不存在/);
});

test("请求体非法 → 400（缺 memberId、缺 provider/modelId、空数组）", async (t) => {
  await setup(t);
  assert.equal((await patch({ provider: "ty", modelId: "m" })).status, 400);
  assert.equal((await patch({ memberId: "m-impl", modelId: "m" })).status, 400);
  assert.equal((await patch({ memberIds: [], provider: "ty", modelId: "m" })).status, 400);
  assert.equal((await patch({ memberIds: [1, 2], provider: "ty", modelId: "m" })).status, 400);

  const bad = route.PATCH(
    new Request("http://localhost/api/teams/demo/members", { method: "PATCH", headers: { "content-type": "application/json", Host: "localhost" }, body: "not json" }),
    { params: Promise.resolve({ team: "demo" }) },
  );
  assert.equal((await bad).status, 400);
});

test("重复 memberId 去重，同一会话只投递一次", async (t) => {
  const { configPath } = await setup(t);
  const sent = fakeRegistry({ "s-impl": {} });

  const res = await patch({ memberIds: ["m-impl", "m-impl"], provider: "ty", modelId: "m5" });
  const body = await res.json();
  assert.equal(body.results.length, 1, "去重后只处理一次");
  assert.deepEqual(sent.map((item) => item.sessionId), ["s-impl"]);
  assert.equal(memberOf(await readConfig(configPath), "m-impl").model, "m5");
});

// ── 名册口径统一：plan 独有成员（#19 B）────────────────────────────────────────

const PLAN_ONLY = {
  createdAt: 111,
  members: [{ id: "p-carol", name: "carol", agentType: "general-purpose", runtime: { modelId: "plan-old" } }],
  tasks: [],
};
const LIFECYCLE_WITH_CAROL = {
  version: 1,
  members: {
    impl: { name: "impl", status: "running", sessionId: "s-impl", updatedAt: 1 },
    qa: { name: "qa", status: "parked", sessionId: "s-qa", updatedAt: 1 },
    carol: { name: "carol", status: "running", sessionId: "s-carol", updatedAt: 1 },
  },
};

test("plan 独有成员：追加 config 名册、投影能读到新模型、幂等", async (t) => {
  const { configPath } = await setup(t, { plan: PLAN_ONLY });
  fakeRegistry({}); // 无存活会话 → saved

  const res = await patch({ memberId: "p-carol", provider: "ty", modelId: "claude-opus-4-1" });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.results[0].status, "saved");
  assert.equal(body.results[0].name, "carol");

  const config = await readConfig(configPath);
  const carol = memberOf(config, "p-carol");
  assert.ok(carol, "plan 独有成员被追加进 config 名册");
  assert.equal(carol.name, "carol");
  assert.equal(carol.model, "claude-opus-4-1");
  assert.equal(carol.providerId, "ty");
  assert.equal(carol.sessionId, undefined, "刻意不写 sessionId（避免遮蔽 lifecycle 里后续换新的会话）");
  assert.equal(carol.agentType, "general-purpose", "带上 plan 的 agentType，角色不退化成通用 member");
  assert.equal(memberOf(config, "m-impl").note, "keep-me", "原有成员不受影响");

  // 投影能读到新模型 —— 即「改完确实在界面上可见」，不制造 H3 式假象
  const snapshot = await readTeamWorkbench("demo");
  const carolView = snapshot.members.find((member) => member.name === "carol");
  assert.ok(carolView, "投影名册出现 carol");
  assert.equal(carolView.model, "claude-opus-4-1", "config.member.model 优先于 plan.runtime.modelId");
  assert.equal(carolView.role, "general-purpose", "角色保持 plan 口径");

  // 幂等：改第二次不再追加，只更新
  await patch({ memberId: "p-carol", provider: "ty", modelId: "m2" });
  const again = await readConfig(configPath);
  assert.equal(again.members.filter((member) => member.agentId === "p-carol").length, 1, "不重复追加");
  assert.equal(memberOf(again, "p-carol").model, "m2");
});

test("plan 独有成员但会话存活：投递 set_model、标 applied", async (t) => {
  const { configPath } = await setup(t, { plan: PLAN_ONLY, lifecycle: LIFECYCLE_WITH_CAROL });
  const sent = fakeRegistry({ "s-carol": {} });

  const res = await patch({ memberId: "p-carol", provider: "ty", modelId: "m-applied" });
  const body = await res.json();
  assert.equal(body.results[0].status, "applied");
  assert.deepEqual(sent, [{ sessionId: "s-carol", command: { type: "set_model", provider: "ty", modelId: "m-applied" } }]);
  assert.equal(memberOf(await readConfig(configPath), "p-carol").model, "m-applied");
});

test("plan 独有成员投递失败：failed 且不追加名册", async (t) => {
  const { configPath } = await setup(t, { plan: PLAN_ONLY, lifecycle: LIFECYCLE_WITH_CAROL });
  fakeRegistry({ "s-carol": { throw: "Model not found: ty/nope" } });

  const res = await patch({ memberId: "p-carol", provider: "ty", modelId: "nope" });
  const body = await res.json();
  assert.equal(body.results[0].status, "failed");
  assert.equal(body.results[0].reason, "Model not found: ty/nope");
  assert.equal(memberOf(await readConfig(configPath), "p-carol"), undefined, "失败不落名册");
});

test("POST refuses to spawn when another team's capacity evidence is unreadable", async (t) => {
  const { configPath } = await setup(t);
  const before = await readFile(configPath, "utf8");
  const broken = join(process.env.PI_TEAM_DIR, "broken");
  await mkdir(broken);
  await writeFile(join(broken, "config.json"), "{broken");
  const response = await route.POST(new Request("http://localhost/api/teams/demo/members", {
    method: "POST", headers: { "content-type": "application/json", Host: "localhost" },
    body: JSON.stringify({ action: "add", members: [{ name: "new-worker" }] }),
  }), { params: Promise.resolve({ team: "demo" }) });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.code, "roster_snapshot_unavailable");
  assert.deepEqual(body.results, []);
  assert.equal(await readFile(configPath, "utf8"), before);
});

test("scoped PATCH malformed identity rejected 400, stale team scope 409 without model send", async (t) => {
  const { configPath } = await setup(t);
  const sent = fakeRegistry({ "s-impl": {} });
  const update = { memberId: "m-impl", provider: "p", modelId: "m" };
  assert.equal((await patch({ ...update, identity: null })).status, 400);
  const response = await patch({ ...update, identity: { incarnationId: "demo", leadSessionId: "lead-session" } });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, "team_scope_conflict");
  assert.equal(body.results[0].status, "failed");
  assert.equal(body.summary.uncertain, 0);
  assert.deepEqual(sent, []);
  assert.equal(memberOf(await readConfig(configPath), "m-impl").model, "old-model");
});

test("scoped PATCH live send races same-name rebuild: 409 uncertain and replacement untouched", async (t) => {
  const { createHash } = await import("node:crypto");
  const config = structuredClone(BASE_CONFIG);
  const identity = {
    incarnationId: createHash("sha256").update(JSON.stringify([config.name, config.leadSessionId, config.createdAt])).digest("hex"),
    leadSessionId: config.leadSessionId,
  };
  const plan = { planId: "old-plan", incarnationId: identity.incarnationId, sessionId: identity.leadSessionId, state: "draft", createdAt: 1, members: [] };
  const { configPath } = await setup(t, { config, plan });
  const replacement = { ...config, createdAt: 2 };
  globalThis.__piSessions = new Map([["s-impl", {
    isAlive: () => true,
    send: async () => { await writeFile(configPath, JSON.stringify(replacement)); },
  }]]);
  const response = await patch({ memberId: "m-impl", provider: "p", modelId: "new", identity });
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.results[0].status, "uncertain");
  assert.equal(body.summary.uncertain, 1);
  assert.deepEqual(await readConfig(configPath), replacement);
});

test("scoped ADD rejects wrong identity before quota, staging or spawn", async t=>{
  const {configPath}=await setup(t);
  const before=await readFile(configPath,"utf8");
  const post=identity=>route.POST(new Request("http://localhost/api/teams/demo/members", {
    method:"POST", headers:{"content-type":"application/json",Host:"localhost"},
    body:JSON.stringify({action:"add",identity,members:[{name:"new-worker"}]})
  }),{params:Promise.resolve({team:"demo"})});
  assert.equal((await post(null)).status,400);
  const result=await post({incarnationId:"stale",leadSessionId:"lead-session"});
  assert.equal(result.status,409);
  const body=await result.json();assert.equal(body.code,"team_scope_changed");assert.deepEqual(body.results,[]);
  assert.deepEqual(body.identity,{incarnationId:"stale",leadSessionId:"lead-session"});
  assert.equal(await readFile(configPath,"utf8"),before);
});

test("scoped ADD uses actual config fingerprint, then respects unavailable quota evidence", async t=>{
  const {createHash}=await import("node:crypto");
  const config=structuredClone(BASE_CONFIG);
  const identity={incarnationId:createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex"),leadSessionId:config.leadSessionId};
  const plan={planId:"p1",incarnationId:identity.incarnationId,sessionId:identity.leadSessionId,createdAt:1,revision:1,state:"running",members:[],tasks:[]};
  const {configPath}=await setup(t,{config,plan});
  const before=await readFile(configPath,"utf8");
  const broken=join(process.env.PI_TEAM_DIR,"broken");await mkdir(broken);await writeFile(join(broken,"config.json"),"{broken");
  const result=await route.POST(new Request("http://localhost/api/teams/demo/members",{
    method:"POST",headers:{"content-type":"application/json",Host:"localhost"},
    body:JSON.stringify({action:"add",identity,members:[{name:"new-worker"}]})
  }),{params:Promise.resolve({team:"demo"})});
  assert.equal(result.status,503);
  assert.equal((await result.json()).code,"roster_snapshot_unavailable");
  assert.equal(await readFile(configPath,"utf8"),before);
});

test("scoped REMOVE rejects stale client scope before writes and removes exact plan-only never-spawned member",async t=>{
 const {createHash}=await import("node:crypto");
 const config=structuredClone(BASE_CONFIG);
 const identity={incarnationId:createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex"),leadSessionId:config.leadSessionId};
 const plan={planId:"p-remove",incarnationId:identity.incarnationId,sessionId:identity.leadSessionId,createdAt:1,state:"running",revision:1,members:[{id:"p-worker",name:"plan-only",runtime:{providerId:"p",modelId:"m"}}],tasks:[]};
 const {configPath,dir}=await setup(t,{config,plan});
 const before=await readFile(configPath,"utf8");
 const post=scope=>route.POST(new Request("http://localhost/api/teams/demo/members",{method:"POST",headers:{"content-type":"application/json",Host:"localhost"},body:JSON.stringify({action:"remove",names:["plan-only"],identity:scope,targets:[{name:"plan-only",memberId:"p-worker",expectedSessionId:null}]})}),{params:Promise.resolve({team:"demo"})});
 const stale=await post({...identity,incarnationId:"stale"});assert.equal(stale.status,409);assert.equal((await stale.json()).code,"team_scope_changed");assert.equal(await readFile(configPath,"utf8"),before);
 const ok=await post(identity);const body=await ok.json();assert.equal(ok.status,200,JSON.stringify(body));assert.equal(body.results[0].status,"removed");assert.equal(body.results[0].memberId,"p-worker");assert.deepEqual(body.identity,identity);
 assert.equal(await readFile(configPath,"utf8"),before);
 const saved=JSON.parse(await readFile(join(dir,"plan.json"),"utf8"));assert.deepEqual(saved.members,[]);assert.equal(saved.revision,2);
});

async function scopedStartFixture(t,hostOverrides={}){
  const {createHash}=await import("node:crypto");
  const config=structuredClone(BASE_CONFIG);
  const identity={incarnationId:createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex"),leadSessionId:config.leadSessionId};
  const plan={planId:"p1",incarnationId:identity.incarnationId,sessionId:identity.leadSessionId,createdAt:1,revision:1,state:"running",members:[],tasks:[]};
  const fixture=await setup(t,{config,plan});
  const engine=await jiti.import("@/lib/team-engine/index.ts");
  const oldHost=engine.getInjectedHost(),previousPersist=process.env.PI_TEAM_PERSIST_LIFECYCLE;
  process.env.PI_TEAM_PERSIST_LIFECYCLE="1";
  engine.dropLifecycle("demo");engine.dropBus("demo");
  const calls={starts:[],stops:[]};
  const host={...engine.createNoopHost(),kind:"subagent",
    async start(req){calls.starts.push(req);return {sessionId:"s-new",executionId:"d1fa86af-0d59-4b32-91a4-41b60a721ca6",sessionFile:"/fixture/new.jsonl",status:"running",teamName:req.teamName,agentName:req.agentName};},
    async stop(id){calls.stops.push(id);},
    ...hostOverrides};
  engine.setInjectedHost(host);
  t.after(()=>{engine.dropLifecycle("demo");engine.dropBus("demo");engine.setInjectedHost(oldHost);
    if(previousPersist===undefined)delete process.env.PI_TEAM_PERSIST_LIFECYCLE;else process.env.PI_TEAM_PERSIST_LIFECYCLE=previousPersist;});
  const post=body=>route.POST(new Request("http://localhost/api/teams/demo/members",{
    method:"POST",headers:{"content-type":"application/json",host:"localhost"},body:JSON.stringify(body)
  }),{params:Promise.resolve({team:"demo"})});
  return {...fixture,identity,host,engine,calls,post};
}
test("actual scoped ADD ambiguous host start never reissues through scoped or legacy ADD after registry restart",async t=>{
  const f=await scopedStartFixture(t);
  let attempts=0;
  f.host.start=async req=>{attempts++;if(attempts===1)throw Error("host disconnected after admission");return {sessionId:"duplicate",teamName:req.teamName,agentName:req.agentName,status:"running"};};
  const add={action:"add",identity:f.identity,members:[{name:"new-worker"}]};
  const first=await f.post(add);
  assert.equal((await first.json()).results[0].status,"uncertain");
  f.engine.dropLifecycle("demo");f.engine.dropBus("demo");
  const duplicate=await f.post(add);
  assert.notEqual((await duplicate.json()).results[0].status,"respawned");
  assert.equal(attempts,1);
  const legacy=await f.post({action:"add",members:add.members});
  assert.notEqual((await legacy.json()).results[0].status,"respawned");
  assert.equal(attempts,1);
  const roster=(await readConfig(f.configPath)).members.find(row=>row.name==="new-worker");
  assert.ok(roster.scopedStartIntent);
  const remove=await f.post({action:"remove",identity:f.identity,names:["new-worker"],targets:[{name:"new-worker",memberId:roster.agentId,expectedSessionId:null}]});
  assert.equal(remove.status,409);
  assert.deepEqual((await readConfig(f.configPath)).members.find(row=>row.name==="new-worker"),roster);
});
test("actual scoped ADD binds exact host execution and never adopts/stops a foreign receipt",async t=>{
  const f=await scopedStartFixture(t);
  const good=await f.post({action:"add",identity:f.identity,newOnly:true,members:[{name:"new-worker",prompt:"perform exactly once"}]});
  assert.equal((await good.json()).results[0].status,"spawned");
  assert.equal(f.calls.starts[0].task,"perform exactly once");
  assert.equal(f.engine.peekBus("demo"),undefined); // no duplicate prompt delivery

  const persisted=JSON.parse(await readFile(join(f.dir,"lifecycle.json"),"utf8"));
  assert.equal(persisted.members["new-worker"].executionId,"d1fa86af-0d59-4b32-91a4-41b60a721ca6");
  assert.equal((await readConfig(f.configPath)).members.find(row=>row.name==="new-worker").scopedStartIntent,undefined);
  f.host.start=async()=>({sessionId:"foreign",teamName:"other-team",agentName:"wrong-worker",status:"running"});
  const bad=await f.post({action:"add",identity:f.identity,newOnly:true,members:[{name:"second"}]});
  assert.equal((await bad.json()).results[0].status,"uncertain");
  assert.deepEqual(f.calls.stops,[]);
  assert.equal((await f.engine.peekLifecycle("demo").get("second")),undefined);
  assert.ok((await readConfig(f.configPath)).members.find(row=>row.name==="second").scopedStartIntent);
});


test("scoped ADD refuses a stale durable lifecycle before issuing any host start",async t=>{
  const f=await scopedStartFixture(t);
  const registry=f.engine.getLifecycle("demo",f.host);
  await registry.get("impl");
  const path=join(f.dir,"lifecycle.json"),external=JSON.parse(await readFile(path,"utf8"));
  external.members.impl.generation=2;
  await writeFile(path,JSON.stringify(external));
  const result=await f.post({action:"add",identity:f.identity,newOnly:true,members:[{name:"new-worker"}]});
  assert.equal((await result.json()).results[0].status,"failed");
  assert.deepEqual(f.calls.starts,[]);
  assert.equal((await readConfig(f.configPath)).members.some(row=>row.name==="new-worker"),false);
  assert.deepEqual(JSON.parse(await readFile(path,"utf8")),external);
});


test("pending scoped start holds an older same-name session against scoped revive",async t=>{
  const f=await scopedStartFixture(t);
  const lifePath=join(f.dir,"lifecycle.json"),life=JSON.parse(await readFile(lifePath,"utf8"));
  life.members["new-worker"]={name:"new-worker",sessionId:"retired",status:"parked",generation:2,updatedAt:1};
  await writeFile(lifePath,JSON.stringify(life));
  let reviveCalls=0;
  f.host.start=async()=>{throw Error("unknown start");};
  f.host.revive=async()=>{reviveCalls++;return {sessionId:"retired",status:"running"};};
  const started=await f.post({action:"add",identity:f.identity,newOnly:true,members:[{name:"new-worker"}]});
  assert.equal((await started.json()).results[0].status,"uncertain");
  const member=(await readConfig(f.configPath)).members.find(row=>row.name==="new-worker");
  const revived=await f.post({action:"revive",identity:f.identity,names:["new-worker"],resetCircuit:true,
    targets:[{name:"new-worker",memberId:member.agentId,expectedSessionId:"retired"}]});
  assert.equal(revived.status,409);
  assert.equal(reviveCalls,0);
  assert.deepEqual(JSON.parse(await readFile(lifePath,"utf8")),life);
});
