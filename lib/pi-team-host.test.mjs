import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createSubagentTeamHost, createUnavailableTeamHost } = await jiti.import("./pi-team-host.ts");
const { createSubagentController } = await jiti.import("./subagent-runtime.ts");

// ── 需求4（暂停 → 重新执行）宿主桥回归 ──────────────────────────────────────
// pi-team 的复活链路：team_message → bus → lifecycle.ensureLive → host.revive →
// 本桥 controller.extensionRuntime.resume。这里钉住桥的契约：默认任务文本、
// runInBackground、parentToolCallId 口径、stop 直通 abort、wake 走 __piSessions。

function revivedChildEntries() {
  return [
    { type: "custom", customType: "pi-web:subagent", data: {
      version: 1,
      parentSessionId: "lead",
      parentSessionPath: "/tmp/lead.jsonl",
      parentToolCallId: "pi-team:impl",
      profile: "general-purpose",
      description: "old task",
      task: "old task",
      runInBackground: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      resourceSnapshot: { version: 1, appendSystemPrompt: [], tools: [], loadSkills: false, loadExtensions: false },
    } },
    // 暂停（release tombstone:false）后的成员：运行被 abort，落盘终态 aborted，sessionFile 保留。
    { type: "custom", customType: "pi-web:subagent-result", data: {
      version: 1, status: "aborted", completedAt: "2026-01-01T00:01:00.000Z",
    } },
  ];
}

function reviveFixture({ running = false } = {}) {
  const prompts = [];
  const aborts = [];
  const entries = revivedChildEntries();
  const childInner = {
    sessionId: "child",
    sessionFile: "/tmp/child.jsonl",
    sessionManager: {
      getEntries: () => entries,
      getSessionName: () => entries.findLast((entry) => entry.type === "session_info")?.name,
      appendCustomEntry: (type, data) => entries.push({ type: "custom", customType: type, data }),
    },
    setSessionName: (name) => entries.push({ type: "session_info", name }),
    prompt: async (task) => { prompts.push(task); },
    getLastAssistantText: () => "resumed and done",
    abort: async () => { aborts.push("child"); },
  };
  const child = { inner: childInner, sessionFile: childInner.sessionFile, cwd: "/tmp", isAlive: () => true, isRunning: () => running, waitUntilReady: async () => {} };
  const lead = { inner: { sessionManager: { getSessionId: () => "lead" } }, sessionFile: "/tmp/lead.jsonl", cwd: "/tmp", isAlive: () => true, isRunning: () => false, waitUntilReady: async () => {} };
  const controller = createSubagentController({
    getSession: (id) => (id === "child" ? child : id === "lead" ? lead : undefined),
    registerSession: () => {},
    reopenSession: async () => child,
    resolveSessionPath: async () => child.sessionFile,
    invalidateSessionList: () => {},
    isBuiltInSubagentsEnabled: () => true,
  });
  const context = { sessionManager: { getSessionId: () => "lead", getEntries: () => [] } };
  const host = createSubagentTeamHost(controller, { getContext: () => context });
  return { host, prompts, aborts, child };
}

test("revive 复活已停成员：走 resume，带默认续跑任务与 runInBackground（需求4 重新执行链）", async () => {
  const { host, prompts } = reviveFixture();
  const finished = [];
  host.onFinish((handle) => finished.push(handle));

  const handle = await host.revive({ sessionId: "child", name: "impl", description: "复活成员 impl" });

  // 首个句柄：resume 入队返回（execute 同步前缀可能已置 running，只钉会话身份）。
  assert.equal(handle.sessionId, "child");
  assert.ok(["queued", "running"].includes(handle.status), `unexpected initial status: ${handle.status}`);
  // 完成回执经 onFinish 回到 pi-team 生命周期（onRunFinished → idle）。
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(finished.length, 1);
  assert.equal(finished[0].sessionId, "child");
  assert.equal(finished[0].status, "completed");
  assert.equal(finished[0].resumed, true);
  // pi-team 的 revive 不带任务文本：桥必须兜底「继续你之前的任务」，成员从保存的会话续跑。
  assert.deepEqual(prompts, ["继续你之前的任务，并把结果回报给团队。"]);
});

test("revive 缺会话上下文：明确报错，不静默（requireContext）", async () => {
  const { host } = reviveFixture();
  const unbound = createSubagentTeamHost(
    { extensionRuntime: {} },
    { getContext: () => undefined },
  );
  await assert.rejects(
    unbound.revive({ sessionId: "child", name: "impl" }),
    /团队宿主尚未绑定会话上下文/,
  );
  assert.ok(host, "fixture sanity");
});

