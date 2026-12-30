import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const engine = await jiti.import("./index.ts");

function makeFakePi() {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  return {
    tools,
    commands,
    handlers,
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry() {},
  };
}

function makeStubHost(overrides = {}) {
  const calls = { start: [], revive: [], stop: [], steer: [], wake: [] };
  const finishListeners = new Set();
  const host = {
    kind: "stub",
    calls,
    emitFinish(handle) {
      for (const listener of finishListeners) listener(handle);
    },
    async start(req) {
      calls.start.push(req);
      return { sessionId: `sess-${req.name}-${calls.start.length}`, sessionFile: `/tmp/${req.name}.jsonl`, status: "running" };
    },
    async revive(req) {
      calls.revive.push(req);
      return { sessionId: req.sessionId, sessionFile: req.sessionFile, status: "running", resumed: true };
    },
    async get() {
      return null;
    },
    async steer(sessionId, msg) {
      calls.steer.push({ sessionId, msg });
    },
    async stop(sessionId) {
      calls.stop.push(sessionId);
    },
    async wake(payload) {
      calls.wake.push(payload);
      return true;
    },
    onFinish(listener) {
      finishListeners.add(listener);
      return () => finishListeners.delete(listener);
    },
    ...overrides,
  };
  return host;
}

async function setupEnv(t) {
  const root = await mkdtemp(join(tmpdir(), `pi-team-engine-${process.pid}-`));
  const prevDir = process.env.PI_TEAM_DIR;
  const prevTtl = process.env.PI_TEAM_IDLE_TTL_MS;
  const prevMaxMembers = process.env.PI_TEAM_MAX_MEMBERS;
  const prevMaxGlobal = process.env.PI_TEAM_MAX_GLOBAL_WORKERS;
  const prevBreaker = process.env.PI_TEAM_CIRCUIT_BREAKER_THRESHOLD;
  process.env.PI_TEAM_DIR = root;
  process.env.PI_TEAM_IDLE_TTL_MS = "0";
  process.env.PI_TEAM_CIRCUIT_BREAKER_THRESHOLD = "3";
  t.after(async () => {
    if (prevDir === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = prevDir;
    if (prevTtl === undefined) delete process.env.PI_TEAM_IDLE_TTL_MS;
    else process.env.PI_TEAM_IDLE_TTL_MS = prevTtl;
    if (prevMaxMembers === undefined) delete process.env.PI_TEAM_MAX_MEMBERS;
    else process.env.PI_TEAM_MAX_MEMBERS = prevMaxMembers;
    if (prevMaxGlobal === undefined) delete process.env.PI_TEAM_MAX_GLOBAL_WORKERS;
    else process.env.PI_TEAM_MAX_GLOBAL_WORKERS = prevMaxGlobal;
    if (prevBreaker === undefined) delete process.env.PI_TEAM_CIRCUIT_BREAKER_THRESHOLD;
    else process.env.PI_TEAM_CIRCUIT_BREAKER_THRESHOLD = prevBreaker;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return root;
}

test("A1 & A5: hasLifecycle/peekLifecycle have zero side effect; release reports stopError & strictStop; dropLifecycle/dropBus", async (t) => {
  await setupEnv(t);
  const name = `probe-${Date.now()}`;
  assert.equal(engine.hasLifecycle(name), false);
  assert.equal(engine.peekLifecycle(name), undefined);
  assert.equal(engine.hasLifecycle(name), false);
  assert.equal(engine.hasBus(name), false);

  const host = makeStubHost({
    async stop() {
      throw new Error("boom hardware failure");
    },
  });
  const lc = engine.getLifecycle(name, host);
  t.after(() => {
    engine.dropLifecycle(name);
    engine.dropBus(name);
  });
  assert.equal(engine.hasLifecycle(name), true);
  await lc.adopt("alice", { sessionId: "s-alice", status: "running" });

  const res = await lc.release("alice", { tombstone: false });
  assert.match(res.stopError ?? "", /boom hardware failure/);
  assert.match(res.lastError ?? "", /boom hardware failure/);

  await assert.rejects(
    () => lc.release("alice", { tombstone: false, strictStop: true }),
    /boom hardware failure/,
  );

  assert.equal(engine.dropLifecycle(name), true);
  assert.equal(engine.hasLifecycle(name), false);
  assert.equal(engine.dropLifecycle(name), false);
});

test("circuit breaker opens after 3 consecutive failures and blocks auto-wake until resetCircuit", async (t) => {
  await setupEnv(t);
  const name = `cb-${Date.now()}`;
  await engine.writeTeamFileAsync(name,{name,createdAt:Date.now(),leadAgentId:"lead",leadSessionId:"lead",members:[{agentId:"worker",name:"worker",sessionId:"s-w",joinedAt:Date.now(),cwd:"/tmp"}]});
  const host = makeStubHost();
  const lc = engine.getLifecycle(name, host);
  t.after(() => {
    engine.dropLifecycle(name);
    engine.dropBus(name);
  });

  await lc.adopt("worker", { sessionId: "s-w", sessionFile: "/tmp/w.jsonl", status: "running" });
  await lc.onRunFinished("worker", { sessionId: "s-w", status: "failed", error: "err1" });
  assert.ok(!(await lc.get("worker")).circuitBroken);
  await lc.onRunFinished("worker", { sessionId: "s-w", status: "failed", error: "err2" });
  assert.ok(!(await lc.get("worker")).circuitBroken);
  await lc.onRunFinished("worker", { sessionId: "s-w", status: "failed", error: "err3" });

  const broken = await lc.get("worker");
  assert.equal(broken.circuitBroken, true);
  assert.equal(broken.consecutiveFailures, 3);

  await assert.rejects(() => lc.ensureLive("worker"), /circuit|熔断/i);

  const revived = await lc.ensureLive("worker", { resetCircuit: true });
  assert.ok(!revived.circuitBroken);
  assert.equal(revived.consecutiveFailures, 0);
});

test("A9 & @idle: revive wakes immediately; @idle skips lead and circuit-broken members", async (t) => {
  await setupEnv(t);
  const name = `bus-${Date.now()}`;
  await engine.writeTeamFileAsync(name, {
    name,
    createdAt: Date.now(),
    leadAgentId: "team-lead",
    members: [
      { agentId: "team-lead", name: "team-lead", joinedAt: Date.now(), cwd: "/tmp" },
      { agentId: "a", name: "alice", joinedAt: Date.now(), cwd: "/tmp" },
      { agentId: "b", name: "bob", joinedAt: Date.now(), cwd: "/tmp" },
    ],
  });
  const host = makeStubHost();
  const lc = engine.getLifecycle(name, host);
  await lc.adopt("alice", { sessionId: "s-alice", sessionFile: "/tmp/a.jsonl" });
  await lc.park("alice");
  await lc.adopt("bob", { sessionId: "s-bob", sessionFile: "/tmp/b.jsonl" });
  await lc.onRunFinished("bob", { sessionId: "s-bob", status: "failed", error: "1" });
  await lc.onRunFinished("bob", { sessionId: "s-bob", status: "failed", error: "2" });
  await lc.onRunFinished("bob", { sessionId: "s-bob", status: "failed", error: "3" });

  const bus = engine.getBus(name, {
    host: () => host,
    lifecycle: () => lc,
    teamName: () => name,
    self: () => "human",
    members: () => engine.readMergedMemberNames(name),
  });
  t.after(() => {
    engine.dropLifecycle(name);
    engine.dropBus(name);
  });

  // @idle should only target alice (bob is circuitBroken, team-lead is skipped)
  const receipt = await bus.send({ from: "human", to: "@idle", body: "Please check tickets", summary: "ping idle" });
  assert.ok(receipt.targets);
  assert.deepEqual(receipt.targets.map((x) => x.to), ["alice"]);
  assert.equal(host.calls.revive.length, 1);
  assert.equal(host.calls.wake.length >= 1, true, "A9: revive must immediately deliver/wake triggering message");
});

test("A3, A4, A6, B1, evidence-based team_accept", async (t) => {
  await setupEnv(t);
  const pi = makeFakePi();
  const host = makeStubHost();
  const sessionInfo = { sessionId: "real-lead-sess", providerId: "openai", modelId: "gpt-4.1", cwd: "/tmp" };
  engine.createPiTeamExtension(pi, host, { getSessionInfo: () => sessionInfo });

  // Create team with spawn=true and 1 member
  const teamCreate = pi.tools.get("team_create");
  assert.ok(teamCreate);
  const teamName = "alpha-team";
  await teamCreate.execute("call-1", {
    team_name: teamName,
    description: "Alpha Test Team",
    spawn: true,
    members: [{ name: "worker1", agent_type: "worker", prompt: "do work", isolation: "worktree" }],
  });
  t.after(() => {
    engine.dropLifecycle(teamName);
    engine.dropBus(teamName);
  });

  // B1: config.json recorded real leadSessionId from getSessionInfo
  const teamFile = await engine.readTeamFileAsync(teamName);
  assert.equal(teamFile.leadSessionId, "real-lead-sess");
  assert.equal(host.calls.start[0].isolation, "worktree");

  // Evidence-based team_accept: rejects pass with non-zero exit_code
  const teamAccept = pi.tools.get("team_accept");
  const rejected = await teamAccept.execute("call-2", {
    team_name: teamName,
    member: "worker1",
    verdict: "pass",
    evidence: [{ command: "npm test", exit_code: 1, output_tail: "1 failed" }],
  });
  assert.equal(rejected.isError, true);

  // A successful check alone cannot turn an unknown host outcome into pass.
  const unknown = await teamAccept.execute("unknown", {
    team_name: teamName, member: "worker1", verdict: "pass",
    evidence: [{ command: "fixture", exit_code: 0 }],
  });
  assert.equal(unknown.isError, true);
  await assert.rejects(readFile(join(engine.getTeamDir(teamName), "accepted.jsonl")), { code: "ENOENT" });

  // Supply a genuine, matching terminal legacy host receipt.
  const member = await engine.peekLifecycle(teamName).get("worker1");
  const receipt = { sessionId: member.sessionId, sessionFile: member.sessionFile, status: "completed", result: "fixture output" };
  host.get = async () => receipt;
  // Passing evidence succeeds
  const accepted = await teamAccept.execute("call-3", {
    team_name: teamName,
    member: "worker1",
    verdict: "pass",
    summary: "done",
    evidence: [{ command: "npm test", exit_code: 0, output_tail: "all green" }],
  });
  assert.notEqual(accepted.isError, true);

  // A4: team_cancel calls host.stop ONCE
  const beforeStops = host.calls.stop.length;
  const teamCancel = pi.tools.get("team_cancel");
  await teamCancel.execute("call-4", { team_name: teamName, member: "worker1", reason: "done" });
  assert.equal(host.calls.stop.length - beforeStops, 1);

  // A6: team_stop is registered and works for lead
  const teamStop = pi.tools.get("team_stop");
  assert.ok(teamStop);
  const stopRes = await teamStop.execute("call-5", { team_name: teamName });
  assert.notEqual(stopRes.isError, true);

  // A3: team_delete cleans up instances and team dir
  const teamDelete = pi.tools.get("team_delete");
  const delRes = await teamDelete.execute("call-6", { team_name: teamName });
  assert.notEqual(delRes.isError, true);
  assert.equal(engine.hasLifecycle(teamName), false);
  assert.equal(engine.hasBus(teamName), false);
});

test("review-mode approval requires durable proof for exact version and lead, then launches once", async (t) => {
  await setupEnv(t);
  const previous = process.env.PI_TEAM_PLAN_APPROVAL;
  process.env.PI_TEAM_PLAN_APPROVAL = "review";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_TEAM_PLAN_APPROVAL;
    else process.env.PI_TEAM_PLAN_APPROVAL = previous;
  });
  const pi = makeFakePi();
  const host = makeStubHost();
  const lead = { sessionId: "approved-lead", providerId: "openai", modelId: "gpt-4.1", cwd: "/tmp" };
  engine.createPiTeamExtension(pi, host, { getSessionInfo: () => lead });
  const teamName = "review-team";
  t.after(() => { engine.dropLifecycle(teamName); engine.dropBus(teamName); });
  assert.notEqual((await pi.tools.get("team_create").execute("create", {
    team_name: teamName, description: "test", spawn: false,
    members: [{ name: "worker", agent_type: "worker", prompt: "do work" }],
  })).isError, true);
  const tool = pi.tools.get("team_plan");
  const call = (operation, extra = {}) => tool.execute("id", { operation, team_name: teamName, ...extra });
  const proposal = {
    members: [{ id: "m1", name: "worker", agent_type: "worker", prompt: "do work", provider_id: "openai", model_id: "gpt-4.1", isolation: "worktree" }],
    tasks: [{ id: "t1", subject: "build", owner_id: "m1" }],
  };
  assert.notEqual((await call("submit", { plan: proposal })).isError, true);
  const plan = await engine.readTeamPlan(teamName);
  const { admitApproval } = await jiti.import("../agent-teams-plan-approval.ts");
  const id = { planId: plan.planId, sessionId: plan.sessionId, incarnationId: plan.incarnationId, expectedRevision: plan.revision };
  const requestId = `desktop-approve-${plan.planId}-r${plan.revision}`;
  assert.equal((await call("approve", { request_id: "model-generated" })).isError, true);
  assert.equal((await call("approve", { request_id: requestId })).isError, true);
  const proof = await admitApproval(teamName, id, lead.sessionId, requestId);
  assert.equal(proof.admitted, true);
  lead.sessionId = "other-session";
  assert.equal((await call("approve", { request_id: requestId })).isError, true);
  lead.sessionId = "approved-lead";
  const approved = await call("approve", { request_id: requestId });
  assert.notEqual(approved.isError, true);
  assert.equal((await engine.readTeamPlan(teamName)).approvedSnapshot.requestId, requestId);
  assert.notEqual((await call("launch")).isError, true);
  assert.equal(host.calls.start.length, 1);
  assert.equal(host.calls.start[0].isolation, "worktree");
  assert.notEqual((await call("launch")).isError, true);
  assert.equal(host.calls.start.length, 1);
});

test("explicit auto mode preserves autonomous engine approval", async (t) => {
  await setupEnv(t);
  const previous = process.env.PI_TEAM_PLAN_APPROVAL;
  process.env.PI_TEAM_PLAN_APPROVAL = "auto";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_TEAM_PLAN_APPROVAL;
    else process.env.PI_TEAM_PLAN_APPROVAL = previous;
  });
  const pi = makeFakePi(), host = makeStubHost();
  engine.createPiTeamExtension(pi, host, { getSessionInfo: () => ({ sessionId: "auto-lead", providerId: "openai", modelId: "gpt-4.1", cwd: "/tmp" }) });
  const teamName = "auto-team";
  t.after(() => { engine.dropLifecycle(teamName); engine.dropBus(teamName); });
  assert.notEqual((await pi.tools.get("team_create").execute("create", {
    team_name: teamName, description: "test", spawn: false,
    members: [{ name: "worker", agent_type: "worker", prompt: "work" }],
  })).isError, true);
  const tool = pi.tools.get("team_plan");
  const call = (operation, extra = {}) => tool.execute("id", { operation, team_name: teamName, ...extra });
  const proposal = {
    members: [{ id: "m1", name: "worker", agent_type: "worker", prompt: "work", provider_id: "openai", model_id: "gpt-4.1" }],
    tasks: [{ id: "t1", subject: "build", owner_id: "m1" }],
  };
  assert.notEqual((await call("submit", { plan: proposal })).isError, true);
  assert.notEqual((await call("approve", { request_id: "auto-approved" })).isError, true);
  assert.notEqual((await call("launch")).isError, true);
  assert.equal(host.calls.start.length, 1);
});

