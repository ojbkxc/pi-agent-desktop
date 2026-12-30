import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * 运行时控件路由（GET 视图 + POST 校验层）。
 *
 * 只测路由壳：404 / 200 视图 / body 校验 400。pause/resume 的 release/ensureLive 走真实
 * pi-team registry（进程内有副作用），编排语义已在 lib/agent-teams-runtime-control.test.mjs
 * 全量覆盖，这里不重复（与 lifecycle 路由不测编排同一口径）。
 */
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const controlRoute = await jiti.import("./[team]/runtime-control/route.ts");
const memberRoute = await jiti.import("./[team]/runtime-control/member/route.ts");
const { sanitizeTeamName } = await jiti.import("../../../../lib/agent-teams-swimlane-store.ts");

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-runtime-control-route-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, sanitizeTeamName("demo"));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({
    name: "demo",
    createdAt: 1,
    leadAgentId: "team-lead",
    leadSessionId: "unknown-session",
    members: [
      { agentId: "lead-1", name: "team-lead", joinedAt: 1, cwd: "D:/p" },
      { agentId: "m-impl", name: "impl", sessionId: "sess-impl", joinedAt: 1, cwd: "D:/p" },
    ],
  }));
  await writeFile(join(dir, "plan.json"), JSON.stringify({
    planId: "plan-1",
    incarnationId: "inc-1",
    members: [{ id: "p-impl", name: "impl" }],
  }));
  return { root, dir };
}

const params = (team) => ({ params: Promise.resolve({ team }) });

test("GET：团队不存在 ⇒ 404；存在 ⇒ 视图（running、成员合并、incarnationId）", async (t) => {
  await setup(t);
  const missing = await controlRoute.GET(new Request("http://x/api/teams/nope/runtime-control"), params("nope"));
  assert.equal(missing.status, 404);

  const response = await controlRoute.GET(new Request("http://x/api/teams/demo/runtime-control"), params("demo"));
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.equal(view.status, "running");
  assert.equal(view.teamName, "demo");
  assert.equal(view.incarnationId, "inc-1");
  assert.deepEqual(view.members.map((m) => m.name), ["team-lead", "impl"]);
  assert.equal(view.resumeEligibleCount, 0);
});

test("POST：action 非法 / 身份缺失 ⇒ 400", async (t) => {
  await setup(t);
  const json = (body) => new Request("http://x/api/teams/demo/runtime-control", {
    method: "POST",
    headers: { "content-type": "application/json", Host: "localhost" },
    body: JSON.stringify(body),
  });

  const badAction = await controlRoute.POST(json({ action: "restart", leadSessionId: "s", incarnationId: "i" }), params("demo"));
  assert.equal(badAction.status, 400);
  assert.match(await badAction.json().then((d) => d.error), /pause 或 resume/);

  const badBody = await controlRoute.POST(json({ action: "pause" }), params("demo"));
  assert.equal(badBody.status, 400);
  assert.match(await badBody.json().then((d) => d.error), /leadSessionId/);

  const badJson = await controlRoute.POST(new Request("http://x", { method: "POST", body: "{", headers: { "content-type": "application/json", Host: "localhost" } }), params("demo"));
  assert.equal(badJson.status, 400);
});

test("member 路由：必填缺失 ⇒ 400（不触发生命周期）", async (t) => {
  await setup(t);
  const response = await memberRoute.POST(
    new Request("http://x/api/teams/demo/runtime-control/member", {
      method: "POST",
      headers: { "content-type": "application/json", Host: "localhost" },
      body: JSON.stringify({ agentId: "m-impl" }),
    }),
    params("demo"),
  );
  assert.equal(response.status, 400);
  assert.match(await response.json().then((d) => d.error), /必填/);
});

