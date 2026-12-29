import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const runtime = await jiti.import("./agent-teams-unattended-runtime.ts");
const { runUnattendedSweep } = runtime;
const { DEFAULT_UNATTENDED_CONFIG } = await jiti.import("./agent-teams-unattended.ts");

const NOW = 1_000_000_000_000;
const baseConfig = { ...DEFAULT_UNATTENDED_CONFIG };

function makeDeps({ config = baseConfig, state = { approvalNudges: {}, failureNudges: {} }, input, deliverResult = { ok: true } } = {}) {
  const calls = { delivered: [], notified: [], written: [] };
  let savedState = state;
  return {
    calls,
    now: () => NOW,
    readState: () => ({ config, state: savedState, filePath: "/tmp/teams-fallback.json" }),
    writeState: (next, filePath) => { savedState = structuredClone(next); calls.written.push({ state: structuredClone(next), filePath }); },
    collect: async () => input,
    deliver: async (sessionId, message) => { calls.delivered.push({ sessionId, message }); return deliverResult; },
    notify: async (event) => calls.notified.push(event),
    log: () => {},
  };
}

const awaitingPlan = {
  teamName: "alpha", planId: "p1", revision: 1, sessionId: "lead-1",
  updatedAt: NOW - 11 * 60_000, members: [],
};

test("a stuck approval is nudged to the lead, notified, and recorded", async () => {
  const deps = makeDeps({ input: { awaitingPlans: [awaitingPlan], failedAssignments: [], skippedTeams: [] } });
  const result = await runUnattendedSweep(deps);

  assert.deepEqual(result, { actions: 1, nudged: 1, failed: 0, notified: 0 });
  assert.equal(deps.calls.delivered.length, 1);
  assert.equal(deps.calls.delivered[0].sessionId, "lead-1");
  assert.match(deps.calls.delivered[0].message, /无人值守提醒/);
  assert.equal(deps.calls.notified.length, 1);
  assert.equal(deps.calls.notified[0].kind, "nudged");
  assert.equal(deps.calls.written.length, 2);
  assert.equal(deps.calls.written[0].state.approvalNudges.p1, 1);
});

test("no actions means no delivery, no notification, and no write", async () => {
  const deps = makeDeps({ input: { awaitingPlans: [], failedAssignments: [], skippedTeams: [] } });
  const result = await runUnattendedSweep(deps);
  assert.deepEqual(result, { actions: 0, nudged: 0, failed: 0, notified: 0 });
  assert.deepEqual(deps.calls.delivered, []);
  assert.deepEqual(deps.calls.notified, []);
  assert.deepEqual(deps.calls.written, []);
});

test("an undeliverable nudge is flagged for a human and still recorded (no per-tick spam)", async () => {
  const deps = makeDeps({
    input: { awaitingPlans: [awaitingPlan], failedAssignments: [], skippedTeams: [] },
    deliverResult: { ok: false, reason: "找不到 lead 会话文件（可能已被删除）" },
  });
  const result = await runUnattendedSweep(deps);

  assert.deepEqual(result, { actions: 1, nudged: 0, failed: 1, notified: 0 });
  assert.equal(deps.calls.notified.length, 1);
  assert.equal(deps.calls.notified[0].kind, "needs-human");
  assert.match(deps.calls.notified[0].detail, /需人工|人工处理/);
  // The ledger still advances so the same nudge is not re-sent every tick.
  assert.equal(deps.calls.written[0].state.approvalNudges.p1, 1);
  assert.match(deps.calls.written[0].state.manualNeeds["plan:p1"].reason, /未确认/);
  assert.match(deps.calls.written.at(-1).state.manualNeeds["plan:p1"].reason, /找不到/);
});

test("exhausted retries notify the user and never re-deliver", async () => {
  const state = { approvalNudges: {}, failureNudges: { t1: { attempts: 2, lastAssignmentId: "a2", exhaustedNotified: false } } };
  const deps = makeDeps({
    state,
    config: { ...baseConfig, maxFailureRetries: 2 },
    input: {
      awaitingPlans: [],
      failedAssignments: [{
        teamName: "alpha", sessionId: "lead-1", ticketId: "t1", ticketSubject: "登录",
        assignmentId: "a3", member: "w1", providerId: "p", modelId: "m", error: "boom", updatedAt: NOW - 1000,
      }],
      skippedTeams: [],
    },
  });
  const result = await runUnattendedSweep(deps);

  assert.deepEqual(result, { actions: 1, nudged: 0, failed: 0, notified: 1 });
  assert.deepEqual(deps.calls.delivered, []);
  assert.equal(deps.calls.notified[0].kind, "exhausted");
  assert.ok(deps.calls.written[0].state.manualNeeds["ticket:t1"]);
});