test("scoped completion snapshots are serialized and never confirmed in memory on a failed atomic write", async (t) => {
  await setupEnv(t);
  const team = "receipt-persistence";
  t.after(() => engine.dropLifecycle(team));
  const lifecycle = engine.getLifecycle(team, makeStubHost());
  const handles = [
    {sessionId:"session-a", executionId:"00000000-0000-4000-8000-000000000001", status:"completed", result:"alpha"},
    {sessionId:"session-b", executionId:"00000000-0000-4000-8000-000000000002", status:"failed", error:"beta"},
    {sessionId:"session-c", executionId:"00000000-0000-4000-8000-000000000003", status:"completed", result:"gamma"},
  ];
  const [a,b,c] = await Promise.all(handles.map((handle,index)=>lifecycle.adopt(String(index),handle)));
  await Promise.all([lifecycle.onRunFinished("0",handles[0],a.generation),lifecycle.onRunFinished("1",handles[1],b.generation)]);
  const path=join(engine.getTeamDir(team),"lifecycle.json");
  const file=JSON.parse(await readFile(path,"utf8"));
  assert.equal(file.members["0"].completionReceipt.status,"completed");
  assert.equal(file.members["1"].completionReceipt.status,"failed");
  assert.equal(file.members["2"].completionReceipt,undefined);
  assert.equal(await lifecycle.onRunFinished("1",{...handles[1]},b.generation+1),undefined);
  assert.equal((await lifecycle.get("1")).consecutiveFailures,1);
  // An incompatible destination fails rename on POSIX and Windows. The
  // actual scoped result is not made visible in memory while the write fails.
  await rm(path);
  await mkdir(path);
  await assert.rejects(lifecycle.onRunFinished("2",handles[2],c.generation));
  assert.equal((await lifecycle.get("2")).generation,c.generation);
  assert.equal((await lifecycle.get("2")).completionReceipt,undefined);
});

test("registered team_wait tool uses actual caller session and returns retained replies one at a time",async t=>{
  const root=await setupEnv(t),pi=makeFakePi(),host=makeStubHost(),teamName="tool-wait-evidence";
  const mailbox=await jiti.import("./teammateMailbox.ts");
  engine.createPiTeamExtension(pi,host,{getSessionInfo:()=>({sessionId:"lead-current",providerId:"fixture",modelId:"fixture",cwd:root})});
  await engine.writeTeamFileAsync(teamName,{name:teamName,createdAt:1,leadAgentId:"lead",leadSessionId:"lead-current",members:[
    {name:"team-lead",agentId:"lead",sessionId:"lead-current",joinedAt:1,cwd:root},
    {name:"worker",agentId:"worker-id",sessionId:"worker-session",joinedAt:1,cwd:root},
  ]});
  t.after(()=>{engine.dropLifecycle(teamName);engine.dropBus(teamName);});
  for(const text of ["receipt one","receipt two"])assert.equal(await mailbox.writeToMailbox("team-lead",{from:"worker",text,timestamp:new Date().toISOString()},teamName),true);
  const wait=pi.tools.get("team_wait");assert.ok(wait);
  const invoke=sessionId=>wait.execute("fixture-wait",{team_name:teamName,recipient:"worker",timeout_ms:100},undefined,undefined,{sessionId});
  assert.equal((await invoke("lead-retired")).isError,true);
  assert.equal((await mailbox.readUnreadMessages("team-lead",teamName)).length,2);
  const first=await invoke("lead-current");assert.notEqual(first.isError,true);assert.match(first.content[0].text,/receipt one/);
  assert.equal((await mailbox.readUnreadMessages("team-lead",teamName)).length,1);
  const second=await invoke("lead-current");assert.notEqual(second.isError,true);assert.match(second.content[0].text,/receipt two/);
  assert.equal((await mailbox.readUnreadMessages("team-lead",teamName)).length,0);
  assert.deepEqual(host.calls.wake,[]);
});

