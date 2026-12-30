import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * 团队运行时控件（暂停/恢复/成员运行时）服务端核心：
 * 状态机三态、lead 不进 release、回执校验、partial 收敛、身份 CAS、paused 才可改成员。
 * 磁盘状态用真实文件（config/plan/lifecycle + PI_TEAM_DIR 指向临时根），release/ensureLive
 * 换假实现（记录调用参数与顺序，可注入失败）。
 */
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const {
  readRuntimeControlView,
  readTeamStateForRuntime,
  pauseTeamRuntime,
  resumeTeamRuntime,
  updateMemberRuntime,
  RuntimeControlError,
} = await jiti.import("@/lib/agent-teams-runtime-control.ts");

const RAW_NAME = "前端重构队";
const DIR_NAME = "-----";
const IDENTITY = { leadSessionId: "sess-lead", incarnationId: "inc-1" };

const CONFIG = {
  name: RAW_NAME,
  leadSessionId: "unknown-session",
  members: [
    { agentId: "m-lead", name: "team-lead", sessionId: "sess-lead", joinedAt: 1, cwd: "D:/p" },
    { agentId: "m-impl", name: "impl", sessionId: "sess-impl", joinedAt: 1, cwd: "D:/p" },
    { agentId: "m-qa", name: "qa", sessionId: "sess-qa", joinedAt: 1, cwd: "D:/p" },
  ],
};
const PLAN = {
  planId: "plan-1",
  incarnationId: "inc-1",
  members: [
    { id: "p-impl", name: "impl" },
    { id: "p-docs", name: "docs" }, // plan 独有成员
  ],
};

async function setupTeam(t, { lifecycle = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-runtime-control-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, DIR_NAME);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify(CONFIG));
  await writeFile(join(dir, "plan.json"), JSON.stringify(PLAN));
  if (Object.keys(lifecycle).length > 0) {
    await writeFile(join(dir, "lifecycle.json"), JSON.stringify({ version: 1, members: lifecycle }));
  }
  // 可变 lifecycle 内存态：假 release/ensureLive 会像 pi-team 一样改它（readLifecycle 每次现读）。
  const lifecycleState = structuredClone(lifecycle);
  return { root, dir, lifecycleState };
}

/** 假 lifecycle 编排：release/ensureLive 照 pi-team 行为更新 lifecycle 态（回执/复活可见）。 */
function makeDeps({ lifecycleState = {}, releaseOutcome = {}, ensureLiveOutcome = {} } = {}) {
  const calls = [];
  return {
    calls,
    lifecycleState,
    deps: {
      readTeamState: (dirName) => readTeamStateForRuntime(dirName, (name) => join(process.env.PI_TEAM_DIR, name)),
      readLifecycle: async () => lifecycleState,
      resolveLead: async () => "sess-lead",
      probeRunning: async () => false,
      probeAlive: async () => true,
      async release(rawTeamName, memberName) {
        calls.push({ kind: "release", rawTeamName, memberName });
        const outcome = releaseOutcome[memberName];
        // throws 只生效一次（模拟瞬时故障）：重试成功 ⇒ partial 可收敛。
        if (outcome?.throws) {
          const message = outcome.throws;
          delete releaseOutcome[memberName].throws;
          throw new Error(message);
        }
        if (outcome?.status) return { status: outcome.status, generation: 9 };
        const before = lifecycleState[memberName] ?? { name: memberName, status: "idle", generation: 0, sessionId: `sess-${memberName}` };
        const entry = { ...before, name: memberName, status: "parked", generation: (before.generation ?? 0) + 1 };
        lifecycleState[memberName] = entry;
        return entry;
      },
      async ensureLive(rawTeamName, memberName) {
        calls.push({ kind: "ensureLive", rawTeamName, memberName });
        const outcome = ensureLiveOutcome[memberName];
        if (outcome?.throws) {
          const message = outcome.throws;
          delete ensureLiveOutcome[memberName].throws;
          throw new Error(message);
        }
        const before = lifecycleState[memberName] ?? { name: memberName, status: "parked", generation: 0, sessionId: `sess-${memberName}` };
        const entry = { ...before, name: memberName, status: "idle", generation: (before.generation ?? 0) + 1 };
        lifecycleState[memberName] = entry;
        return { sessionId: entry.sessionId ?? `sess-${memberName}` };
      },
    },
  };
}

