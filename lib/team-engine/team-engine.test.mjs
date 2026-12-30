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
  assert.notEqual((await lead()).isError,true,"a real desktop owner marker remains supported");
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