test("team_accept cannot attach an old result to a replacement or an unconfirmed tracked execution", async (t) => {
  const root = await setupEnv(t);
  const name = "acceptance-replacement";
  const pi = makeFakePi();
  const host = makeStubHost();
  engine.createPiTeamExtension(pi, host, { getSessionInfo: () => ({sessionId:"lead",providerId:"faux",modelId:"faux",cwd:root}) });
  await engine.writeTeamFileAsync(name, {
    name, createdAt:Date.now(), leadAgentId:"team-lead", leadSessionId:"lead",
    members:[{agentId:"alice",name:"alice",agentType:"worker",joinedAt:Date.now(),cwd:root}],
  });
  const lc = engine.getLifecycle(name, host);
  t.after(() => { engine.dropLifecycle(name); engine.dropBus(name); });
  const old = {sessionId:"old",sessionFile:join(root,"old.jsonl")};
  await lc.adopt("alice", old);
  const ledger = join(engine.getTeamDir(name), "accepted.jsonl");
  const execute = () => pi.tools.get("team_accept").execute("accept", {
    team_name:name,member:"alice",verdict:"pass",evidence:[{command:"fixture",exit_code:0}],
  });
  host.get = async () => {
    await lc.adopt("alice", {sessionId:"new",sessionFile:join(root,"new.jsonl")});
    return {...old,status:"completed",result:"old"};
  };
  assert.equal((await execute()).isError,true);
  await assert.rejects(readFile(ledger), {code:"ENOENT"});

  const executionId = "6e73c0a4-9b95-4f4b-9ba5-dce7a30955ea";
  const current = {sessionId:"current",sessionFile:join(root,"current.jsonl"),executionId};
  await lc.adopt("alice",current);
  host.get = async () => ({...current,status:"completed",result:"host-only"});
  assert.equal((await execute()).isError,true, "host hint alone cannot confirm tracked completion");
  await assert.rejects(readFile(ledger), {code:"ENOENT"});
  const entry = await lc.get("alice");
  await lc.onRunFinished("alice",{...current,status:"completed",result:"recorded"},entry.generation);
  host.get = async () => ({...current,status:"completed",result:"wrong digest"});
  assert.notEqual((await execute()).isError,true);
  const [accepted] = (await readFile(ledger,"utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(accepted.executionId,executionId);
  assert.equal(accepted.result,undefined,"never copy a result not matched by the durable digest");
  assert.equal(accepted.verdict,"pass");
});

test("only the exact current team lead can record acceptance, including a resolved desktop legacy lead", async (t) => {
  const root = await setupEnv(t);
  const name = "accept-authority";
  const host = makeStubHost();
  const member = {sessionId:"worker-session",sessionFile:join(root,"worker.jsonl"),status:"completed",result:"output"};
  host.get = async () => member;
  const config = {
    name, createdAt:Date.now(), leadAgentId:"team-lead", leadSessionId:"real-lead",
    members:[{agentId:"alice",name:"alice",agentType:"worker",joinedAt:Date.now(),cwd:root}],
  };
  await engine.writeTeamFileAsync(name,config);
  const lc = engine.getLifecycle(name,host);
  await lc.adopt("alice",member);
  t.after(() => {engine.dropLifecycle(name);engine.dropBus(name);});
  const {createTeamRuntime,registerTeamTools} = await jiti.import("./teamTools.ts");
  const {asCompatApi} = await jiti.import("./compat.ts");
  const capture = (agentName,sessionId,teamName) => {
    const pi = makeFakePi();
    const runtime = createTeamRuntime(host,{agentName,teamName},{getSessionInfo:()=>({sessionId,cwd:root})});
    registerTeamTools(asCompatApi(pi),runtime);
    t.after(() => runtime.dispose());
    return () => pi.tools.get("team_accept").execute("review",{
      team_name:name,member:"alice",verdict:"pass",evidence:[{command:"fixture",exit_code:0}],
    });
  };
  const ledger=join(engine.getTeamDir(name),"accepted.jsonl");
  assert.equal((await capture("alice","worker-session",name)()).isError,true);
  assert.equal((await capture("team-lead","other-lead")()).isError,true);
  assert.equal((await capture("team-lead","real-lead","other-team")()).isError,true);
  await assert.rejects(readFile(ledger),{code:"ENOENT"});
  const lead = capture("team-lead","real-lead");
  assert.notEqual((await lead()).isError,true);
  const [row] = (await readFile(ledger,"utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(row.reviewerSessionId,"real-lead");
  // Replaced lead while the original request waits for host evidence.
  host.get=async()=>{await engine.writeTeamFileAsync(name,{...config,leadSessionId:"replacement-lead"});return member;};
  assert.equal((await lead()).isError,true);
  assert.equal((await readFile(ledger,"utf8")).trim().split("\n").length,1);

  await engine.writeTeamFileAsync(name,{...config,leadSessionId:"unknown-session"});
  host.get=async()=>member;
  assert.equal((await lead()).isError,true,"ambiguous owner never authorized on its own");
  const {writeFile}=await import("node:fs/promises");
  await writeFile(join(engine.getTeamDir(name),"desktop-lead.json"),JSON.stringify({leadSessionId:"real-lead"}));
  assert.equal((await lead()).isError,true,"stale binding cannot silently accept a new recorded incarnation");
  engine.dropLifecycle(name);engine.dropBus(name);
  assert.notEqual((await capture("team-lead","real-lead")()).isError,true,"a real desktop owner marker remains supported after reopening current registration");
  assert.equal((await readFile(ledger,"utf8")).trim().split("\n").length,2);
});

test("ticket tool preserves exact owner progress, lead controls and notes/ACK but denies stale or foreign callers", async (t) => {
  const root = await setupEnv(t);
  const name = "ticket-authority";
  const host = makeStubHost();
  await engine.writeTeamFileAsync(name, {
    name,createdAt:Date.now(),leadAgentId:"team-lead",leadSessionId:"lead",
    members:["team-lead","alice","bob"].map(n=>({agentId:n,name:n,joinedAt:Date.now(),cwd:root})),
  });
  const lc = engine.getLifecycle(name,host);
  await lc.adopt("alice",{sessionId:"alice-session"});
  await lc.adopt("bob",{sessionId:"bob-session"});
  t.after(()=>{engine.dropLifecycle(name);engine.dropBus(name);});
  const {createTeamRuntime,registerTeamTools} = await jiti.import("./teamTools.ts");
  const {asCompatApi} = await jiti.import("./compat.ts");
  const store = await jiti.import("./teamTickets.ts");
  const captured = (agentName,sessionId,teamName,onCaller=()=>{}) => {
    const pi=makeFakePi();
    const runtime=createTeamRuntime(host,{agentName,teamName},{getSessionInfo:()=>{onCaller();return {sessionId,cwd:root};}});
    registerTeamTools(asCompatApi(pi),runtime);
    t.after(()=>runtime.dispose());
    return params=>pi.tools.get("team_ticket").execute("ticket",{team_name:name,...params});
  };
  const lead=captured("team-lead","lead");
  const alice=captured("alice","alice-session",name);
  const bob=captured("bob","bob-session",name);
  const foreign=captured("team-lead","other");
  const success = result=>assert.notEqual(result.isError,true,JSON.stringify(result));
  success(await lead({operation:"create",subject:"assigned",assignees:["bob"]}));
  const [assigned]=await engine.listTickets(name);
  const revision=await engine.readTicketsRevision(name);
  const forged={operation:"progress",ticket_id:assigned.id,assignment_id:assigned.assignments[0].id,status:"ended",outcome:"completed"};
  for(const [tool,params] of [
    [alice,forged], [foreign,forged],
    [alice,{operation:"claim",ticket_id:assigned.id,assignee:"bob"}],
    [alice,{operation:"assign",ticket_id:assigned.id,assignee:"alice"}],
    [alice,{operation:"end",ticket_id:assigned.id}],
    [alice,{operation:"create",subject:"forged",assignees:["bob"]}],
  ]) assert.equal((await tool(params)).isError,true,JSON.stringify(params));
  assert.equal(await engine.readTicketsRevision(name),revision);
  assert.deepEqual(await engine.readTicket(name,assigned.id),assigned);
  success(await bob({...forged,status:"running",outcome:undefined}));
  success(await lead({operation:"progress",ticket_id:assigned.id,assignment_id:assigned.assignments[0].id,status:"ended",outcome:"completed"}));
  success(await lead({operation:"end",ticket_id:assigned.id}));
  success(await alice({operation:"create",subject:"own"}));
  const own=(await engine.listTickets(name)).find(ticket=>ticket.subject==="own");
  success(await alice({operation:"claim",ticket_id:own.id}));
  const claimed=await engine.readTicket(name,own.id);
  success(await alice({operation:"post",ticket_id:own.id,text:"fixture note"}));
  success(await alice({operation:"ack",message_id:"fixture-msg"}));
  assert.equal((await store.readReceipts(name))[0].reader,"alice");

  // Real list lock held across the actor's admitted scope. A same-name
  // replacement arrives before the blocked original operation can commit.
  const locked=Promise.withResolvers(),release=Promise.withResolvers();
  const held=store.withTicketsListLock(name,async()=>{locked.resolve();await release.promise;});
  await locked.promise;
  const admitted=Promise.withResolvers();let reads=0;
  const old=captured("alice","alice-session",name,()=>{if(++reads===2)admitted.resolve();});
  const pending=old({operation:"progress",ticket_id:own.id,assignment_id:claimed.assignments[0].id,status:"ended",outcome:"completed"});
  await admitted.promise;
  await lc.adopt("alice",{sessionId:"replacement-session"});
  const before=await engine.readTicket(name,own.id), beforeRev=await engine.readTicketsRevision(name);
  release.resolve();await held;
  assert.equal((await pending).isError,true);
  assert.deepEqual(await engine.readTicket(name,own.id),before);
  assert.equal(await engine.readTicketsRevision(name),beforeRev);

  const replacement=captured("alice","replacement-session",name);
  const originalProgress={operation:"progress",ticket_id:own.id,assignment_id:claimed.assignments[0].id,status:"ended",outcome:"completed"};
  assert.equal((await replacement(originalProgress)).isError,true,"current replacement cannot inherit prior actor's assignment");
  assert.equal((await replacement({operation:"claim",ticket_id:own.id})).isError,true);
  assert.deepEqual(await engine.readTicket(name,own.id),before);
  assert.equal(await engine.readTicketsRevision(name),beforeRev);

  // Pre-custody assignment remains readable but cannot certify an owner by
  // its matching display name. Explicit lead closes it and starts new work.
  const legacy=await store.createTicket({teamName:name,subject:"legacy unbound",createdBy:"team-lead",assignees:[{assignee:"alice"}]});
  success(await replacement({operation:"show",ticket_id:legacy.id}));
  assert.equal((await replacement({operation:"claim",ticket_id:legacy.id})).isError,true);
  assert.equal((await replacement({...originalProgress,ticket_id:legacy.id,assignment_id:legacy.assignments[0].id})).isError,true);
  success(await lead({...originalProgress,ticket_id:legacy.id,assignment_id:legacy.assignments[0].id,outcome:"cancelled"}));
  success(await lead({operation:"assign",ticket_id:legacy.id,assignee:"alice"}));
  const rebound=(await engine.readTicket(name,legacy.id)).assignments[1];
  assert.equal(rebound.custody.sessionId,"replacement-session");
  success(await replacement({operation:"progress",ticket_id:legacy.id,assignment_id:rebound.id,status:"running"}));

  // A new tracked execution in the same session must not inherit old work.
  const firstExec="da982f20-7395-4013-8dac-e0e4e896a777";
  const nextExec="fa1982c3-b66e-46e1-a07f-58d193e8b58f";
  await lc.adopt("alice",{sessionId:"replacement-session",executionId:firstExec});
  success(await lead({operation:"create",subject:"tracked",assignees:["alice"]}));
  const tracked=(await engine.listTickets(name)).find(ticket=>ticket.subject==="tracked");
  assert.equal(tracked.assignments[0].custody.executionId,firstExec);
  await lc.adopt("alice",{sessionId:"replacement-session",executionId:nextExec});
  assert.equal((await replacement({operation:"progress",ticket_id:tracked.id,assignment_id:tracked.assignments[0].id,status:"running"})).isError,true);
  assert.deepEqual(await engine.readTicket(name,tracked.id),tracked);
});

test("late tracked host completion must not rewrite a same-name replacement directory without registry retirement",async t=>{
  const root=await setupEnv(t);
  const name="completion-rebuild";
  const host=makeStubHost();
  const {createTeamRuntime}=await jiti.import("./teamTools.ts");
  const runtime=createTeamRuntime(host,{agentName:"team-lead",teamName:name},{getSessionInfo:()=>({sessionId:"lead",cwd:root})});
  const config={name,createdAt:1,leadAgentId:"team-lead",leadSessionId:"lead",
    members:[{agentId:"alice-original",name:"alice",joinedAt:1,cwd:root}]};
  await engine.writeTeamFileAsync(name,config);
  const env=runtime.envFor(name);
  const old={sessionId:"old-session",sessionFile:join(root,"old.jsonl"),executionId:"66c708e9-b7f5-4299-a179-44f12d046263"};
  await env.lifecycle.adopt("alice",old);
  t.after(()=>{runtime.dispose();engine.dropLifecycle(name);engine.dropBus(name);});
  const {rename,writeFile}=await import("node:fs/promises");
  const dir=engine.getTeamDir(name),retired=join(root,"retired");
  const original=await readFile(join(dir,"lifecycle.json"),"utf8");
  // Let the original listener observe its genuine registration, then
  // recreate on disk without dropping the process-local old registry.
  await rename(dir,retired);
  await engine.writeTeamFileAsync(name,{...config,createdAt:2,members:[{...config.members[0],agentId:"replacement"}]});
  const replacement={version:1,members:{alice:{name:"alice",sessionId:"new-session",status:"running",generation:1,updatedAt:2,executionId:"00aed3a4-bafe-46a9-a0e5-b75da3e31c5e"}}};
  const path=join(dir,"lifecycle.json");
  await writeFile(path,JSON.stringify(replacement));
  const messages=[];
  env.bus.onFinish(handle=>messages.push(handle));
  await runtime.handleFinish(name,{...old,teamName:name,agentName:"alice",status:"completed",result:"old-output"},["team-lead"]);
  assert.deepEqual(JSON.parse(await readFile(path,"utf8")),replacement);
  assert.equal(messages.length,0);
  assert.equal(await readFile(join(retired,"lifecycle.json"),"utf8"),original);
});

test("an explicitly unsettled terminal-looking host callback never commits completion or releases worker status",async t=>{
  const root=await setupEnv(t),name="completion-unknown";
  const host=makeStubHost();
  const {createTeamRuntime}=await jiti.import("./teamTools.ts");
  const runtime=createTeamRuntime(host,{agentName:"team-lead",teamName:name},{getSessionInfo:()=>({sessionId:"lead",cwd:root})});
  await engine.writeTeamFileAsync(name,{name,createdAt:1,leadAgentId:"team-lead",leadSessionId:"lead",members:[{agentId:"alice",name:"alice",joinedAt:1,cwd:root}]});
  const env=runtime.envFor(name),executionId="520d69cc-de1e-4d5b-9de9-d7721e6fc209";
  await env.lifecycle.adopt("alice",{sessionId:"s",executionId});
  await env.lifecycle.markRunning("alice");
  t.after(()=>{runtime.dispose();engine.dropLifecycle(name);engine.dropBus(name);});
  const before=await env.lifecycle.get("alice"),events=[];
  env.bus.onFinish(handle=>events.push(handle));
  await runtime.handleFinish(name,{sessionId:"s",executionId,teamName:name,agentName:"alice",status:"aborted",settlementUnconfirmed:true},["team-lead"]);
  assert.deepEqual(await env.lifecycle.get("alice"),before);
  assert.equal(events.length,0);
  await runtime.handleFinish(name,{sessionId:"s",executionId,teamName:name,agentName:"alice",status:"completed",result:"confirmed"},["team-lead"]);
  assert.equal((await env.lifecycle.get("alice")).completionReceipt.status,"completed");
  assert.equal(events.length,1);
});

test("old cached result and acceptance cannot certify a replaced durable member or overwrite a sibling registration",async t=>{
  const root=await setupEnv(t),name="durable-replacement";
  const host=makeStubHost();
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const runtime=createTeamRuntime(host,{agentName:"team-lead",teamName:name},{getSessionInfo:()=>({sessionId:"lead",cwd:root})});
  await engine.writeTeamFileAsync(name,{name,createdAt:1,leadAgentId:"team-lead",leadSessionId:"lead",members:["alice","bob"].map(n=>({agentId:n,name:n,joinedAt:1,cwd:root}))});
  const env=runtime.envFor(name),alice={sessionId:"alice",executionId:"8d0a3a54-6dec-427b-b731-86d8d8f3f311"},bob={sessionId:"bob",executionId:"a6f12bde-4a52-4380-9ca0-e209bc2a629b"};
  await env.lifecycle.adopt("alice",alice);await env.lifecycle.adopt("bob",bob);
  t.after(()=>{runtime.dispose();engine.dropLifecycle(name);engine.dropBus(name);});
  const pi=makeFakePi();registerTeamTools(asCompatApi(pi),runtime);
  const call=(tool,params)=>pi.tools.get(tool).execute("fixture",{team_name:name,...params});
  await runtime.handleFinish(name,{...alice,status:"completed",result:"confirmed-output"},["team-lead"]);
  assert.match(JSON.stringify((await call("team_result",{member:"alice"})).content),/历史完成回执 completed/);
  const path=join(engine.getTeamDir(name),"lifecycle.json"),durable=JSON.parse(await readFile(path,"utf8"));
  durable.members.alice={...durable.members.alice,sessionId:"replacement",executionId:"139ba687-6a15-41cd-8745-fb90120fb3f8",generation:10,status:"running"};
  delete durable.members.alice.completionReceipt;
  const {writeFile}=await import("node:fs/promises");await writeFile(path,JSON.stringify(durable));
  const stale=await call("team_result",{member:"alice"});
  assert.match(JSON.stringify(stale.content),/完成回执未确认/);
  assert.doesNotMatch(JSON.stringify(stale.content),/历史完成回执 completed/);
  assert.equal((await call("team_accept",{member:"alice",verdict:"pass",evidence:[{command:"fixture",exit_code:0}]})).isError,true);
  await assert.rejects(readFile(join(engine.getTeamDir(name),"accepted.jsonl")),{code:"ENOENT"});
  // Bob's own receipt is still plausible, but replacing the whole stale
  // cache would undo Alice's independently persisted newer registration.
  await runtime.handleFinish(name,{...bob,status:"completed",result:"bob-output"},["team-lead"]);
  assert.deepEqual(JSON.parse(await readFile(path,"utf8")),durable);
  assert.equal((await env.lifecycle.get("bob")).completionReceipt,undefined);
});

test("legacy host result cannot cross owner replacement during await; exact terminal wait returns immediately",async t=>{
  const root=await setupEnv(t),name="legacy-result-read";
  const host=makeStubHost();
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const runtime=createTeamRuntime(host,{agentName:"team-lead",teamName:name},{getSessionInfo:()=>({sessionId:"lead",cwd:root})});
  await engine.writeTeamFileAsync(name,{name,createdAt:1,leadAgentId:"team-lead",leadSessionId:"lead",members:[{agentId:"alice",name:"alice",joinedAt:1,cwd:root}]});
  const env=runtime.envFor(name);
  await env.lifecycle.adopt("alice",{sessionId:"old"});
  t.after(()=>{runtime.dispose();engine.dropLifecycle(name);engine.dropBus(name);});
  const pi=makeFakePi();registerTeamTools(asCompatApi(pi),runtime);
  const read=(wait=false)=>pi.tools.get("team_result").execute("fixture",{team_name:name,member:"alice",wait,timeout_ms:1000});
  host.get=async()=>{await env.lifecycle.adopt("alice",{sessionId:"new"});return {sessionId:"old",status:"completed",result:"stale-private-output"};};
  const stale=JSON.stringify((await read()).content);
  assert.match(stale,/完成回执未确认/);assert.doesNotMatch(stale,/stale-private-output/);
  host.get=async()=>({sessionId:"new",status:"completed",result:"current-output"});
  const current=JSON.stringify((await read(true)).content);
  assert.match(current,/current-output/);
});


test("actual engine launch cannot bypass a durable desktop start hold",async t=>{
  const root=await setupEnv(t),teamName="desktop-start-hold",host=makeStubHost();
  await engine.writeTeamFileAsync(teamName,{name:teamName,createdAt:1,leadAgentId:"lead",leadSessionId:"lead",members:[
    {name:"team-lead",agentId:"lead",sessionId:"lead",joinedAt:1,cwd:root},
    {name:"qa",agentId:"qa",joinedAt:1,cwd:root,scopedStartIntent:{version:1,agentId:"qa",admittedAt:1}},
  ]});
  const {createTeamRuntime}=await jiti.import("./teamTools.ts");
  const runtime=createTeamRuntime(host,{agentName:"team-lead",teamName},{getSessionInfo:()=>({sessionId:"lead",cwd:root})});
  t.after(()=>{runtime.dispose();engine.dropLifecycle(teamName);engine.dropBus(teamName);});
  await assert.rejects(runtime.launchMember({name:"qa",agentName:"qa",teamName,profile:"general-purpose",task:"fixture",description:"fixture"}),/待人工核对/);
  assert.deepEqual(host.calls.start,[]);
  assert.equal(await engine.peekLifecycle(teamName).get("qa"),undefined);
});

test("actual team tools refuse stop and force delete when durable startup/revive outcome is unknown",async t=>{
  await setupEnv(t);
  const pi=makeFakePi(),host=makeStubHost();
  const teamName="unconfirmed-team",lead={sessionId:"lead-proof",providerId:"openai",modelId:"fixture",cwd:"/tmp"};
  engine.createPiTeamExtension(pi,host,{getSessionInfo:()=>lead});
  t.after(()=>{engine.dropLifecycle(teamName);engine.dropBus(teamName);});
  const config={name:teamName,createdAt:1,leadAgentId:"lead",leadSessionId:lead.sessionId,members:[{name:"worker",agentId:"worker",joinedAt:1,cwd:"/tmp",scopedStartIntent:{version:1,agentId:"worker",admittedAt:2}}]};
  await engine.writeTeamFileAsync(teamName,config);
  const dir=engine.getTeamDir(teamName);
  const {writeFile,readdir}=await import("node:fs/promises");
  for(const start of [true,false]){
    const current=structuredClone(config);
    if(!start)delete current.members[0].scopedStartIntent;
    const ledger={version:1,members:start?{}:{worker:{name:"worker",status:"parked",generation:1,scopedReviveIntentInvalid:true}}};
    await writeFile(join(dir,"config.json"),JSON.stringify(current));
    await writeFile(join(dir,"lifecycle.json"),JSON.stringify(ledger));
    for(const operation of ["team_stop","team_delete"]){
      const res=await pi.tools.get(operation).execute("unknown",{team_name:teamName,...(operation==="team_delete"?{force:true}:{})});
      assert.equal(res.isError,true,JSON.stringify(res));
      assert.match(JSON.stringify(res.content),/未确认/);
      assert.equal(host.calls.stop.length,0);
      assert.deepEqual(JSON.parse(await readFile(join(dir,"config.json"),"utf8")),current);
      assert.deepEqual(JSON.parse(await readFile(join(dir,"lifecycle.json"),"utf8")),ledger);
      assert.equal((await readdir(dir)).includes("tickets"),false);
    }
  }
});

test("actual member cancel requires a current authorized actor and a real target, never claims a phantom stop",async t=>{
  const root=await setupEnv(t), name="cancel-authority";
  const host=makeStubHost();
  await engine.writeTeamFileAsync(name,{name,createdAt:Date.now(),leadAgentId:"team-lead",leadSessionId:"real-lead",members:["alice","bob"].map(n=>({agentId:n,name:n,joinedAt:1,cwd:root}))});
  const lifecycle=engine.getLifecycle(name,host);
  await lifecycle.adopt("alice",{sessionId:"alice-session",sessionFile:"/tmp/alice.jsonl"});
  await lifecycle.adopt("bob",{sessionId:"bob-session",sessionFile:"/tmp/bob.jsonl"});
  t.after(()=>{engine.dropLifecycle(name);engine.dropBus(name);});
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const caller=(agentName,sessionId,teamName)=>{
    const pi=makeFakePi(),runtime=createTeamRuntime(host,{agentName,teamName},{getSessionInfo:()=>({sessionId,cwd:root})});
    registerTeamTools(asCompatApi(pi),runtime);t.after(()=>runtime.dispose());
    return member=>pi.tools.get("team_cancel").execute("cancel",{team_name:name,member});
  };
  const lead=caller("team-lead","real-lead");
  const denied=[
    [caller("team-lead","foreign-lead"),"alice"],
    [caller("team-lead","real-lead","other-team"),"alice"],
    [caller("alice","alice-session",name),"bob"],
    [caller("alice","retired-alice",name),"alice"],
    [lead,"missing"],
    [lead,"team-lead"],
  ];
  const ledger=join(engine.getTeamDir(name),"lifecycle.json"),before=await readFile(ledger,"utf8");
  for(const [tool,target] of denied){
    assert.equal((await tool(target)).isError,true,target);
    assert.equal(host.calls.stop.length,0);
    assert.equal(await readFile(ledger,"utf8"),before);
  }
  assert.notEqual((await lead("alice")).isError,true);
  assert.deepEqual(host.calls.stop,["alice-session"]);
  assert.equal((await lifecycle.get("alice")).status,"aborted");
  assert.notEqual((await caller("bob","bob-session",name)("bob")).isError,true);
  assert.deepEqual(host.calls.stop,["alice-session","bob-session"]);
  assert.equal((await lifecycle.get("bob")).status,"aborted");
});

test("actual cancel preserves unresolved admission and refuses late receipt after member replacement",async t=>{
  const root=await setupEnv(t), name="cancel-race";
  const host=makeStubHost();
  const config={name,createdAt:Date.now(),leadAgentId:"team-lead",leadSessionId:"real-lead",members:[{agentId:"m",name:"alice",joinedAt:1,cwd:root}]};
  await engine.writeTeamFileAsync(name,config);
  const lifecycle=engine.getLifecycle(name,host);
  await lifecycle.adopt("alice",{sessionId:"original-session",sessionFile:"/tmp/original.jsonl"});
  t.after(()=>{engine.dropLifecycle(name);engine.dropBus(name);});
  const pi=makeFakePi();engine.createPiTeamExtension(pi,host,{getSessionInfo:()=>({sessionId:"real-lead",cwd:root})});
  const cancel=()=>pi.tools.get("team_cancel").execute("cancel",{team_name:name,member:"alice"});
  const {writeFile}=await import("node:fs/promises");
  const configFile=join(engine.getTeamDir(name),"config.json");
  const pending={...config,members:[{...config.members[0],scopedStartIntent:{version:1,agentId:"m",admittedAt:2}}]};
  await writeFile(configFile,JSON.stringify(pending));
  assert.equal((await cancel()).isError,true);assert.equal(host.calls.stop.length,0);
  assert.deepEqual(JSON.parse(await readFile(configFile,"utf8")),pending);
  await writeFile(configFile,JSON.stringify(config));
  // Host stop was actually called for the original worker; a new durable
  // registration wins while it is outstanding. Old acknowledgement cannot
  // cancel the replacement or report that member as successfully aborted.
  let replacement;
  host.stop=async sessionId=>{
    host.calls.stop.push(sessionId);
    replacement=await lifecycle.adopt("alice",{sessionId:"replacement-session",sessionFile:"/tmp/replacement.jsonl",status:"running"});
  };
  assert.equal((await cancel()).isError,true);
  assert.deepEqual(host.calls.stop,["original-session"]);
  const current=await lifecycle.get("alice");
  assert.equal(current.sessionId,"replacement-session");assert.deepEqual(current,replacement);assert.notEqual(current.status,"aborted");
  const persisted=JSON.parse(await readFile(join(engine.getTeamDir(name),"lifecycle.json"),"utf8"));
  assert.equal(persisted.members.alice.sessionId,"replacement-session");assert.equal(persisted.members.alice.status,replacement.status);
});

test("actual ticket tool will not close a running handoff or start a blocked pending assignment",async t=>{
  const root=await setupEnv(t),name="handoff-dependencies",host=makeStubHost();
  await engine.writeTeamFileAsync(name,{name,createdAt:1,leadAgentId:"team-lead",leadSessionId:"lead",members:["alice","bob"].map(n=>({agentId:n,name:n,joinedAt:1,cwd:root}))});
  const lifecycle=engine.getLifecycle(name,host);
  await lifecycle.adopt("alice",{sessionId:"alice-session"});
  await lifecycle.adopt("bob",{sessionId:"bob-session"});
  t.after(()=>{engine.dropLifecycle(name);engine.dropBus(name);});
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const caller=(agentName,sessionId,teamName)=>{
    const pi=makeFakePi(),runtime=createTeamRuntime(host,{agentName,teamName},{getSessionInfo:()=>({sessionId,cwd:root})});
    registerTeamTools(asCompatApi(pi),runtime);t.after(()=>runtime.dispose());
    return params=>pi.tools.get("team_ticket").execute("handoff",{team_name:name,...params});
  };
  const lead=caller("team-lead","lead"),alice=caller("alice","alice-session",name),bob=caller("bob","bob-session",name);
  const ok=result=>assert.notEqual(result.isError,true,JSON.stringify(result));
  ok(await lead({operation:"create",subject:"Prerequisite",assignees:["alice"]}));
  ok(await lead({operation:"create",subject:"Dependent",assignees:["bob"]}));
  const inventory=await engine.listTickets(name),dep=inventory.find(x=>x.subject==="Prerequisite"),next=inventory.find(x=>x.subject==="Dependent");
  ok(await lead({operation:"depend",ticket_id:next.id,depends_on_id:dep.id}));
  const status=(ticket,extra)=>({operation:"progress",ticket_id:ticket.id,assignment_id:ticket.assignments[0].id,...extra});
  ok(await alice(status(dep,{status:"running"})));
  const beforeRev=await engine.readTicketsRevision(name),before=await engine.listTickets(name);
  assert.equal((await lead({operation:"end",ticket_id:dep.id})).isError,true,"a running assignment is not settled by closing its ticket");
  assert.equal((await bob(status(next,{status:"running"}))).isError,true,"pending owner cannot bypass dependency");
  assert.equal((await alice(status(dep,{status:"running",outcome:"completed"}))).isError,true,"non-terminal progress may not claim a terminal outcome");
  assert.equal(await engine.readTicketsRevision(name),beforeRev);
  assert.deepEqual(await engine.listTickets(name),before);
  ok(await alice(status(dep,{status:"ended",outcome:"completed"})));
  ok(await lead({operation:"end",ticket_id:dep.id}));
  ok(await bob(status(next,{status:"running"})));
  ok(await bob(status(next,{status:"ended",outcome:"failed",result:"fixture failed"})));
  ok(await lead({operation:"end",ticket_id:next.id}));
  const final=await engine.readTicket(name,next.id);
  assert.equal(final.status,"ended");assert.equal(final.assignments[0].outcome,"failed");
  assert.equal(host.calls.start.length,0);
});

test("six simultaneous team completions retain each exact receipt and truthful lead summary",async t=>{
  const root=await setupEnv(t),name="six-worker-completion";
  process.env.PI_TEAM_MAX_MEMBERS="6";process.env.PI_TEAM_MAX_GLOBAL_WORKERS="6";
  const {randomUUID}=await import("node:crypto");
  const handles=new Map(),host=makeStubHost({
    async start(req){
      host.calls.start.push(req);
      const handle={sessionId:"session-"+req.name,sessionFile:join(root,req.name+".jsonl"),executionId:randomUUID(),status:"running",teamName:name,agentName:req.name};
      handles.set(req.name,handle);return handle;
    },
    async get(id){return [...handles.values()].find(h=>h.sessionId===id)??null;},
  });
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const runtime=createTeamRuntime(host,{agentName:"team-lead",teamName:name},{getSessionInfo:()=>({sessionId:"lead",cwd:root})});
  const pi=makeFakePi();registerTeamTools(asCompatApi(pi),runtime);
  t.after(()=>{runtime.dispose();engine.dropLifecycle(name);engine.dropBus(name);});
  const tool=(id,params)=>pi.tools.get(id).execute("six-fixture",{team_name:name,...params});
  const names=Array.from({length:6},(_,i)=>"worker-"+(i+1));
  const created=await tool("team_create",{description:"six parallel workers",spawn:true,members:names.map(n=>({name:n,prompt:"offline fixture"}))});
  assert.notEqual(created.isError,true,JSON.stringify(created));assert.equal(handles.size,6);
  const env=runtime.envFor(name),seen=[];
  for(const member of names)await env.lifecycle.markRunning(member);
  env.bus.onFinish(h=>seen.push(h.sessionId));
  // Observe the same synthetic reply delivered to a waiting coordinator.
  // No model or network here; the actual life registry, bus, and tool execute.
  const waits=names.map(from=>env.bus.wait("team-lead",{from},4000));
  const start=performance.now();
  await Promise.all(names.map((member,index)=>{
    const h={...handles.get(member),status:index===4?"failed":index===5?"aborted":"completed",result:"output-"+member,...(index===4?{error:"fixture failure"}:{})};
    handles.set(member,h);
    return runtime.handleFinish(name,h,["team-lead"]);
  }));
  const elapsed=performance.now()-start;
  const replies=await Promise.all(waits);
  const ledger=JSON.parse(await readFile(join(engine.getTeamDir(name),"lifecycle.json"),"utf8"));
  assert.equal(new Set(seen).size,6);
  for(const [index,member] of names.entries()){
    const h=handles.get(member),row=ledger.members[member],reply=replies[index];
    assert.equal(row.completionReceipt.executionId,h.executionId);
    assert.equal(row.completionReceipt.status,h.status);
    assert.ok(reply,member);assert.match(reply.body,new RegExp(h.result));
    if(index<4)assert.match(reply.body,/已完成/);
    else {assert.doesNotMatch(reply.body,/已完成/);assert.match(reply.body,index===4?/失败/:/aborted|已取消|已中止/);assert.match(reply.body,/部分产出/);}
    const result=await tool("team_result",{member});
    assert.notEqual(result.isError,true);
    assert.match(JSON.stringify(result.content),new RegExp(h.status));
    assert.match(JSON.stringify(result.content),new RegExp(h.result));
  }
  const before=await readFile(join(engine.getTeamDir(name),"lifecycle.json"),"utf8");
  await Promise.all(names.map(member=>runtime.handleFinish(name,handles.get(member),["team-lead"])));
  assert.equal(seen.length,6,"duplicate terminal receipts must not notify again");
  assert.equal(await readFile(join(engine.getTeamDir(name),"lifecycle.json"),"utf8"),before);
  t.diagnostic(`six distinct simultaneous completion admissions, durable writes + lead replies: ${elapsed.toFixed(1)} ms (synthetic host, not model throughput)`);
});

test("approved six-member plan admits independent workers while first host start is held",async t=>{
  const root=await setupEnv(t),name="six-plan-launch",leadSessionId="six-plan-lead";
  process.env.PI_TEAM_MAX_MEMBERS="6";process.env.PI_TEAM_MAX_GLOBAL_WORKERS="6";process.env.PI_TEAM_IDLE_TTL_MS="25";
  const previous=process.env.PI_TEAM_PLAN_APPROVAL;process.env.PI_TEAM_PLAN_APPROVAL="review";
  t.after(()=>{if(previous===undefined)delete process.env.PI_TEAM_PLAN_APPROVAL;else process.env.PI_TEAM_PLAN_APPROVAL=previous;});
  const names=Array.from({length:6},(_,i)=>"worker-"+(i+1));
  const held=Promise.withResolvers(),othersStarted=Promise.withResolvers(),firstStarted=Promise.withResolvers();
  const {randomUUID}=await import("node:crypto");
  const host=makeStubHost({
    async start(req){
      host.calls.start.push(req);
      if(host.calls.start.filter(x=>x.name!==names[0]).length===5)othersStarted.resolve();
      if(req.name===names[0]){firstStarted.resolve();await held.promise;throw Error("fixture launch outcome unknown");}
      const terminal=req.name===names[1]?"failed":req.name===names[2]||req.name===names[3]?"aborted":"running";
      return {sessionId:"session-"+req.name,sessionFile:join(root,req.name+".jsonl"),executionId:randomUUID(),status:terminal,teamName:name,agentName:req.name,
        ...(terminal!=="running"?{result:"partial-"+req.name,error:"fixture terminal"}:{}),...(req.name===names[3]?{settlementUnconfirmed:true}:{})};
    }
  });
  const pi=makeFakePi();engine.createPiTeamExtension(pi,host,{getSessionInfo:()=>({sessionId:leadSessionId,cwd:root,providerId:"fixture",modelId:"lead"})});
  t.after(()=>{engine.dropLifecycle(name);engine.dropBus(name);});
  const tool=(id,params)=>pi.tools.get(id).execute("six-plan",{team_name:name,...params});
  const call=(operation,extra={})=>tool("team_plan",{operation,...extra});
  const ok=res=>assert.notEqual(res.isError,true,JSON.stringify(res));
  ok(await tool("team_create",{description:"six plan workers",spawn:false,members:names.map(n=>({name:n,prompt:"fixture"}))}));
  ok(await call("submit",{plan:{members:names.map((n,i)=>({id:"m"+i,name:n,agent_type:"worker",prompt:"fixture",provider_id:"fixture",model_id:"worker"})),tasks:names.map((n,i)=>({id:"t"+i,subject:n,owner_id:"m"+i}))}}));
  const plan=await engine.readTeamPlan(name),identity={planId:plan.planId,sessionId:plan.sessionId,incarnationId:plan.incarnationId,expectedRevision:plan.revision};
  const requestId=`desktop-approve-${plan.planId}-r${plan.revision}`;
  const {admitApproval}=await jiti.import("../agent-teams-plan-approval.ts");
  assert.equal((await admitApproval(name,identity,leadSessionId,requestId)).admitted,true);
  ok(await call("approve",{request_id:requestId}));
  const pending=call("launch");
  let timer;
  try{
    const independent=await Promise.race([Promise.all([othersStarted.promise,firstStarted.promise]).then(()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),8000);})]);
    assert.equal(independent,true,"first pending receipt must not serially block five other approved workers");
    assert.equal(host.calls.start.length,6);
    // Wait for the five independently admitted members' real durable roster
    // and lifecycle registrations, while the first start remains held.
    const deadline=Date.now()+8000;
    for(;;){
      const roster=await engine.readTeamFileAsync(name);
      if(names.slice(1).every(n=>roster.members.some(m=>m.name===n&&m.sessionId==="session-"+n)))break;
      assert.ok(Date.now()<deadline,"independent member registrations did not progress");
      await new Promise(resolve=>setTimeout(resolve,25));
    }
    // The real workbench API must expose the three actively admitted
    // workers, and immediate host terminal receipts must survive without
    // a separate completion event. The held worker has no session yet.
    // A healthy active launch must not be parked by the idle timer.
    await new Promise(resolve=>setTimeout(resolve,60));
    const scopedJiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
    const route=await scopedJiti.import("@/app/api/teams/[team]/workbench/route.ts");
    const readback=await route.GET(new Request(`http://localhost/api/teams/${name}/workbench`),{params:Promise.resolve({team:name})});
    assert.equal(readback.status,200);
    const view=await readback.json(),byName=new Map(view.members.map(m=>[m.name,m]));
    assert.equal(byName.get(names[0]).sessionId,null);
    for(const member of names.slice(3))assert.equal(byName.get(member).status,"running","known active host must not be portrayed idle");
    for(const [member,status] of [[names[1],"failed"],[names[2],"aborted"]]){
      const row=await engine.peekLifecycle(name).get(member);
      assert.equal(row.completionReceipt?.status,status,"immediate terminal host receipt must be recorded");
    }
    assert.equal((await engine.peekLifecycle(name).get(names[3])).completionReceipt,undefined);
    assert.match(JSON.stringify((await tool("team_result",{member:names[3]})).content),/unknown/);
    // Assign distinct tasks concurrently and cancel a registered worker
    // without waiting on the unrelated first host receipt.
    await Promise.all(names.slice(1).map(async member=>{
      ok(await tool("team_ticket",{operation:"create",subject:member,assignees:[member]}));
    }));
    assert.equal((await engine.listTickets(name)).length,5);
    ok(await tool("team_cancel",{member:names[5],reason:"fixture cancellation"}));
    assert.deepEqual(host.calls.stop,["session-"+names[5]]);
    assert.equal((await engine.peekLifecycle(name).get(names[5])).status,"aborted");
    const cancelled=(await engine.listTickets(name)).find(t=>t.subject===names[5]);
    ok(await tool("team_ticket",{operation:"progress",ticket_id:cancelled.id,assignment_id:cancelled.assignments[0].id,status:"ended",outcome:"cancelled"}));
    ok(await tool("team_ticket",{operation:"end",ticket_id:cancelled.id}));
    assert.equal((await engine.readTicket(name,cancelled.id)).assignments[0].outcome,"cancelled");
    const duplicate=await call("launch");
    assert.match(JSON.stringify(duplicate.content),/没有待派发/);
    assert.equal(host.calls.start.length,6);
  }finally{clearTimeout(timer);held.resolve();await pending;}
  const res=await pending;
  assert.notEqual(res.isError,true,JSON.stringify(res));
  assert.match(JSON.stringify(res.content),/5\/6 已确认/);
  assert.match(JSON.stringify(res.content),/宿主返回失败（并非任务成功）/);
  assert.match(JSON.stringify(res.content),/宿主返回中止（并非任务成功）/);
  assert.match(JSON.stringify(res.content),/宿主结果未确认/);
  const final=await engine.readTeamPlan(name);
  assert.equal(final.state,"running");
  assert.deepEqual(Object.keys(final.launch.memberIds).sort(),names.slice(1).sort());
  assert.equal((await engine.peekLifecycle(name).get(names[0])),undefined);
  for(const member of names.slice(1))assert.equal((await engine.peekLifecycle(name).get(member)).sessionId,"session-"+member);
  ok(await call("launch"));assert.equal(host.calls.start.length,6);
});

test("actual workbench keeps polling while a six-member team's closed tickets precede final host settlement",async t=>{
  const root=await setupEnv(t),name="workbench-settlement",leadSessionId="workbench-lead";
  process.env.PI_TEAM_MAX_MEMBERS="6";process.env.PI_TEAM_MAX_GLOBAL_WORKERS="6";
  const {randomUUID}=await import("node:crypto");
  const names=Array.from({length:6},(_,i)=>"worker-"+(i+1)),handles=new Map();
  const host=makeStubHost({
    async start(req){
      host.calls.start.push(req);
      const handle={sessionId:"session-"+req.name,sessionFile:join(root,req.name+".jsonl"),executionId:randomUUID(),teamName:name,agentName:req.name,status:"running"};
      handles.set(req.name,handle);return handle;
    },
  });
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const runtime=createTeamRuntime(host,{agentName:"team-lead",teamName:name},{getSessionInfo:()=>({sessionId:leadSessionId,cwd:root})});
  const pi=makeFakePi();registerTeamTools(asCompatApi(pi),runtime);
  t.after(()=>{runtime.dispose();engine.dropLifecycle(name);engine.dropBus(name);});
  const tool=(id,params)=>pi.tools.get(id).execute("workbench-fixture",{team_name:name,...params});
  const ok=res=>assert.notEqual(res.isError,true,JSON.stringify(res));
  ok(await tool("team_create",{description:"six workers",spawn:true,members:names.map(n=>({name:n,prompt:"offline fixture"}))}));
  assert.equal(handles.size,6);
  const scopedJiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true,jsx:{runtime:"automatic"}});
  const route=await scopedJiti.import("@/app/api/teams/[team]/workbench/route.ts");
  const view=async()=>{
    const response=await route.GET(new Request(`http://localhost/api/teams/${name}/workbench`),{params:Promise.resolve({team:name})});
    assert.equal(response.status,200);return response.json();
  };
  const {isActiveTeamPhase,deriveTeamStripProgress}=await scopedJiti.import("@/hooks/useActiveTeamStrip.ts");
  const start=await view();
  assert.equal(start.team.status,"running");
  await Promise.all(names.map(async member=>ok(await tool("team_ticket",{operation:"create",subject:member,assignees:[member]}))));
  const cancelled=names[5],held=names[0];
  ok(await tool("team_cancel",{member:cancelled,reason:"fixture cancel"}));
  for(const ticket of await engine.listTickets(name)){
    const a=ticket.assignments[0],outcome=a.assignee===cancelled?"cancelled":"completed";
    ok(await tool("team_ticket",{operation:"progress",ticket_id:ticket.id,assignment_id:a.id,status:"ended",outcome}));
    ok(await tool("team_ticket",{operation:"end",ticket_id:ticket.id}));
  }
  for(const n of names.filter(n=>n!==cancelled&&n!==held))await runtime.handleFinish(name,{...handles.get(n),status:"completed",result:"fixture "+n},["team-lead"]);
  const partial=await view();
  assert.equal(partial.tickets.length,6);assert.ok(partial.tickets.every(t=>t.status==="ended"));
  assert.equal(partial.members.find(m=>m.name===held).status,"running");
  assert.equal(partial.members.find(m=>m.name===cancelled).status,"aborted");
  assert.equal(partial.team.status,"finishing","closed tasks must not terminate polling while a real active member is unfinished");
  assert.equal(isActiveTeamPhase(partial.team.status),true);
  await runtime.handleFinish(name,{...handles.get(held),status:"completed",result:"held fixture"},["team-lead"]);
  const final=await view();
  assert.equal(final.team.status,"ended","cancelled ticket must not imply successful overall completion");
  assert.equal(isActiveTeamPhase(final.team.status),false);
  assert.equal(final.tickets.find(t=>t.subject===cancelled).assignments[0].outcome,"cancelled");
  assert.equal(final.tickets.filter(t=>t.assignments[0].outcome==="completed").length,5);
  assert.deepEqual(deriveTeamStripProgress(final),{completed:5,total:6},"actual cancelled work is settled, not successful completion");
  const {countTaskStates}=await scopedJiti.import("@/components/AgentTeams/TaskBoardCanvas.tsx");
  const counts=countTaskStates(final.tickets);
  assert.equal(counts.completed,5);assert.equal(counts.cancelled,1);assert.equal(counts.failed,0);
  assert.equal(Object.values(counts).reduce((a,b)=>a+b,0),6);
  assert.deepEqual(host.calls.stop,["session-"+cancelled]);
  assert.equal(host.calls.start.length,6);
});