const dirFor = (name) => join(process.env.PI_TEAM_DIR, name);

test("视图：无 sidecar ⇒ running（revision 1 / epoch 0），名册合并 plan 独有成员", async (t) => {
  const { lifecycleState } = await setupTeam(t, {
    lifecycle: { impl: { name: "impl", status: "running", sessionId: "sess-impl", generation: 1 } },
  });
  const { deps } = makeDeps({ lifecycleState });
  const view = await readRuntimeControlView(DIR_NAME, dirFor, deps);
  assert.equal(view.status, "running");
  assert.equal(view.revision, 1);
  assert.equal(view.epoch, 0);
  assert.equal(view.teamName, RAW_NAME);
  assert.equal(view.incarnationId, "inc-1", "incarnationId 取 plan");
  assert.equal(view.leadSessionId, "sess-lead", "无 sidecar 时用真实解析 lead");
  assert.deepEqual(view.members.map((m) => m.name), ["team-lead", "impl", "qa", "docs"], "config 在前，plan 独有追加");
  assert.equal(view.members.find((m) => m.name === "impl").status, "running");
  assert.equal(view.members.find((m) => m.name === "docs").status, "waiting", "无 lifecycle 条目 = 等活");
  assert.equal(view.resumeEligibleCount, 0);
});

test("视图：lifecycle parked ⇒ paused 成员计入 resumeEligibleCount", async (t) => {
  const { lifecycleState } = await setupTeam(t, {
    lifecycle: {
      impl: { name: "impl", status: "parked", sessionId: "sess-impl", generation: 2 },
      qa: { name: "qa", status: "aborted", sessionId: "sess-qa", generation: 2 },
    },
  });
  const { deps } = makeDeps({ lifecycleState });
  const view = await readRuntimeControlView(DIR_NAME, dirFor, deps);
  assert.equal(view.members.find((m) => m.name === "impl").status, "paused");
  assert.equal(view.members.find((m) => m.name === "qa").status, "failed");
  assert.equal(view.resumeEligibleCount, 1, "只有 parked 计入可恢复");
});

test("pause：release 只调非 lead 成员；全部 parked ⇒ paused，sidecar 落盘", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { calls, deps } = makeDeps({ lifecycleState });
  const view = await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);

  const released = calls.filter((c) => c.kind === "release").map((c) => c.memberName);
  assert.deepEqual(released, ["impl", "qa"], "lead（members[0]）绝不 release");
  assert.ok(released.every((name) => name !== "team-lead"), "lead 会话是用户会话，暂停不停它");
  assert.equal(view.status, "paused");
  assert.equal(view.revision, 2, "revision 从无 sidecar 的 1 起步 +1");
  assert.equal(view.epoch, 1);
  assert.ok(typeof view.pausedAt === "number");
  assert.equal(view.resumeEligibleCount, 2, "impl/qa 都 parked");

  // sidecar 落盘可读回
  const record = JSON.parse(await readFile(join(dir, "runtime-control.json"), "utf8"));
  assert.equal(record.status, "paused");
  assert.equal(record.leadSessionId, "sess-lead");
  assert.equal(record.incarnationId, "inc-1");
});

test("pause：plan 独有成员也 release（合并名册口径）", async (t) => {
  const { lifecycleState } = await setupTeam(t, {
    lifecycle: { docs: { name: "docs", status: "running", sessionId: "sess-docs", generation: 1 } },
  });
  const { calls, deps } = makeDeps({ lifecycleState });
  const view = await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  assert.equal(view.status, "paused");
  const released = calls.filter((c) => c.kind === "release").map((c) => c.memberName);
  assert.ok(released.includes("docs"), "plan 独有成员也要停");
});

test("pause：回执非 parked ⇒ partial + memberErrors（按 sessionId 键）", async (t) => {
  const { lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState, releaseOutcome: { qa: { status: "running" } } });
  const view = await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  assert.equal(view.status, "partial");
  assert.match(view.error, /部分停止操作未确认/);
  assert.ok(view.memberErrors["sess-qa"], "memberErrors 按 sessionId 键");
  assert.ok(view.memberErrors["sess-qa"].includes("qa"));
  assert.equal(view.resumeEligibleCount, 1, "只有 impl parked");
});