test("stop 直通 controller.abort：运行中的成员被真停（需求4 暂停链的宿主半边）", async () => {
  const { host, aborts } = reviveFixture({ running: true });
  await host.stop("child");
  assert.deepEqual(aborts, ["child"]);
});

test("wake：命中 __piSessions 的存活会话按 followUp 注入；不在表里返回 false", async () => {
  const { host } = reviveFixture();
  const delivered = [];
  const fakeSession = {
    isAlive: () => true,
    isRunning: () => false,
    inner: { sendCustomMessage: async (message, options) => delivered.push({ message, options }) },
  };
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([["child", fakeSession]]);
  try {
    assert.equal(await host.wake({ sessionId: "child", text: "继续处理工单" }), true);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].message.customType, "pi-team:message");
    assert.equal(delivered[0].message.content, "继续处理工单");
    assert.deepEqual(delivered[0].options, { deliverAs: "followUp", triggerTurn: true });

    assert.equal(await host.wake({ sessionId: "missing", text: "x" }), false, "会话不在注册表 → false，调用方按未投递处理");
  } finally {
    if (previous === undefined) delete globalThis.__piSessions;
    else globalThis.__piSessions = previous;
  }
});

test("降级桥（内置子 agent 未启用）：start/revive/stop 明确抛错，wake 恒 false", async () => {
  const host = createUnavailableTeamHost();
  await assert.rejects(host.start({ name: "a", profile: "general-purpose", task: "t" }), /内置子 agent/);
  await assert.rejects(host.revive({ sessionId: "s" }), /内置子 agent/);
  await assert.rejects(host.stop("s"), /内置子 agent/);
  assert.equal(await host.wake({ sessionId: "s", text: "x" }), false);
  assert.equal(typeof host.onFinish(() => {}), "function");
});