test("six-member dependency chain cannot be advanced by completing blocked pending work directly",async t=>{
  const root=await setupEnv(t),name="six-dependency-completion",leadSessionId="lead-dependency";
  process.env.PI_TEAM_MAX_MEMBERS="6";process.env.PI_TEAM_MAX_GLOBAL_WORKERS="6";
  const {randomUUID}=await import("node:crypto"),names=Array.from({length:6},(_,i)=>"worker-"+(i+1));
  const handles=new Map(),host=makeStubHost({
    async start(req){host.calls.start.push(req);const h={sessionId:"session-"+req.name,executionId:randomUUID(),status:"running",teamName:name,agentName:req.name};handles.set(req.name,h);return h;}
  });
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const caller=(agentName,sessionId)=>{
    const pi=makeFakePi(),runtime=createTeamRuntime(host,{agentName,teamName:name},{getSessionInfo:()=>({sessionId,cwd:root})});
    registerTeamTools(asCompatApi(pi),runtime);t.after(()=>runtime.dispose());
    return (id,params)=>pi.tools.get(id).execute("dependency-fixture",{team_name:name,...params});
  };
  t.after(()=>{engine.dropBus(name);engine.dropLifecycle(name);});
  const lead=caller("team-lead",leadSessionId);
  const ok=res=>assert.notEqual(res.isError,true,JSON.stringify(res));
  ok(await lead("team_create",{description:"six dependency workers",spawn:true,members:names.map(n=>({name:n,prompt:"offline fixture"}))}));
  const workers=new Map(names.map(n=>[n,caller(n,handles.get(n).sessionId)]));
  // All six known owners may be preassigned independent work; three form
  // a prerequisite chain, and three can complete unrelated tasks in parallel.
  await Promise.all(names.map(async n=>ok(await lead("team_ticket",{operation:"create",subject:n,assignees:[n]}))));
  const rows=new Map((await engine.listTickets(name)).map(t=>[t.subject,t]));
  const prerequisite=rows.get(names[0]),dependent=rows.get(names[1]),downstream=rows.get(names[2]);
  ok(await lead("team_ticket",{operation:"depend",ticket_id:dependent.id,depends_on_id:prerequisite.id}));
  ok(await lead("team_ticket",{operation:"depend",ticket_id:downstream.id,depends_on_id:dependent.id}));
  const progress=(n,status,outcome)=>workers.get(n)("team_ticket",{operation:"progress",ticket_id:rows.get(n).id,assignment_id:rows.get(n).assignments[0].id,status,...(outcome?{outcome}:{})});
  const before=await engine.readTicket(name,dependent.id),revision=await engine.readTicketsRevision(name);
  assert.equal((await progress(names[1],"running")).isError,true);
  assert.equal((await progress(names[1],"ended","completed")).isError,true,"skipping running cannot bypass unresolved dependency");
  assert.equal((await lead("team_ticket",{operation:"progress",ticket_id:dependent.id,assignment_id:dependent.assignments[0].id,status:"ended",outcome:"completed"})).isError,true);
  assert.equal((await lead("team_ticket",{operation:"end",ticket_id:dependent.id})).isError,true);
  assert.equal((await progress(names[2],"running")).isError,true);
  assert.equal((await progress(names[2],"ended","completed")).isError,true);
  assert.deepEqual(await engine.readTicket(name,dependent.id),before);
  assert.equal(await engine.readTicketsRevision(name),revision);
  // Reproduce a historical v1/v2 ticket accidentally closed while an
  // assignment still awaited settlement. Do not repair real old records.
  // The fixture alone restores its original bytes for the positive flow.
  const {writeFile}=await import("node:fs/promises");
  const prereqPath=join(engine.getTeamDir(name),"tickets",prerequisite.id+".json");
  const original=await readFile(prereqPath,"utf8");
  const legacy={...JSON.parse(original),status:"ended",endedAt:1};
  await writeFile(prereqPath,JSON.stringify(legacy));
  try{
    assert.equal((await progress(names[1],"running")).isError,true,"legacy closed-but-unsettled prerequisite is not ready");
    assert.equal((await progress(names[1],"ended","completed")).isError,true);
    assert.deepEqual(await engine.readTicket(name,dependent.id),before);
    assert.deepEqual(JSON.parse(await readFile(prereqPath,"utf8")),legacy);
    assert.equal(await engine.readTicketsRevision(name),revision);
  }finally{await writeFile(prereqPath,original);}
  await Promise.all(names.slice(3).map(async n=>{
    ok(await progress(n,"ended","completed"));
    ok(await lead("team_ticket",{operation:"end",ticket_id:rows.get(n).id}));
  }));
  assert.equal((await engine.readTicket(name,dependent.id)).status,"open");
  ok(await progress(names[0],"ended","completed"));ok(await lead("team_ticket",{operation:"end",ticket_id:prerequisite.id}));
  // Ready quick handoff can legitimately finish directly without a
  // synthetic running event or duplicate host execution.
  ok(await progress(names[1],"ended","completed"));ok(await lead("team_ticket",{operation:"end",ticket_id:dependent.id}));
  ok(await progress(names[2],"running"));ok(await progress(names[2],"ended","completed"));
  ok(await lead("team_ticket",{operation:"end",ticket_id:downstream.id}));
  const all=await engine.listTickets(name);assert.equal(all.length,6);
  assert.ok(all.every(t=>t.status==="ended"&&t.assignments.length===1&&t.assignments[0].outcome==="completed"));
  assert.equal(host.calls.start.length,6);
});