test("pause：release 抛错 ⇒ partial；已 paused ⇒ 409；身份不符 ⇒ 409", async (t) => {
  const { lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState, releaseOutcome: { impl: { throws: "host.stop 爆了" } } });
  const partial = await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  assert.equal(partial.status, "partial");
  assert.match(partial.memberErrors["sess-impl"], /host\.stop 爆了/);

  // 再暂停一次：partial 可以收敛（impl 重试成功 ⇒ paused）
  const converged = await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  assert.equal(converged.status, "paused", "partial 可再暂停收敛");

  // 已 paused ⇒ 409
  await assert.rejects(
    () => pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY),
    (error) => error instanceof RuntimeControlError && error.status === 409 && /已暂停/.test(error.message),
  );

  // 身份不符 ⇒ 409
  await assert.rejects(
    () => pauseTeamRuntime(DIR_NAME, dirFor, deps, { leadSessionId: "other", incarnationId: "inc-1" }),
    (error) => error instanceof RuntimeControlError && error.status === 409 && /身份/.test(error.message),
  );
});

test("resume：paused ⇒ ensureLive 只调 parked/aborted；status running；resume 记录如实", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { calls, deps } = makeDeps({ lifecycleState });
  await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  const view = await resumeTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY, "req-1");

  assert.equal(view.status, "running");
  const revived = calls.filter((c) => c.kind === "ensureLive").map((c) => c.memberName);
  assert.deepEqual(revived, ["impl", "qa"], "parked 成员逐个 ensureLive");
  assert.equal(view.revision, 3, "pause(2) → resume(3)");
  assert.equal(view.epoch, 2);
  assert.equal(view.resumeEligibleCount, 0, "复活后无 parked 成员");

  // resume 记录在 sidecar 上（视图不携带，cc-haha 同款：record 才有 resume）。
  const record = JSON.parse(await readFile(join(dir, "runtime-control.json"), "utf8"));
  assert.equal(record.resume.requestId, "req-1");
  assert.deepEqual(record.resume.startedSessionIds, ["sess-impl", "sess-qa"]);
  assert.ok(record.resume.eligibleSessionIds.includes("sess-impl"));

  // 已 running ⇒ 409
  await assert.rejects(
    () => resumeTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY, "req-2"),
    (error) => error instanceof RuntimeControlError && error.status === 409 && /未在暂停状态/.test(error.message),
  );
});

test("resume：无 sidecar（从未暂停）⇒ 409；ensureLive 抛错 ⇒ partial", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState });
  await assert.rejects(
    () => resumeTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY, "req-0"),
    (error) => error instanceof RuntimeControlError && error.status === 409,
    "从未暂停的团队不能 resume",
  );

  await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  // 共享同一 lifecycleState：failing 只在 ensureLive 上注入失败（一次），账面与 deps 一致。
  const { deps: failing } = makeDeps({ lifecycleState, ensureLiveOutcome: { qa: { throws: "没有可复活的会话" } } });
  const view = await resumeTeamRuntime(DIR_NAME, dirFor, failing, IDENTITY, "req-1");
  assert.equal(view.status, "partial");
  assert.match(view.memberErrors["sess-qa"], /没有可复活的会话/);
  const record = JSON.parse(await readFile(join(dir, "runtime-control.json"), "utf8"));
  assert.ok(record.resume.startedSessionIds.includes("sess-impl"), "成功复活的如实记录");
});