test("损坏的运行时记录经 GET/POST 返回结构化冲突，不覆盖记录", async (t) => {
  const { dir } = await setup(t);
  await writeFile(join(dir, "runtime-control.json"), "{");
  const url = "http://x/api/teams/demo/runtime-control";
  const get = await controlRoute.GET(new Request(url), params("demo"));
  assert.equal(get.status, 409);
  assert.match((await get.json()).error, /runtime-control.json/);
  assert.equal(get.headers.get("Cache-Control"), "no-store");
  const post = await controlRoute.POST(new Request(url, {
    method: "POST", headers: { "content-type": "application/json", Host: "localhost" },
    body: JSON.stringify({ action: "pause", leadSessionId: "sess-lead", incarnationId: "inc-1" }),
  }), params("demo"));
  assert.equal(post.status, 409);
  assert.match((await post.json()).error, /runtime-control.json/);
});

test("member POST 在队列中真实保存并拒绝旧 revision，不发生重复入队死锁", { timeout: 10000 }, async (t) => {
  const { dir } = await setup(t);
  const configPath = join(dir, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.leadSessionId = "sess-lead";
  delete config.members[1].sessionId;
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(join(dir, "runtime-control.json"), JSON.stringify({
    schemaVersion: 1, teamName: "demo", leadSessionId: "sess-lead", incarnationId: "inc-1",
    revision: 2, epoch: 1, status: "paused", ownerId: "session:sess-lead", updatedAt: 1, pausedAt: 1,
  }));
  const post = (expectedRevision, modelId) => memberRoute.POST(new Request("http://x/api/teams/demo/runtime-control/member", {
    method: "POST", headers: { "content-type": "application/json", Host: "localhost" },
    body: JSON.stringify({ leadSessionId: "sess-lead", incarnationId: "inc-1", agentId: "m-impl",
      providerId: "p", modelId, expectedRevision }),
  }), params("demo"));
  const result = await post(2, "new-model");
  assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
  const view = await result.json();
  assert.equal(view.revision, 3);
  assert.equal(view.members.find((member) => member.agentId === "m-impl").modelId, "new-model");
  const stale = await post(2, "wrong-model");
  assert.equal(stale.status, 409);
  assert.equal(JSON.parse(await readFile(configPath, "utf8")).members[1].model, "new-model");
});

test("内建引擎暂停：缺失宿主不创建空实例，strictStop 的真实失败不可标 paused", { timeout: 10000 }, async (t) => {
  const { dir } = await setup(t);
  const configPath = join(dir, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.leadSessionId = "sess-lead";
  await writeFile(configPath, JSON.stringify(config));
  const engine = await jiti.import("@/lib/team-engine/index.ts");
  t.after(() => engine.dropLifecycle("demo"));
  const pause = () => controlRoute.POST(new Request("http://x/api/teams/demo/runtime-control", {
    method: "POST", headers: { "content-type": "application/json", Host: "localhost" },
    body: JSON.stringify({ action: "pause", leadSessionId: "sess-lead", incarnationId: "inc-1" }),
  }), params("demo"));
  const missing = await pause();
  assert.equal(missing.status, 200);
  assert.equal((await missing.json()).status, "partial");
  assert.equal(engine.peekLifecycle("demo"), undefined);
  const host = engine.createNoopHost();
  let stopCalls = 0;
  host.stop = async () => { stopCalls += 1; throw new Error("worker transport disconnected unexpectedly"); };
  const lifecycle = engine.getLifecycle("demo", host);
  await lifecycle.adopt("impl", { sessionId: "sess-impl", status: "running" });
  const failed = await pause();
  assert.equal(failed.status, 200);
  const view = await failed.json();
  assert.equal(view.status, "partial");
  assert.match(view.memberErrors["sess-impl"], /transport disconnected/);
  assert.equal(stopCalls, 1);
});

test("explicit scoped pause and resume reconcile only newer exact same-roster lifecycle evidence", {timeout:30000},async t=>{
  const {dir}=await setup(t);
  const configPath=join(dir,"config.json"),lifePath=join(dir,"lifecycle.json");
  const config=JSON.parse(await readFile(configPath,"utf8"));
  config.leadSessionId="sess-lead";config.members[0].sessionId="sess-lead";
  await writeFile(configPath,JSON.stringify(config));
  const incarnationId=createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex");
  const planPath=join(dir,"plan.json"),plan=JSON.parse(await readFile(planPath,"utf8"));
  plan.incarnationId=incarnationId;plan.sessionId="sess-lead";plan.state="running";
  await writeFile(planPath,JSON.stringify(plan));
  // Real route and lifecycle must share the same module instance for the
  // private AsyncLocalStorage resume permit, as in the packaged server.
  const cachedJiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
  const scopedRoute=await cachedJiti.import("./[team]/runtime-control/route.ts");
  const engine=await cachedJiti.import("@/lib/team-engine/index.ts");
  const previousHost=engine.getInjectedHost(),previousSessions=globalThis.__piSessions;
  const prevPersist=process.env.PI_TEAM_PERSIST_LIFECYCLE;
  process.env.PI_TEAM_PERSIST_LIFECYCLE="1";
  let alive=true,running=true;
  const calls={stop:[],revive:[]};
  globalThis.__piSessions=new Map([["sess-impl",{isAlive:()=>alive,isRunning:()=>running}]]);
  const host=engine.createNoopHost();
  host.stop=async sessionId=>{calls.stop.push(sessionId);alive=false;running=false;};
  host.revive=async req=>{calls.revive.push(req.sessionId);alive=true;return {sessionId:req.sessionId,status:"idle",teamName:req.teamName,agentName:req.agentName};};
  engine.setInjectedHost(host);
  engine.dropLifecycle("demo");
  t.after(()=>{engine.dropLifecycle("demo");engine.setInjectedHost(previousHost);globalThis.__piSessions=previousSessions;
    if(prevPersist===undefined)delete process.env.PI_TEAM_PERSIST_LIFECYCLE;else process.env.PI_TEAM_PERSIST_LIFECYCLE=prevPersist;});
  await writeFile(lifePath,JSON.stringify({version:1,members:{impl:{name:"impl",sessionId:"sess-impl",status:"running",generation:3,updatedAt:1}}}));
  const lifecycle=engine.getLifecycle("demo",host);
  await lifecycle.get("impl");
  const advance=async()=>{
    const next=JSON.parse(await readFile(lifePath,"utf8"));
    next.members.impl.generation++;
    next.members.impl.updatedAt++;
    await writeFile(lifePath,JSON.stringify(next));
    await assert.rejects(lifecycle.markIdle("impl"));
    assert.equal(await lifecycle.hasReadFailure(),true);
    return next.members.impl.generation;
  };
  const post=body=>scopedRoute.POST(new Request("http://localhost/api/teams/demo/runtime-control",{
    method:"POST",headers:{"content-type":"application/json",host:"localhost"},
    body:JSON.stringify({leadSessionId:"sess-lead",incarnationId,...body}),
  }),params("demo"));
  const beforePause=await advance();
  const paused=await post({action:"pause",abortLead:true,expectedRevision:1});
  assert.equal(paused.status,200,JSON.stringify(await paused.clone().json()));
  const pausedView=await paused.json();
  assert.equal(pausedView.status,"paused",JSON.stringify(pausedView));
  assert.deepEqual(calls.stop,["sess-impl"]);
  assert.equal((await lifecycle.get("impl")).generation,beforePause+1);
  const beforeResume=await advance();
  const resumed=await post({action:"resume",expectedRevision:pausedView.revision,requestId:"refresh-resume"});
  assert.equal(resumed.status,200,JSON.stringify(await resumed.clone().json()));
  const resumedView=await resumed.json();
  assert.equal(resumedView.status,"running",JSON.stringify(resumedView));
  assert.deepEqual(calls.revive,["sess-impl"]);
  assert.equal(engine.peekLifecycle("demo"),lifecycle);
  assert.equal((await lifecycle.get("impl")).generation,beforeResume+2);
});