test("six members retain running custody when a historical ticket was closed prematurely",async t=>{
  const root=await setupEnv(t),name="six-legacy-occupancy",leadSessionId="lead-occupancy";
  process.env.PI_TEAM_MAX_MEMBERS="6";process.env.PI_TEAM_MAX_GLOBAL_WORKERS="6";
  const {randomUUID}=await import("node:crypto"),names=Array.from({length:6},(_,i)=>"worker-"+(i+1));
  const handles=new Map(),host=makeStubHost({
    async start(req){host.calls.start.push(req);const h={sessionId:"session-"+req.name,executionId:randomUUID(),status:"running",teamName:name,agentName:req.name};handles.set(req.name,h);return h;}
  });
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const caller=(agentName,sessionId)=>{
    const pi=makeFakePi(),runtime=createTeamRuntime(host,{agentName,teamName:name},{getSessionInfo:()=>({sessionId,cwd:root})});
    registerTeamTools(asCompatApi(pi),runtime);t.after(()=>runtime.dispose());
    return (id,params)=>pi.tools.get(id).execute("occupancy-fixture",{team_name:name,...params});
  };
  t.after(()=>{engine.dropBus(name);engine.dropLifecycle(name);});
  const lead=caller("team-lead",leadSessionId);
  const ok=res=>assert.notEqual(res.isError,true,JSON.stringify(res));
  ok(await lead("team_create",{description:"six occupancy workers",spawn:true,members:names.map(n=>({name:n,prompt:"offline fixture"}))}));
  const workers=new Map(names.map(n=>[n,caller(n,handles.get(n).sessionId)]));
  ok(await lead("team_ticket",{operation:"create",subject:"historical"}));
  await Promise.all(names.map(async n=>ok(await lead("team_ticket",{operation:"create",subject:n}))));
  const rows=new Map((await engine.listTickets(name)).map(t=>[t.subject,t]));
  const claim=(n,ticket)=>workers.get(n)("team_ticket",{operation:"claim",ticket_id:ticket.id});
  ok(await claim(names[0],rows.get("historical")));
  const path=join(engine.getTeamDir(name),"tickets",rows.get("historical").id+".json");
  const {writeFile}=await import("node:fs/promises"),original=await readFile(path,"utf8");
  // Only the fixture simulates the old persisted inconsistency; never rewrite
  // the historical record as part of admission.
  const legacy={...JSON.parse(original),status:"ended",endedAt:1};
  await writeFile(path,JSON.stringify(legacy));
  try{
    const revision=await engine.readTicketsRevision(name),target=rows.get(names[0]);
    const denied=await claim(names[0],target);
    assert.equal(denied.isError,true,"a running historical assignment cannot be interpreted as spare capacity");
    assert.match(JSON.stringify(denied),/agent_busy/);
    assert.deepEqual(await engine.readTicket(name,target.id),target);
    assert.equal(await engine.readTicketsRevision(name),revision);
    await Promise.all(names.slice(1).map(async n=>ok(await claim(n,rows.get(n)))));
    assert.equal(await engine.readTicketsRevision(name),revision+5);
    assert.deepEqual(JSON.parse(await readFile(path,"utf8")),legacy);
  }finally{await writeFile(path,original);}
  const historical=JSON.parse(original);
  ok(await workers.get(names[0])("team_ticket",{operation:"progress",ticket_id:historical.id,assignment_id:historical.assignments[0].id,status:"ended",outcome:"cancelled"}));
  ok(await lead("team_ticket",{operation:"end",ticket_id:historical.id}));
  ok(await claim(names[0],rows.get(names[0])));
  assert.equal((await engine.readTicket(name,historical.id)).assignments[0].outcome,"cancelled");
  assert.equal((await engine.listTickets(name)).filter(t=>t.status==="open"&&t.assignments.some(a=>a.status==="running")).length,6);
  assert.equal(host.calls.start.length,6);
});