test("updateMemberRuntime：running ⇒ 409；paused ⇒ 写 config（model/provider/effort）+ revision++", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState });

  await assert.rejects(
    () => updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, {
      agentId: "m-impl", providerId: "p2", modelId: "m2",
    }),
    (error) => error instanceof RuntimeControlError && error.status === 409,
    "只有 paused 能改成员运行时",
  );

  await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  const view = await updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, {
    agentId: "m-impl",
    sessionId: "sess-impl",
    providerId: "p2",
    modelId: "m2",
    effortLevel: "high",
  });
  assert.equal(view.status, "paused");
  assert.equal(view.revision, 3);

  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  const impl = config.members.find((m) => m.agentId === "m-impl");
  assert.equal(impl.model, "m2");
  assert.equal(impl.providerId, "p2");
  assert.equal(impl.effortLevel, "high");
  assert.equal(config.members.find((m) => m.agentId === "m-qa").model, undefined, "未提到的成员不动");

  // effortLevel 缺省 = 清掉该字段（回到默认）
  await updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, {
    agentId: "m-impl", providerId: "p2", modelId: "m2",
  });
  const config2 = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  assert.equal("effortLevel" in config2.members.find((m) => m.agentId === "m-impl"), false, "缺省 effortLevel 清字段");
});

test("updateMemberRuntime：成员不在名册 ⇒ 400；sessionId 不符 ⇒ 409；plan 独有成员可改", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState });
  await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);

  await assert.rejects(
    () => updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, { agentId: "ghost", providerId: "p", modelId: "m" }),
    (error) => error instanceof RuntimeControlError && error.status === 400,
  );
  await assert.rejects(
    () => updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, {
      agentId: "m-impl", sessionId: "stale", providerId: "p", modelId: "m",
    }),
    (error) => error instanceof RuntimeControlError && error.status === 409,
    "会话代际不符拒绝",
  );

  // plan 独有成员：改完补写进 config 名册（applyTeamMemberModelChanges 同口径）
  const view = await updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, {
    agentId: "p-docs", providerId: "p3", modelId: "m3",
  });
  assert.equal(view.revision, 3);
  const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8"));
  const docs = config.members.find((m) => m.agentId === "p-docs");
  assert.ok(docs, "plan 独有成员补写进 config");
  assert.equal(docs.model, "m3");
  assert.equal(docs.providerId, "p3");
});

test("缺失不是损坏：损坏、未知版本和不完整恢复记录禁止读取、控制与更改模型", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { calls, deps } = makeDeps({ lifecycleState });
  await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  const file = join(dir, "runtime-control.json");
  const valid = JSON.parse(await readFile(file, "utf8"));
  const configBefore = await readFile(join(dir, "config.json"), "utf8");
  for (const contents of ["{", "null", "[]", '{"status":"running"}',
    JSON.stringify({ ...valid, revision: "2" }), JSON.stringify({ ...valid, schemaVersion: 2 }),
    JSON.stringify({ ...valid, ownerId: "session:wrong" }), JSON.stringify({ ...valid, resume: {} })]) {
    await writeFile(file, contents);
    calls.length = 0;
    for (const act of [
      () => readRuntimeControlView(DIR_NAME, dirFor, deps),
      () => pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY),
      () => resumeTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY, "attempt"),
      () => updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, {
        agentId: "m-impl", providerId: "p", modelId: "new",
      }),
    ]) await assert.rejects(act, (err) => err instanceof RuntimeControlError && err.status === 409
      && err.message.includes("runtime-control.json"));
    assert.deepEqual(calls, [], "no release or revival");
    assert.equal(await readFile(file, "utf8"), contents);
    assert.equal(await readFile(join(dir, "config.json"), "utf8"), configBefore);
  }
});

test("首暂停拒绝旧团队代际、错误负责人，不创建 runtime-control 记录", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { deps, calls } = makeDeps({ lifecycleState });
  for (const identity of [
    { ...IDENTITY, incarnationId: "stale-generation" },
    { ...IDENTITY, leadSessionId: "stale-lead" },
  ]) await assert.rejects(
    () => pauseTeamRuntime(DIR_NAME, dirFor, deps, identity),
    (err) => err instanceof RuntimeControlError && err.status === 409,
  );
  assert.deepEqual(calls, []);
  await assert.rejects(readFile(join(dir, "runtime-control.json")), { code: "ENOENT" });
});