test("D4-6: a new failure on an exhausted ticket refreshes the ledger without any push or delivery", async () => {
  const state = { approvalNudges: {}, failureNudges: { t1: { attempts: 3, lastAssignmentId: "a3", exhaustedNotified: true } } };
  const deps = makeDeps({
    state,
    config: { ...baseConfig, maxFailureRetries: 2 },
    input: {
      awaitingPlans: [],
      failedAssignments: [{
        teamName: "alpha", sessionId: "lead-1", ticketId: "t1", ticketSubject: "登录",
        assignmentId: "a4", member: "w1", providerId: "p", modelId: "m", error: "boom again", updatedAt: NOW - 1000,
      }],
      skippedTeams: [],
    },
  });
  const result = await runUnattendedSweep(deps);

  // Ledger refresh counts as an action, but it neither delivers to the lead
  // (no nudge, 反轰炸) nor pushes (no notify — anti-spam design intact).
  assert.deepEqual(result, { actions: 1, nudged: 0, failed: 0, notified: 0 });
  assert.deepEqual(deps.calls.delivered, []);
  assert.deepEqual(deps.calls.notified, []);
  // The manualNeeds entry is refreshed with the new timestamp and reason, so a
  // user-cleared entry comes back and a stale one stops being frozen.
  const entry = deps.calls.written[0].state.manualNeeds["ticket:t1"];
  assert.ok(entry, "刷新后条目必须在");
  assert.equal(entry.at, NOW);
  assert.match(entry.reason, /累计 4 次/);  // The exhausted ledger keeps advancing so the same assignment never re-fires.
  assert.equal(deps.calls.written[0].state.failureNudges.t1.lastAssignmentId, "a4");
  assert.equal(deps.calls.written[0].state.failureNudges.t1.exhaustedNotified, true);
});

test("an overrunning sweep is not re-entered by the next tick (D3-2)", async () => {
  const deps = makeDeps({ input: { awaitingPlans: [awaitingPlan], failedAssignments: [], skippedTeams: [] } });
  let releaseDeliver;
  let markEntered;
  const entered = new Promise((resolve) => { markEntered = resolve; });
  // 一轮拖过 60s 的最小复现：deliver 挂起（线上对应复活 lead / 慢 MCP / 慢推送）。
  deps.deliver = (sessionId, message) => new Promise((resolve) => {
    deps.calls.delivered.push({ sessionId, message });
    releaseDeliver = () => resolve({ ok: true });
    markEntered();
  });

  const first = runUnattendedSweep(deps);
  await entered;
  // 第一轮还在途（账本尚未落盘），下一个 tick 重入：必须被护栏跳过，
  // 否则会在旧账本上重复决策、向 lead 重复投递同一提醒。
  const second = await runUnattendedSweep(deps);
  assert.deepEqual(second, { actions: 0, nudged: 0, failed: 0, notified: 0 });

  releaseDeliver();
  const result = await first;

  assert.deepEqual(result, { actions: 1, nudged: 1, failed: 0, notified: 0 });
  assert.equal(deps.calls.delivered.length, 1, "护栏生效时不得重复投递同一提醒");
});

test("the in-flight guard clears after a sweep settles, so the next tick runs (D3-2)", async () => {
  const deps = makeDeps({ input: { awaitingPlans: [awaitingPlan], failedAssignments: [], skippedTeams: [] } });
  await runUnattendedSweep(deps);
  assert.equal(deps.calls.delivered.length, 1);

  // 护栏必须已放开：新一轮照常决策（这里给空账本，同一 plan/revision 会照常再提醒——
  // 若护栏卡死不释放，这轮会返回零动作，永久哑火）。
  const again = makeDeps({ input: { awaitingPlans: [awaitingPlan], failedAssignments: [], skippedTeams: [] } });
  const result = await runUnattendedSweep(again);
  assert.deepEqual(result, { actions: 1, nudged: 1, failed: 0, notified: 0 }, "护栏必须释放，不得永久哑火");
  assert.equal(again.calls.delivered.length, 1);
});

test("durable admission precedes delivery; crash window never automatically replays a nudge", async () => {
  const input = { awaitingPlans: [awaitingPlan, { ...awaitingPlan, planId: "p2" }], failedAssignments: [], skippedTeams: [] };
  const deps = makeDeps({ input });
  const normalDeliver = deps.deliver;
  let checkpoint;
  deps.deliver = async (...args) => {
    checkpoint = structuredClone(deps.readState().state);
    assert.equal(checkpoint.approvalNudges.p1, 1);
    assert.equal(checkpoint.approvalNudges.p2, undefined, "unstarted work must not be reserved");
    assert.match(checkpoint.manualNeeds["plan:p1"].reason, /未确认/);
    return normalDeliver(...args);
  };
  // Simulate a crash after the first dispatch by failing final persistence.
  const save = deps.writeState;
  let writeCount = 0;
  deps.writeState = (...args) => {
    if (++writeCount === 2) throw new Error("simulated crash before acknowledgement");
    save(...args);
  };
  await assert.rejects(runUnattendedSweep(deps), /simulated crash/);
  const resumed = makeDeps({ input, state: checkpoint });
  const result = await runUnattendedSweep(resumed);
  assert.equal(result.nudged, 1, "only the second, unstarted action is dispatched");
  assert.equal(resumed.calls.delivered.length, 1);
  assert.equal(resumed.readState().state.approvalNudges.p2, 1);
  assert.match(resumed.readState().state.manualNeeds["plan:p1"].reason, /未确认/);
});

