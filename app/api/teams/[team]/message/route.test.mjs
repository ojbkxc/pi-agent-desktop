import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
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
const engine = await jiti.import("@/lib/team-engine/index.ts");

function makePost(body) {
  return new Request("http://127.0.0.1:30141/api/teams/msg-team/message", {
    method: "POST",
    headers: { "content-type": "application/json", host: "127.0.0.1:30141" },
    body: JSON.stringify(body),
  });
}

test("POST /api/teams/[team]/message handles followup, steer fallback, interrupt, @idle, and validation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), `pi-team-msg-route-${process.pid}-`));
  const prevDir = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  const teamName = "msg-team";
  const steered = [];
  const stopped = [];
  const wakeEntered=Promise.withResolvers(),wakeRelease=Promise.withResolvers();
  let wakeCount=0;
  const host = {
    kind: "stub",
    async start() { return { sessionId: "s-new", status: "running" }; },
    async revive(req) { return { sessionId: req.sessionId, status: "running", resumed: true }; },
    async get() { return null; },
    async steer(sessionId, text) { steered.push({ sessionId, text }); },
    async stop(sessionId) { stopped.push(sessionId); },
    async wake() { if(++wakeCount===1){wakeEntered.resolve();await wakeRelease.promise;}return true; },
    onFinish() { return () => {}; },
  };
  const prevHost = engine.getInjectedHost();
  engine.setInjectedHost(host);
  t.after(async () => {
    wakeRelease.resolve();
    engine.dropLifecycle(teamName);
    engine.dropBus(teamName);
    engine.setInjectedHost(prevHost);
    if (prevDir === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = prevDir;
    await rm(root, { recursive: true, force: true });
  });

  await engine.writeTeamFileAsync(teamName, {
    name: teamName,
    createdAt: Date.now(),
    leadAgentId: "team-lead",
    members: [
      { agentId: "team-lead", name: "team-lead", joinedAt: Date.now(), cwd: root },
      { agentId: "alice", name: "alice", sessionId: "s-alice", joinedAt: Date.now(), cwd: root },
    ],
  });
  const lc = engine.getLifecycle(teamName, host);
  await lc.adopt("alice", { sessionId: "s-alice" });
  await lc.markRunning("alice");

  // Group steer rejected with 400
  const badGroup = await route.POST(makePost({ to: "@idle", text: "hi", mode: "steer" }), {
    params: Promise.resolve({ team: teamName }),
  });
  assert.equal(badGroup.status, 400);

  // Unknown member returns 404
  const unknown = await route.POST(makePost({ to: "ghost", text: "hi" }), {
    params: Promise.resolve({ team: teamName }),
  });
  assert.equal(unknown.status, 404);

  // Steer while running uses host.steer
  const steerRes = await route.POST(makePost({ to: "alice", text: "course correct", mode: "steer" }), {
    params: Promise.resolve({ team: teamName }),
  });
  assert.equal(steerRes.status, 200);
  const steerJson = await steerRes.json();
  assert.equal(steerJson.modeUsed, "steer");
  assert.equal(steered.length, 1);

  // Interrupt stops then sends followup
  let responded=false;
  const interrupt=route.POST(makePost({to:"alice",text:"stop and pivot",mode:"interrupt"}),{
    params:Promise.resolve({team:teamName}),
  }).then(response=>{responded=true;return response;});
  await Promise.race([wakeEntered.promise,interrupt.then(response=>{throw Error("Interrupt returned before its guarded host wake: "+response.status);})]);
  await new Promise(resolve=>setImmediate(resolve));
  try{assert.equal(responded,false,"human response must wait for mailbox wake and claim");}
  finally{wakeRelease.resolve();}
  const intRes=await interrupt;
  assert.equal(intRes.status, 200);
  const intJson = await intRes.json();
  assert.equal(intJson.interrupted, true);
  assert.equal(stopped.length, 1);

  // Followup while idle falls back from steer honestly
  await lc.markIdle("alice");
  const fallbackRes = await route.POST(makePost({ to: "alice", text: "check in", mode: "steer" }), {
    params: Promise.resolve({ team: teamName }),
  });
  assert.equal(fallbackRes.status, 200);
  const fallbackJson = await fallbackRes.json();
  assert.equal(fallbackJson.modeUsed, "followup");
  assert.ok(fallbackJson.fallbackReason);
});