test("parked 回执不等于停止：仍运行或旧代数均 partial", async (t) => {
  const { lifecycleState } = await setupTeam(t, {
    lifecycle: { impl: { name: "impl", sessionId: "sess-impl", status: "running", generation: 5 } },
  });
  const { deps } = makeDeps({ lifecycleState });
  const release = deps.release;
  deps.release = async (name, member) => member === "impl"
    ? { ...lifecycleState.impl, status: "parked" } : release(name, member);
  deps.probeRunning = async (session) => session === "sess-qa";
  const view = await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  assert.equal(view.status, "partial");
  assert.match(view.memberErrors["sess-impl"], /代数/);
  assert.match(view.memberErrors["sess-qa"], /仍在运行/);
});

test("复活回执无对应活动会话不算 started，保留 partial", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState });
  await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  deps.probeAlive = async (session) => session !== "sess-qa";
  const view = await resumeTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY, "req");
  assert.equal(view.status, "partial");
  assert.match(view.memberErrors["sess-qa"], /未获会话/);
  const record = JSON.parse(await readFile(join(dir, "runtime-control.json"), "utf8"));
  assert.deepEqual(record.resume.startedSessionIds, ["sess-impl"]);
});

test("成员模型修改：拒绝旧 revision 与仍运行会话", async (t) => {
  const { dir, lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState });
  await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY);
  const config = await readFile(join(dir, "config.json"), "utf8");
  const edit = (expectedRevision) => updateMemberRuntime(DIR_NAME, dirFor, deps, IDENTITY, {
    agentId: "m-impl", providerId: "p", modelId: "new", expectedRevision,
  });
  await assert.rejects(() => edit(1), /版本已变化/);
  deps.probeRunning = async () => true;
  await assert.rejects(() => edit(2), /仍在运行/);
  assert.equal(await readFile(join(dir, "config.json"), "utf8"), config);
});

test("暂停包含生命周期独有成员但绝不复活已脱离名册的对象", async (t) => {
  const { lifecycleState } = await setupTeam(t, {
    lifecycle: { orphan: { name: "orphan", sessionId: "sess-orphan", status: "running", generation: 2 } },
  });
  const { deps, calls } = makeDeps({ lifecycleState });
  assert.equal((await pauseTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY)).status, "paused");
  assert.ok(calls.some((call) => call.kind === "release" && call.memberName === "orphan"));
  assert.equal((await resumeTeamRuntime(DIR_NAME, dirFor, deps, IDENTITY, "req")).status, "running");
  assert.ok(!calls.some((call) => call.kind === "ensureLive" && call.memberName === "orphan"));
});

test("scoped pause verifies exact lead and revision before any effect", async (t) => {
  const { lifecycleState } = await setupTeam(t,{lifecycle:{impl:{name:"impl",status:"running",sessionId:"sess-impl",generation:1}}});
  const { deps,calls }=makeDeps({lifecycleState});
  deps.assertPauseScope=async()=>{};
  deps.probeAlive=async id=>id==="sess-impl";
  deps.abortLead=async(id,verify)=>{await verify();calls.push({kind:"abort",id});return "stopped";};
  await assert.rejects(pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:2}),/版本已变化/);
  await assert.rejects(pauseTeamRuntime(DIR_NAME,dirFor,deps,{...IDENTITY,leadSessionId:"unrelated-chat"},{abortLead:true,expectedRevision:1}));
  assert.deepEqual(calls,[]);
  const result=await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1});
  assert.equal(result.status,"paused");
  assert.deepEqual(calls[0],{kind:"abort",id:"sess-lead"});
  assert.equal(calls.filter(call=>call.kind==="abort").length,1);
});

test("unconfirmed scoped lead stop never releases workers", async(t)=>{
  const { lifecycleState }=await setupTeam(t,{lifecycle:{impl:{name:"impl",status:"running",sessionId:"sess-impl",generation:1}}});
  const {deps,calls}=makeDeps({lifecycleState});
  deps.assertPauseScope=async()=>{};
  deps.abortLead=async()=> "unknown";
  const result=await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1});
  assert.equal(result.status,"partial");
  assert.deepEqual(calls,[]);
  assert.match(result.error,/未确认/);
});

