import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { createOwnedWorkerObservationPort } = await jiti.import("./owned-worker-observer.ts");

const scope = {sessionId: "child", parentSessionId: "lead", parentToolCallId: "pi-team:one"};

function installRegistry(t) {
  const previous = {
    __piSubagentRuns: globalThis.__piSubagentRuns,
    __piSessions: globalThis.__piSessions,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  });
  delete globalThis.__piSubagentRuns;
  delete globalThis.__piSessions;
}

function fixture(t) {
  installRegistry(t);
  let running = true;
  let alive = true;
  const stored = {run: {...scope, status: "running"}, active: true, abortRequested: false};
  const wrapper = {
    sessionId: scope.sessionId,
    isAlive: () => alive,
    isRunning: () => running,
  };
  globalThis.__piSubagentRuns = new Map([[scope.sessionId, stored]]);
  globalThis.__piSessions = new Map([[scope.sessionId, wrapper]]);
  return {
    stored, wrapper,
    setRunning: (value) => {running = value;},
    setAlive: (value) => {alive = value;},
  };
}

test("owned observation only peeks; absence is unavailable without registry initialization", (t) => {
  installRegistry(t);
  const port = createOwnedWorkerObservationPort();
  assert.deepEqual(port.bind(scope), { status: "unavailable", reason: "missing-run" });
  assert.equal(Object.hasOwn(globalThis, "__piSubagentRuns"), false);
  assert.equal(Object.hasOwn(globalThis, "__piSessions"), false);
  assert.deepEqual(port.observe({}), {status:"unavailable", reason:"unknown-lease"});
  assert.deepEqual(Object.keys(port).sort(), ["bind","observe"]);
});

test("matching local run and host supply independent evidence, never delivery or acceptance", (t) => {
  const { stored, setRunning, setAlive } = fixture(t);
  const port = createOwnedWorkerObservationPort();
  for (const wrong of [{...scope,parentSessionId:"another"},{...scope,parentToolCallId:"pi-team:other"}]) {
    assert.deepEqual(port.bind(wrong), {status:"unavailable", reason:"scope-mismatch"});
  }
  const bound = port.bind(scope);
  assert.equal(bound.status, "bound");
  const { lease } = bound;
  const before = structuredClone(stored);
  const active = port.observe(lease);
  assert.deepEqual(active, {
    status:"observed", scope, authority:"process-local", attemptId:null,
    delivery:"unknown", host:"alive", sessionActivity:"busy", activity:"unknown", runPhase:"active",
    settlement:null, cancellation:"not-observed", acceptance:"unknown",
  });
  assert.deepEqual(stored, before, "observation must not mutate runtime");
  setRunning(false);
  stored.abortRequested = true;
  const idle = port.observe(lease);
  assert.equal(idle.sessionActivity, "idle");
  assert.equal(idle.activity, "unknown");
  assert.equal(idle.host, "alive");
  assert.equal(idle.runPhase, "active");
  assert.equal(idle.cancellation, "requested");
  assert.equal(idle.settlement, null, "idle/cancel request is not settlement");
  setAlive(false);
  stored.active = false;
  stored.run.status = "interrupted";
  const lost = port.observe(lease);
  assert.deepEqual([lost.host, lost.sessionActivity, lost.activity, lost.runPhase, lost.settlement], ["unknown","unknown","unknown","unknown",null]);
  assert.equal(lost.delivery, "unknown");
  assert.equal(lost.acceptance, "unknown");
});

test("only an exact local run's explicit settlement may be observed; result contents are never exposed", (t) => {
  const { stored, setRunning } = fixture(t);
  const port = createOwnedWorkerObservationPort();
  const { lease } = port.bind(scope);
  setRunning(false);
  stored.run.status = "completed";
  assert.equal(port.observe(lease).settlement, null, "status without completion timestamp is not evidence");
  stored.run.completedAt = "2026-01-01T00:01:00.000Z";
  stored.run.result = "private worker result";
  const observed = port.observe(lease);
  assert.deepEqual(observed.settlement, {outcome:"completed", completedAt:stored.run.completedAt,resultReported:true});
  assert.equal(observed.runPhase,"settled");
  assert.equal(observed.host,"alive");
  assert.equal(observed.acceptance,"unknown");
  assert.equal(observed.attemptId,null);
  assert.doesNotMatch(JSON.stringify(observed), /private worker result/);
  assert.deepEqual(globalThis.__piSubagentRuns.get(scope.sessionId), stored);
});

test("same session after resume/late completion, replaced wrapper and serialized lease do not prove continuity", (t) => {
  const { stored, wrapper } = fixture(t);
  const port = createOwnedWorkerObservationPort();
  const {lease} = port.bind(scope);
  assert.deepEqual(port.observe(JSON.parse(JSON.stringify(lease))), {status:"unavailable",reason:"unknown-lease"});
  globalThis.__piSessions.set(scope.sessionId, {...wrapper});
  assert.equal(port.observe(lease).host,"unknown", "different wrapper is not attributed to old binding");
  globalThis.__piSessions.set(scope.sessionId, wrapper);
  assert.equal(port.observe(lease).host,"unknown", "old wrapper cannot regain authority after observed replacement");

  const replacement = {run:{...scope,status:"running"}, active:true, abortRequested:false};
  globalThis.__piSubagentRuns.set(scope.sessionId, replacement);
  stored.run.status = "completed";
  stored.run.completedAt = "2026-01-01T00:01:00.000Z";
  assert.deepEqual(port.observe(lease), {status:"unavailable",reason:"superseded"});
  // An explicit new read binding can observe the new local execution, but does
  // not claim the old attempt ID or restart any run.
  const next = port.bind(scope);
  assert.equal(next.status,"bound");
  assert.equal(port.observe(next.lease).runPhase,"active");
  assert.equal(port.observe(next.lease).settlement,null);
  assert.equal(port.observe(next.lease).attemptId,null);
  globalThis.__piSubagentRuns.delete(scope.sessionId);
  assert.deepEqual(port.observe(next.lease), {status:"unavailable",reason:"superseded"});
  globalThis.__piSubagentRuns.set(scope.sessionId, replacement);
  assert.deepEqual(port.observe(next.lease), {status:"unavailable",reason:"unknown-lease"},
    "revoked lease does not resurrect from an ABA registry change");
});