test("six-member communication acknowledgements retain original receipt order and damaged evidence",async t=>{
  const root=await setupEnv(t),name="six-ack-durability",leadSessionId="lead-ack";
  process.env.PI_TEAM_MAX_MEMBERS="6";process.env.PI_TEAM_MAX_GLOBAL_WORKERS="6";
  const {randomUUID}=await import("node:crypto"),names=Array.from({length:6},(_,i)=>"worker-"+(i+1));
  const handles=new Map(),host=makeStubHost({
    async start(req){host.calls.start.push(req);const h={sessionId:"session-"+req.name,executionId:randomUUID(),status:"running",teamName:name,agentName:req.name};handles.set(req.name,h);return h;}
  });
  const {createTeamRuntime,registerTeamTools}=await jiti.import("./teamTools.ts");
  const {asCompatApi}=await jiti.import("./compat.ts");
  const caller=(agentName,sessionId)=>{
    const pi=makeFakePi(),runtime=createTeamRuntime(host,{agentName,teamName:name},{getSessionInfo:()=>({sessionId,cwd:root})});
    registerTeamTools(asCompatApi(pi),runtime);t.after(()=>runtime.dispose());
    return (id,params)=>pi.tools.get(id).execute("ack-fixture",{team_name:name,...params});
  };
  t.after(()=>{engine.dropBus(name);engine.dropLifecycle(name);});
  const lead=caller("team-lead",leadSessionId);
  const ok=res=>assert.notEqual(res.isError,true,JSON.stringify(res));
  ok(await lead("team_create",{description:"six acknowledgement workers",spawn:true,members:names.map(n=>({name:n,prompt:"offline fixture"}))}));
  const workers=new Map(names.map(n=>[n,caller(n,handles.get(n).sessionId)]));
  const messageId="fixture-shared-message",ack=(n,id=messageId)=>workers.get(n)("team_ticket",{operation:"ack",message_id:id});
  // All six actors independently acknowledge a shared logical message.
  await Promise.all(names.map(async n=>ok(await ack(n))));
  const store=await jiti.import("./teamTickets.ts"),file=join(engine.getTeamDir(name),"acks","receipts.jsonl");
  const original=await readFile(file,"utf8"),receipts=await store.readReceipts(name);
  assert.equal(receipts.length,6);assert.deepEqual(new Set(receipts.map(row=>row.reader)),new Set(names));
  assert.deepEqual(await store.listUnacked(name,[{messageId,readers:names}]),[]);
  // A repeated ACK/readback after a lost response must not replace the
  // original timestamp or reorder the prior durable receipt.
  await new Promise(resolve=>setTimeout(resolve,10));
  ok(await ack(names[0]));
  assert.equal(await readFile(file,"utf8"),original,"duplicate acknowledgement must preserve exact original receipt");
  const {writeFile}=await import("node:fs/promises");
  const damaged=original+'{"messageId":"unparsed historical evidence"';
  await writeFile(file,damaged);
  const denied=await ack(names[1],"new-message");
  assert.equal(denied.isError,true,"a corrupted historical receipt log cannot be overwritten as if complete");
  assert.equal(await readFile(file,"utf8"),damaged);
  assert.deepEqual(await store.listUnacked(name,[{messageId:"new-message",readers:[names[1]]}]),[{messageId:"new-message",reader:names[1]}]);
  // Restore only synthetic fixture bytes, then verify normal new ACK
  // appends without altering any earlier byte or matching first timestamp.
  const [firstLine,...rest]=original.split("\n");
  const legacyBytes=JSON.stringify({...JSON.parse(firstLine),historicalExtension:{version:1}},null,0)+"\r\n"+rest.join("\n");
  await writeFile(file,legacyBytes);
  ok(await ack(names[1],"new-message"));
  assert.ok((await readFile(file,"utf8")).startsWith(legacyBytes));
  assert.deepEqual(await store.listUnacked(name,[{messageId:"new-message",readers:[names[1]]}]),[]);
  assert.equal(host.calls.start.length,6);
});