test("replacement during scoped lead abort preserves closed old evidence, never commits final pause",async(t)=>{
  const {dir,lifecycleState}=await setupTeam(t,{lifecycle:{impl:{name:"impl",status:"running",sessionId:"sess-impl",generation:1}}});
  const {deps,calls}=makeDeps({lifecycleState});
  deps.assertPauseScope=async()=>{};
  deps.abortLead=async()=>{await writeFile(join(dir,"plan.json"),JSON.stringify({...PLAN,incarnationId:"replacement"}));return "stopped";};
  await assert.rejects(pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1}));
  assert.deepEqual(calls,[]);
  const persisted=JSON.parse(await readFile(join(dir,"runtime-control.json"),"utf8"));
  assert.equal(persisted.status,"partial");assert.equal(persisted.incarnationId,"inc-1");assert.equal(persisted.revision,2);
});

test("partial pause cannot be resumed, even by legacy client; retry pause remains explicit",async t=>{
  const {dir,lifecycleState}=await setupTeam(t);
  const {deps,calls}=makeDeps({lifecycleState});
  deps.assertPauseScope=async()=>{};
  deps.abortLead=async()=> "unknown";
  const partial=await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1});
  assert.equal(partial.status,"partial");
  assert.equal(partial.partialOperation,"pause");
  assert.equal(partial.resumeBlocked,true);
  const before=await readFile(join(dir,"runtime-control.json"),"utf8");
  await assert.rejects(resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"legacy"),/暂停尚未确认/);
  await assert.rejects(resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"scoped",{expectedRevision:2}),/暂停尚未确认/);
  assert.deepEqual(calls,[]);
  assert.equal(await readFile(join(dir,"runtime-control.json"),"utf8"),before);
});

test("scoped resume pins revision, request identity and exact member generation before revival",async t=>{
  const {dir,lifecycleState}=await setupTeam(t,{lifecycle:{
    impl:{name:"impl",status:"running",sessionId:"sess-impl",generation:1},
    qa:{name:"qa",status:"running",sessionId:"sess-qa",generation:1}
  }});
  const {deps,calls}=makeDeps({lifecycleState});
  await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY);
  calls.length=0;
  deps.assertPauseScope=async()=>{};
  const ensureLive=deps.ensureLive;
  deps.ensureLive=async(raw,name,scope)=>{
    assert.equal(scope.expectedSessionId,lifecycleState[name].sessionId);
    assert.equal(scope.expectedGeneration,lifecycleState[name].generation);
    await scope.assertCurrent(lifecycleState[name]);
    const result=await ensureLive(raw,name);
    await scope.assertCurrent(lifecycleState[name]);
    return result;
  };
  await assert.rejects(resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"old",{expectedRevision:1}),/版本/);
  assert.deepEqual(calls,[]);
  const resumed=await resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"exact-request",{expectedRevision:2});
  assert.equal(resumed.status,"running");
  assert.equal(resumed.resumeRequestId,"exact-request");
  assert.equal(resumed.resumeBlocked,false);
  assert.equal(calls.filter(c=>c.kind==="ensureLive").length,2);
  const before=await readFile(join(dir,"runtime-control.json"),"utf8");
  await assert.rejects(resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"exact-request",{expectedRevision:2}));
  assert.equal(await readFile(join(dir,"runtime-control.json"),"utf8"),before);
});

test("partial resume is distinct from partial pause and may be explicitly reviewed",async t=>{
  const {lifecycleState}=await setupTeam(t);
  const {deps}=makeDeps({lifecycleState,ensureLiveOutcome:{qa:{throws:"host unavailable"}}});
  await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY);
  const result=await resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"one");
  assert.equal(result.status,"partial");
  assert.equal(result.partialOperation,"resume");
  assert.equal(result.resumeBlocked,false);
  assert.equal(result.resumeRequestId,"one");
  const recovered=await resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"two");
  assert.equal(recovered.status,"running");
});