test("failed admission persistence prevents any dispatch", async () => {
  const deps = makeDeps({ input: { awaitingPlans: [awaitingPlan], failedAssignments: [], skippedTeams: [] } });
  deps.writeState = () => { throw new Error("disk unavailable"); };
  await assert.rejects(runUnattendedSweep(deps), /disk unavailable/);
  assert.equal(deps.calls.delivered.length, 0);
});

test("turning unattended off mid-sweep prevents later deliveries", async () => {
  const config = { ...baseConfig };
  const input = { awaitingPlans: [awaitingPlan, { ...awaitingPlan, planId: "p2" }], failedAssignments: [], skippedTeams: [] };
  const deps = makeDeps({ input, config });
  const deliver = deps.deliver;
  deps.deliver = async (...args) => {
    const result = await deliver(...args);
    config.enabled = false;
    return result;
  };
  const result = await runUnattendedSweep(deps);
  assert.equal(result.actions, 1);
  assert.equal(deps.calls.delivered.length, 1);
  assert.equal(deps.readState().state.approvalNudges.p2, undefined);
});

test("a pending approval removed during the first delivery is not dispatched or recorded", async () => {
  const input = { awaitingPlans: [awaitingPlan, { ...awaitingPlan, planId: "p2" }], failedAssignments: [], skippedTeams: [] };
  const deps = makeDeps({ input });
  const deliver = deps.deliver;
  deps.deliver = async (...args) => {
    const result = await deliver(...args);
    input.awaitingPlans = [];
    return result;
  };
  const result = await runUnattendedSweep(deps);
  assert.equal(result.actions, 1);
  assert.equal(deps.calls.delivered.length, 1);
  assert.equal(deps.readState().state.approvalNudges.p2, undefined);
});

test("a changed timeout suppresses the previously eligible second plan", async () => {
  const config = { ...baseConfig };
  const input = { awaitingPlans: [awaitingPlan, { ...awaitingPlan, planId: "p2" }], failedAssignments: [], skippedTeams: [] };
  const deps = makeDeps({ input, config });
  const deliver = deps.deliver;
  deps.deliver = async (...args) => {
    const result = await deliver(...args);
    config.approvalTimeoutMs = 60 * 60_000;
    return result;
  };
  const result = await runUnattendedSweep(deps);
  assert.equal(result.actions, 1);
  assert.equal(deps.calls.delivered.length, 1);
  assert.equal(deps.readState().state.approvalNudges.p2, undefined);
});

test("a changed plan revision or lead identity waits for a fresh sweep", async () => {
  for (const changed of [{ revision: 2 }, { sessionId: "lead-replaced" }]) {
    const input = { awaitingPlans: [awaitingPlan, { ...awaitingPlan, planId: "p2" }], failedAssignments: [], skippedTeams: [] };
    const deps = makeDeps({ input });
    const deliver = deps.deliver;
    deps.deliver = async (...args) => {
      const result = await deliver(...args);
      input.awaitingPlans = [{ ...awaitingPlan, planId: "p2", ...changed }];
      return result;
    };
    const result = await runUnattendedSweep(deps);
    assert.equal(result.actions, 1);
    assert.equal(deps.calls.delivered.length, 1);
    assert.equal(deps.readState().state.approvalNudges.p2, undefined);
  }
});

test("a replaced failed assignment is not admitted under the old candidate", async () => {
  const failed = {
    teamName: "alpha", sessionId: "lead-1", ticketId: "t1", ticketSubject: "task",
    assignmentId: "a1", member: "w1", providerId: "p", modelId: "m", error: "boom", updatedAt: NOW - 1000,
  };
  const input = { awaitingPlans: [awaitingPlan], failedAssignments: [failed], skippedTeams: [] };
  const deps = makeDeps({ input });
  const deliver = deps.deliver;
  deps.deliver = async (...args) => {
    const result = await deliver(...args);
    input.failedAssignments = [{ ...failed, assignmentId: "a2", updatedAt: NOW }];
    return result;
  };
  const result = await runUnattendedSweep(deps);
  assert.equal(result.actions, 1);
  assert.equal(deps.calls.delivered.length, 1);
  assert.equal(deps.readState().state.failureNudges.t1, undefined);
});

test("authoritative team admission blocks automatic approval without consuming retry budget",async()=>{
  const deps=makeDeps({input:{awaitingPlans:[awaitingPlan],failedAssignments:[],skippedTeams:[]}});
  deps.admit=async(team,session)=>{assert.equal(team,"alpha");assert.equal(session,"lead-1");return false;};
  assert.deepEqual(await runUnattendedSweep(deps),{actions:0,nudged:0,failed:0,notified:0});
  assert.deepEqual(deps.calls.written,[]);
  assert.deepEqual(deps.calls.delivered,[]);
});