test("terminal callback revalidates an unlinked regular-file stat during a sibling config rename",async t=>{
  if(process.platform==="win32"){t.skip("POSIX unlink/open-descriptor observation fixture");return;}
  const root=await setupEnv(t),name="completion-config-rename",host=makeStubHost();
  const config={name,createdAt:1,leadAgentId:"team-lead",leadSessionId:"lead",members:["alice","bob"].map(n=>({agentId:n,name:n,joinedAt:1,cwd:root}))};
  await engine.writeTeamFileAsync(name,config);
  const fs=await import("node:fs/promises"),{createRequire,syncBuiltinESMExports}=await import("node:module");
  const mod=createRequire(import.meta.url)("node:fs/promises"),original=mod.lstat,path=join(engine.getTeamDir(name),"config.json");
  let observed=false,armed=false;
  mod.lstat=async function(file,...args){
    if(armed&&!observed&&file===path&&args[0]?.bigint===true){
      observed=true;
      // Recreate the POSIX lookup/getattr interleaving: the inode looked
      // up at the pathname has subsequently been unlinked by an ordinary
      // sibling roster atomic rename. The descriptor observes nlink=0.
      const old=await fs.open(path,"r");
      try{
        await engine.writeTeamFileAsync(name,{...config,members:config.members.map(m=>m.name==="bob"?{...m,sessionId:"bob-session"}:m)});
        const stat=await old.stat({bigint:true});assert.equal(stat.nlink,0n);
        return stat;
      }finally{await old.close();}
    }
    return original.call(this,file,...args);
  };
  syncBuiltinESMExports();
  let runtime,env;
  try{
    const fresh=createJiti(import.meta.url,{tsconfigPaths:true,interopDefault:true,moduleCache:false,fsCache:false});
    const {createTeamRuntime}=await fresh.import("./teamTools.ts");
    runtime=createTeamRuntime(host,{agentName:"team-lead",teamName:name},{getSessionInfo:()=>({sessionId:"lead",cwd:root})});
    t.after(()=>{runtime.dispose();engine.dropBus(name);engine.dropLifecycle(name);});
    env=runtime.envFor(name);await env.directory;
    const handle={sessionId:"alice-session",sessionFile:"/tmp/alice.jsonl",executionId:"11111111-1111-4111-8111-111111111111",teamName:name,agentName:"alice",status:"aborted",result:"partial"};
    await env.lifecycle.adopt("alice",{...handle,initialStatus:"running"});
    armed=true;
    await runtime.handleFinish(name,handle,["team-lead"]);
  }finally{mod.lstat=original;syncBuiltinESMExports();}
  assert.equal(observed,true,"fixture must cross the actual metadata read boundary");
  assert.equal((await env.lifecycle.get("alice")).completionReceipt?.status,"aborted");
  assert.equal((await engine.readTeamFileAsync(name)).members.find(m=>m.name==="bob").sessionId,"bob-session");
  const {captureMailboxDirectoryScope}=await jiti.import("./ordinaryMailboxScope.ts");
  const alias=join(root,"untrusted-config-alias");
  await fs.link(path,alias);
  try{await assert.rejects(()=>captureMailboxDirectoryScope(name),/Invalid team metadata/);}
  finally{await fs.unlink(alias);}
  await fs.rename(path,alias);await fs.symlink(alias,path);
  try{await assert.rejects(()=>captureMailboxDirectoryScope(name),/Invalid team metadata/);}
  finally{await fs.unlink(path);await fs.rename(alias,path);}
});