test("scoped pause cannot report paused if a new member appears during stop",async t=>{
  const {dir,lifecycleState}=await setupTeam(t,{lifecycle:{impl:{name:"impl",status:"running",sessionId:"sess-impl",generation:1}}});
  const {deps}=makeDeps({lifecycleState});
  deps.assertPauseScope=async()=>{};
  deps.abortLead=async()=> "stopped";
  deps.probeAlive=async id=>id==="sess-impl";
  const release=deps.release;
  deps.release=async(raw,name,expected)=>{
    const result=await release(raw,name,expected);
    await writeFile(join(dir,"config.json"),JSON.stringify({...CONFIG,members:[...CONFIG.members,{agentId:"new",name:"new-worker",sessionId:"new-session",joinedAt:2,cwd:"D:/p"}]}));
    lifecycleState["new-worker"]={name:"new-worker",status:"running",sessionId:"new-session",generation:1};
    return result;
  };
  const result=await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1});
  assert.equal(result.status,"partial");
  assert.equal(result.resumeBlocked,true);
  assert.ok(result.memberErrors["new-session"]);
  assert.ok(result.memberErrors["team-roster"]);
});

test("persisted paused view is downgraded if member or lead reactivates, scoped resume denied",async t=>{
  const {lifecycleState}=await setupTeam(t);
  const {deps,calls}=makeDeps({lifecycleState});
  await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY);
  lifecycleState.impl={...lifecycleState.impl,status:"running",generation:3};
  deps.probeRunning=async id=>id==="sess-lead";
  const view=await readRuntimeControlView(DIR_NAME,dirFor,deps);
  assert.equal(view.status,"partial");
  assert.equal(view.partialOperation,"pause");
  assert.equal(view.resumeBlocked,true);
  assert.ok(view.memberErrors["sess-impl"]);
  assert.ok(view.memberErrors["sess-lead"]);
  calls.length=0;
  deps.assertPauseScope=async()=>{};
  await assert.rejects(resumeTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,"stale",{expectedRevision:2}),/不一致/);
  assert.deepEqual(calls,[]);
  // An explicit new scoped pause is possible when the previously recorded stop is contradicted.
  deps.abortLead=async()=>{deps.probeRunning=async()=>false;return "stopped";};
  const repaired=await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:2});
  assert.equal(repaired.status,"paused");
  assert.equal(repaired.revision,4);
});

test("scoped stop closes persisted admission before abort or worker release, remains partial after interruption",async t=>{
  const {dir,lifecycleState}=await setupTeam(t);
  const {deps,calls}=makeDeps({lifecycleState});
  deps.assertPauseScope=async()=>{};
  deps.abortLead=async()=>{
    const closing=JSON.parse(await readFile(join(dir,"runtime-control.json"),"utf8"));
    assert.equal(closing.status,"partial");assert.equal(closing.revision,2);assert.equal(closing.epoch,1);
    assert.equal(closing.leadSessionId,IDENTITY.leadSessionId);
    throw new Error("synthetic stop uncertain");
  };
  const result=await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1});
  assert.equal(result.status,"partial");assert.equal(result.revision,3);assert.equal(result.resumeBlocked,true);
  assert.deepEqual(calls,[]);
});

test("pause drain timeout keeps durable partial result and never claims an unresolved host effect stopped",async t=>{
  const {dir,lifecycleState}=await setupTeam(t);
  const {deps}=makeDeps({lifecycleState});
  deps.assertPauseScope=async()=>{};
  deps.abortLead=async()=> "stopped";
  const {withTeamExecutionReservation}=await jiti.import("@/lib/team-engine/teamExecutionReservations.ts");
  let release;let started;
  const begun=new Promise(resolve=>{started=resolve;});
  const effect=withTeamExecutionReservation(dir,async()=>{},()=>{started();return new Promise(resolve=>{release=resolve;});});
  await begun;
  try{
    const result=await pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1});
    assert.equal(result.status,"partial");
    assert.equal(result.resumeBlocked,true);
    assert.match(result.memberErrors["team-admission"],/在途 1/);
  }finally{release();await effect;}
});