for (const late of ["resolve", "reject"]) {
  test(`revive: superseded execution's late ${late} cannot finish the replacement`, async () => {
    const runs = [];
    const createExecution = (sessionId) => {
      const deferred = Promise.withResolvers();
      const run = { sessionId, status: "running", description: "worker" };
      runs.push({ ...deferred, run });
      return { run, completion: deferred.promise };
    };
    const host = createSubagentTeamHost({
      extensionRuntime: {
        start: async () => createExecution("child"),
        resume: async ({ sessionId }) => createExecution(sessionId),
      },
    }, { getContext: () => ({}) });
    const seen = [];
    host.onFinish((handle) => seen.push([handle.sessionId, handle.result]));
    await host.start({ name: "one", task: "work", profile: "general-purpose" });
    await host.revive({ sessionId: "other" });
    await host.revive({ sessionId: "child" });
    if (late === "resolve") runs[0].resolve({ ...runs[0].run, status: "completed", result: "stale" });
    else runs[0].reject(new Error("stale rejection"));
    runs[1].resolve({ ...runs[1].run, status: "completed", result: "other ok" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, [["other", "other ok"]]);
    runs[2].resolve({ ...runs[2].run, status: "completed", result: "current" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(seen, [["other", "other ok"], ["child", "current"]]);
  });
}

test("host does not broadcast a completion for a mismatched session", async () => {
  const host = createSubagentTeamHost({ extensionRuntime: { resume: async () => ({
    run: { sessionId: "child", status: "running", description: "worker" },
    completion: Promise.resolve({ sessionId: "other", status: "completed", result: "foreign" }),
  }) } }, { getContext: () => ({}) });
  const seen = [];
  host.onFinish((handle) => seen.push(handle));
  await host.revive({ sessionId: "child" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, []);
});

test("read-only host lookup refuses a mismatched session handle", async () => {
  const host = createSubagentTeamHost({
    get: async () => ({sessionId:"foreign",status:"completed",result:"unrelated"}),
  }, {getContext:()=>({})});
  await assert.rejects(host.get("expected"), /不匹配的会话标识/);
});

async function hostTeamFixtures(t,rows){
  const root=await mkdtemp(join(tmpdir(),"pi-host-admission-")),previous=process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR=root;
  t.after(async()=>{if(previous===undefined)delete process.env.PI_TEAM_DIR;else process.env.PI_TEAM_DIR=previous;await rm(root,{recursive:true,force:true});});
  for(const [team,name,sessionId] of rows){
    const dir=join(root,team);await mkdir(dir);
    await writeFile(join(dir,"config.json"),JSON.stringify({name:team,leadSessionId:"lead-"+team,createdAt:1,members:[{name,agentId:name,sessionId}]}));
  }
}

test("same desktop controller rejects superseded completions across team adapters", async (t) => {
  await hostTeamFixtures(t,[["alpha","same-name","shared"],["beta","same-name","shared"]]);
  const runs = [];
  const controller = { extensionRuntime: { resume: async ({ sessionId }) => {
    const deferred = Promise.withResolvers();
    const run = { sessionId, status: "running" };
    runs.push({ ...deferred, run });
    return { run, completion: deferred.promise };
  } } };
  const a = createSubagentTeamHost(controller, { getContext: () => ({}) });
  const b = createSubagentTeamHost(controller, { getContext: () => ({}) });
  const seenA = [], seenB = [];
  a.onFinish(handle=>seenA.push(handle));
  b.onFinish(handle=>seenB.push(handle));
  await a.revive({ sessionId:"shared", teamName:"alpha", agentName:"same-name" });
  await b.revive({ sessionId:"shared", teamName:"beta", agentName:"same-name" });
  runs[0].resolve({...runs[0].run,status:"completed",result:"old"});
  runs[1].resolve({...runs[1].run,status:"completed",result:"new"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(seenA,[]);
  assert.equal(seenB.length,1);
  assert.equal(seenB[0].teamName,"beta");
  assert.equal(seenB[0].agentName,"same-name");
  assert.equal(seenB[0].result,"new");
});

test("a current host promise rejection is not a terminal worker receipt", async (t) => {
  await hostTeamFixtures(t,[["alpha","alice","child"]]);
  const deferred=Promise.withResolvers();
  const host=createSubagentTeamHost({extensionRuntime:{resume:async()=>({
    run:{sessionId:"child",status:"running"},completion:deferred.promise,
  })}},{getContext:()=>({})});
  const seen=[];
  host.onFinish(handle=>seen.push(handle));
  const started=await host.revive({sessionId:"child",teamName:"alpha",agentName:"alice"});
  assert.match(started.executionId,/^[0-9a-f-]{36}$/i);
  deferred.reject(Error("host transport unavailable"));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(seen,[]);
});

test("legacy interrupted lookup carries an unconfirmed settlement marker", async () => {
  const host=createSubagentTeamHost({
    get:async id=>({sessionId:id,status:"interrupted",error:"orphan"}),
  },{getContext:()=>({})});
  const handle=await host.get("child");
  assert.equal(handle.status,"aborted"); // legacy presentation; NOT a verified completion
  assert.equal(handle.settlementUnconfirmed,true);
});

test("actual host bridge only enriches get with its exact current controller execution proof",async t=>{
  await hostTeamFixtures(t,[["alpha","qa","shared"]]);
  const runs=[];
  let current,lookups=0;
  const controller={
    extensionRuntime:{resume:async({sessionId})=>{
      const deferred=Promise.withResolvers();
      const run={sessionId,status:"running",sessionPath:"/fixture/session"};
      current={...deferred,run};runs.push(current);
      return {run,completion:current.promise};
    }},
    observeActiveExecution(sessionId,completion){
      return current?.promise===completion&&current.run.sessionId===sessionId?{sessionId,status:"running"}:null;
    },
    async get(sessionId){lookups++;return {sessionId,status:"running"};},
  };
  const a=createSubagentTeamHost(controller,{getContext:()=>({})});
  const b=createSubagentTeamHost(controller,{getContext:()=>({})});
  const started=await a.revive({sessionId:"shared",teamName:"alpha",agentName:"qa"});
  const expected={sessionId:"shared",teamName:"alpha",agentName:"qa",executionId:started.executionId};
  assert.deepEqual(b.observeActiveExecution(expected),{...expected,status:"running"});
  assert.equal(a.observeActiveExecution({...expected,teamName:"other"}),null);
  assert.equal(a.observeActiveExecution({...expected,executionId:"other"}),null);
  assert.equal(lookups,0); // observation does not call legacy get
  assert.equal((await a.get("shared")).executionId,started.executionId);
  // A direct controller resume outside this adapter supersedes its exact
  // completion, even before the old team's completion callback settles.
  await controller.extensionRuntime.resume({sessionId:"shared"});
  assert.equal(a.observeActiveExecution(expected),null);
  assert.equal((await a.get("shared")).executionId,undefined);
  for(const pending of runs)pending.resolve({...pending.run,status:"completed"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(b.observeActiveExecution(expected),null);
});