test("a pending start discovered at the actual closing record rename prevents closure and any stop",async t=>{
  const {dir,lifecycleState}=await setupTeam(t,{lifecycle:{impl:{name:"impl",status:"running",sessionId:"sess-impl",generation:1}}});
  const {deps,calls}=makeDeps({lifecycleState});
  let injected=false;
  deps.assertPauseScope=async()=>{
    if(!injected&&(await readdir(dir)).some(name=>/^runtime-control\.json\..+\.tmp$/.test(name))){
      injected=true;
      const path=join(dir,"config.json"),config=JSON.parse(await readFile(path,"utf8"));
      // Even malformed marker on an otherwise hidden row is unknown work.
      config.members.push({scopedStartIntent:null});
      await writeFile(path,JSON.stringify(config));
    }
  };
  deps.abortLead=async id=>{calls.push({kind:"abort",id});return "stopped";};
  await assert.rejects(pauseTeamRuntime(DIR_NAME,dirFor,deps,IDENTITY,{abortLead:true,expectedRevision:1}),
    error=>error instanceof RuntimeControlError&&error.status===409);
  assert.equal(injected,true);
  await assert.rejects(readFile(join(dir,"runtime-control.json")),{code:"ENOENT"});
  assert.deepEqual(calls,[]);
  const observed=await readRuntimeControlView(DIR_NAME,dirFor,deps);
  assert.equal(observed.status,"running");
  assert.match(JSON.stringify(observed.memberErrors),/启动/);
});

test("updateMemberRuntime：运行中 plan.json 同步更新 members 与 approvedSnapshot.members (B5)", async (t) => {
  const { createHash } = await import("node:crypto");
  const { dir, lifecycleState } = await setupTeam(t);
  const { deps } = makeDeps({ lifecycleState });
  const createdAt = 1700000000000;
  const incarnationId = createHash("sha256")
    .update(JSON.stringify([RAW_NAME, "sess-lead", createdAt]))
    .digest("hex");
  const identity = { leadSessionId: "sess-lead", incarnationId };
  const config = {
    ...CONFIG,
    leadSessionId: "sess-lead",
    createdAt,
  };
  await writeFile(join(dir, "config.json"), JSON.stringify(config));
  const planId = "11111111-1111-4111-8111-111111111111";
  const members = [
    { id: "p-impl", name: "impl", agentType: "implementer", prompt: "impl", runtime: { providerId: "p1", modelId: "m1", effortLevel: "low" } },
    { id: "p-qa", name: "qa", agentType: "reviewer", prompt: "qa", runtime: { providerId: "p1", modelId: "m1" } },
  ];
  const runningPlan = {
    schemaVersion: 1,
    planId,
    teamName: RAW_NAME,
    incarnationId,
    sessionId: "sess-lead",
    state: "running",
    revision: 2,
    workDir: "D:/p",
    leaderRuntime: { providerId: "p1", modelId: "m-lead" },
    createdAt,
    updatedAt: createdAt,
    members,
    tasks: [],
    approvedSnapshot: {
      approvedAt: createdAt,
      requestId: "req-approve",
      revision: 2,
      leaderRuntime: { providerId: "p1", modelId: "m-lead" },
      members,
      tasks: [],
    },
  };
  await writeFile(join(dir, "plan.json"), JSON.stringify(runningPlan));

  await pauseTeamRuntime(DIR_NAME, dirFor, deps, identity);
  await updateMemberRuntime(DIR_NAME, dirFor, deps, identity, {
    agentId: "m-impl",
    sessionId: "sess-impl",
    providerId: "p2",
    modelId: "m2",
    effortLevel: "high",
  });
  const after = JSON.parse(await readFile(join(dir, "plan.json"), "utf8"));
  assert.equal(after.revision, 3);
  for (const list of [after.members, after.approvedSnapshot.members]) {
    const impl = list.find((m) => m.id === "p-impl");
    assert.deepEqual(impl.runtime, { providerId: "p2", modelId: "m2", effortLevel: "high" });
    assert.equal(impl.runtimeSource, "human");
    assert.deepEqual(list.find((m) => m.id === "p-qa").runtime, { providerId: "p1", modelId: "m1" });
  }

  // effortLevel 缺省时 plan.json 也一并清掉旧 effortLevel
  await updateMemberRuntime(DIR_NAME, dirFor, deps, identity, {
    agentId: "m-impl",
    providerId: "p2",
    modelId: "m3",
  });
  const after2 = JSON.parse(await readFile(join(dir, "plan.json"), "utf8"));
  assert.equal(after2.revision, 4);
  for (const list of [after2.members, after2.approvedSnapshot.members]) {
    assert.deepEqual(list.find((m) => m.id === "p-impl").runtime, { providerId: "p2", modelId: "m3" });
  }
});

