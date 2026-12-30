import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { linkDirectory, fileSymlinkSkip } from "../scripts/test-platform.mjs";
import { createE2EServerEnv } from "../scripts/e2e-server-env.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const reader = await jiti.import("./session-reader.ts");
const scanner = await jiti.import("./session-list-scanner.ts");
const list = await jiti.import("../app/api/sessions/route.ts");
const route = await jiti.import("../app/api/sessions/[id]/route.ts");
const keys = ["NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV", "PI_AGENT_INDEPENDENT_DEV", "PI_INDEPENDENT_DATA_ROOT", "PI_AGENT_HOME", "PI_CODING_AGENT_DIR", "HOME", "USERPROFILE", "XDG_DATA_HOME"];

function reset() {
  reader.invalidateSessionListCache();
  scanner.resetSessionScanIndexForTests();
  globalThis.__piSessionPathCache = undefined;
  globalThis.__piPathToSessionIdCache = undefined;
}
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "pixh-isolated-session-storage-"));
  const profile = join(root, "independent");
  const home = join(profile, "home");
  const agent = join(home, ".pi", "agent");
  const sessions = join(agent, "sessions");
  const stable = join(root, "compatible", ".pi", "agent", "sessions", "--project--");
  await mkdir(stable, { recursive: true });
  await mkdir(join(sessions, "--own--"), { recursive: true });
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    PI_AGENT_INDEPENDENT_DEV: "1", NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV: "0", PI_INDEPENDENT_DATA_ROOT: profile,
    PI_AGENT_HOME: home, PI_CODING_AGENT_DIR: agent, HOME: home,
    USERPROFILE: home, XDG_DATA_HOME: join(home, ".local", "share"),
  });
  reset();
  t.after(async () => {
    reset();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  async function transcript(dir, id, marker, parentSession, cwd = root) {
    const path = join(dir, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
    const timestamp = "2026-01-01T00:00:00.000Z";
    const header = { type: "session", version: 3, id, timestamp, cwd, ...(parentSession ? { parentSession } : {}) };
    const message = { type: "message", id: "fixture-entry", parentId: null, timestamp, message: { role: "user", content: [{ type: "text", text: marker }], timestamp: Date.parse(timestamp) } };
    const bytes = Buffer.from(`${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
    await writeFile(path, bytes);
    return { id, path, bytes };
  }
  return { root, profile, home, agent, sessions, stable, transcript, own: join(sessions, "--own--") };
}
const request = (path, method = "GET") => new Request(`http://localhost${path}`, { method, headers: { Host: "localhost" } });
const params = id => ({ params: Promise.resolve({ id }) });

test("independent actual session catalogue and detail refuse compatible transcripts through nested directory links", async t => {
  const f = await fixture(t);
  const local = await f.transcript(f.own, "owned-session", "owned synthetic");
  const foreign = await f.transcript(f.stable, "foreign-session", "compatible synthetic");
  await linkDirectory(f.stable, join(f.sessions, "--linked--"));
  const response = await list.GET(request("/api/sessions?force=1"));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.sessions.map(item => item.id), [local.id]);
  assert.equal((await route.GET(request(`/api/sessions/${foreign.id}`), params(foreign.id))).status, 404);
  const removed = await route.DELETE(request(`/api/sessions/${foreign.id}`, "DELETE"), params(foreign.id));
  assert.equal(removed.status, 404);
  assert.deepEqual(await readFile(foreign.path), foreign.bytes);
  assert.equal((await route.GET(request(`/api/sessions/${local.id}`), params(local.id))).status, 200);
});

test("independent rejects hard-linked transcript even on targeted lookup, without touching compatible bytes", async t => {
  const f = await fixture(t);
  const foreign = await f.transcript(f.stable, "hardlink-session", "stable hardlink fixture");
  const linked = join(f.own, basename(foreign.path));
  await link(foreign.path, linked);
  reader.cacheSessionPath(foreign.id, linked);
  assert.equal(await reader.resolveSessionPath(foreign.id), null);
  assert.equal((await route.GET(request(`/api/sessions/${foreign.id}`), params(foreign.id))).status, 404);
  assert.equal((await route.DELETE(request(`/api/sessions/${foreign.id}`, "DELETE"), params(foreign.id))).status, 404);
  assert.deepEqual(await readFile(foreign.path), foreign.bytes);
  assert.deepEqual(await readFile(linked), foreign.bytes);
  const body = await (await list.GET(request("/api/sessions?summary=1"))).json();
  assert.deepEqual(body.sessions, []);
});

test("warm catalogue and targeted cache revalidate a redirected project directory, compatible retains linked behaviour", async t => {
  const f = await fixture(t);
  const local = await f.transcript(f.own, "same-session", "private original");
  const foreign = await f.transcript(f.stable, local.id, "compatible replacement");
  const first = await (await list.GET(request("/api/sessions?force=1"))).json();
  assert.deepEqual(first.sessions.map(item => item.id), [local.id]);
  assert.equal(await reader.resolveSessionPath(local.id), local.path);
  await rename(f.own, join(f.root, "retained-private"));
  await linkDirectory(f.stable, f.own);
  const warm = await (await list.GET(request("/api/sessions"))).json();
  assert.deepEqual(warm.sessions, []);
  assert.equal((await route.GET(request(`/api/sessions/${local.id}`), params(local.id))).status, 404);
  assert.equal((await route.DELETE(request(`/api/sessions/${local.id}`, "DELETE"), params(local.id))).status, 404);
  assert.deepEqual(await readFile(foreign.path), foreign.bytes);
  assert.deepEqual(await readFile(join(f.root, "retained-private", basename(local.path))), local.bytes);
  // Compatibility-only control: same temporary tree is intentionally linked.
  delete process.env.PI_AGENT_INDEPENDENT_DEV;
  reset();
  const compatible = await (await list.GET(request("/api/sessions?force=1"))).json();
  assert.deepEqual(compatible.sessions.map(item => item.id), [local.id]);
  assert.equal((await route.GET(request(`/api/sessions/${local.id}`), params(local.id))).status, 200);
});

test("independent deletion never reparents a compatible transcript linked as a sibling", { skip: fileSymlinkSkip }, async t => {
  const f = await fixture(t);
  const local = await f.transcript(f.own, "parent-session", "private parent");
  const foreign = await f.transcript(f.stable, "foreign-child", "stable child", local.path);
  const linked = join(f.own, basename(foreign.path));
  await symlink(foreign.path, linked, "file");
  assert.equal(await reader.resolveSessionPath(foreign.id), null);
  assert.equal((await route.GET(request(`/api/sessions/${foreign.id}`), params(foreign.id))).status, 404);
  const response = await route.DELETE(request(`/api/sessions/${local.id}`, "DELETE"), params(local.id));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, folderTrashed: false });
  await assert.rejects(readFile(local.path), { code: "ENOENT" });
  assert.deepEqual(await readFile(foreign.path), foreign.bytes);
  assert.deepEqual(await readFile(linked), foreign.bytes);
});

test("independent session-root redirection refuses catalogue and pending index write without entering compatible storage", async t => {
  const f = await fixture(t);
  const local = await f.transcript(f.own, "owned-session", "private fixture");
  const foreign = await f.transcript(f.stable, "foreign-session", "stable fixture");
  assert.equal((await list.GET(request("/api/sessions?force=1"))).status, 200);
  const stableAgent = join(f.root, "compatible", ".pi", "agent");
  // The original profile agent path is replaced by a compatible directory link.
  // No actual user profile is involved.
  await rename(f.agent, join(f.root, "retained-agent"));
  await linkDirectory(stableAgent, f.agent);
  scanner.flushSessionScanIndexForTests();
  await assert.rejects(readFile(join(stableAgent, "pi-web-session-index-independent-v1.json")), { code: "ENOENT" });
  const result = await list.GET(request("/api/sessions?force=1"));
  assert.equal(result.status, 409);
  assert.equal((await route.GET(request(`/api/sessions/${local.id}`), params(local.id))).status, 404);
  assert.equal((await route.DELETE(request(`/api/sessions/${foreign.id}`, "DELETE"), params(foreign.id))).status, 404);
  assert.deepEqual(await readFile(foreign.path), foreign.bytes);
});

test("compiled independent marker alone keeps storage isolation when runtime marker is absent", async t => {
  const f=await fixture(t);
  delete process.env.PI_AGENT_INDEPENDENT_DEV;
  process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV="1";
  reset();
  const foreign=await f.transcript(f.stable,"compiled-foreign","compatible fixture");
  await linkDirectory(f.stable,join(f.sessions,"--foreign--"));
  assert.deepEqual((await (await list.GET(request("/api/sessions?force=1"))).json()).sessions,[]);
  assert.equal((await route.GET(request(`/api/sessions/${foreign.id}`),params(foreign.id))).status,404);
  assert.equal((await route.DELETE(request(`/api/sessions/${foreign.id}`,"DELETE"),params(foreign.id))).status,404);
  assert.deepEqual(await readFile(foreign.path),foreign.bytes);
});

const forkRoute = await jiti.import("../app/api/sessions/[id]/fork/route.ts");
const continueRoute = await jiti.import("../app/api/sessions/[id]/continue-in-project/route.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const post = (id, action, body) => new Request(`http://localhost/api/sessions/${id}/${action}`, {
  method: "POST", headers: { Host: "localhost", "Content-Type": "application/json" }, body: JSON.stringify(body),
});

test("independent fork/side cannot use a retained live wrapper to write a copy into compatible storage", async t => {
  const f = await fixture(t);
  const source = await f.transcript(f.stable, "foreign-live", "stable source");
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([[source.id, {
    isAlive: () => true, isRunning: () => true, sessionFile: source.path,
    inner: { sessionManager: { getLeafId: () => "fixture-entry" } },
  }]]);
  t.after(() => { globalThis.__piSessions = previous; });
  for (const body of [{}, { side: true }]) {
    const result = await forkRoute.POST(post(source.id, "fork", body), params(source.id));
    assert.deepEqual(await readdir(f.stable), [basename(source.path)]);
    assert.equal(result.status, 404);
    assert.deepEqual(await readFile(source.path), source.bytes);
  }
});

test("independent chat continuation refuses linked destination before creating any compatible copy", async t => {
  const f = await fixture(t);
  const chat = join(f.agent, "chats", "fixture-chat");
  const cwd = join(f.root, "target-project");
  await mkdir(chat, { recursive: true });
  await mkdir(cwd);
  const source = await f.transcript(f.own, "private-chat", "private chat", undefined, chat);
  const stable = await f.transcript(f.stable, "stable-existing", "stable original");
  const destination = SessionManager.create(cwd).getSessionDir();
  await linkDirectory(f.stable, destination);
  const response = await continueRoute.POST(post(source.id, "continue-in-project", { cwd }), params(source.id));
  assert.deepEqual(await readdir(f.stable), [basename(stable.path)]);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /storage ownership changed/);
  assert.deepEqual(await readFile(source.path), source.bytes);
  assert.deepEqual(await readFile(stable.path), stable.bytes);
});

test("owned independent sidebar fork, side and chat continuation actually publish ordinary selectable copies", async t => {
  const f = await fixture(t);
  const chat = join(f.agent, "chats", "fixture-chat");
  const cwd = join(f.root, "target-project");
  await mkdir(chat, { recursive: true });
  await mkdir(cwd);
  const source = await f.transcript(f.own, "private-source", "private source", undefined, chat);
  const { lstat } = await import("node:fs/promises");
  for (const body of [{}, { side: true }]) {
    const result = await forkRoute.POST(post(source.id, "fork", body), params(source.id));
    assert.equal(result.status, 200);
    const value = await result.json();
    assert.notEqual(value.sessionId, source.id);
    assert.equal((await lstat(value.session.path)).nlink, 1);
    assert.equal(await reader.resolveSessionPath(value.sessionId), value.session.path);
  }
  const continued = await continueRoute.POST(post(source.id, "continue-in-project", { cwd }), params(source.id));
  assert.equal(continued.status, 200);
  const value = await continued.json();
  assert.equal((await lstat(value.path)).nlink, 1);
  assert.equal(await reader.resolveSessionPath(value.sessionId), value.path);
  assert.equal((await route.GET(request(`/api/sessions/${value.sessionId}`), params(value.sessionId))).status, 200);
  assert.deepEqual(await readFile(source.path), source.bytes);
  assert.deepEqual(await readdir(f.stable), []);
});

test("prepared independent continuation revalidates publication and never cleans a same-named compatible staging directory", async t => {
  const f = await fixture(t);
  const chat = join(f.agent, "chats", "fixture-chat");
  const cwd = join(f.root, "target-project");
  await mkdir(chat, { recursive: true });
  await mkdir(cwd);
  const original = await f.transcript(f.own, "private-source", "private source", undefined, chat);
  const { chatContinuationPort } = await jiti.import("./chat-continuation-runtime.ts");
  const source = await chatContinuationPort.readSource(original.id);
  assert.ok(source);
  const prepared = await chatContinuationPort.prepare(source, cwd);
  const destination = SessionManager.create(cwd).getSessionDir();
  const [staging] = await readdir(destination);
  assert.match(staging, /^\.chat-continuation-/);
  await rename(destination, join(f.root, "retained-destination"));
  const foreignStage = join(f.stable, staging);
  await mkdir(foreignStage);
  await writeFile(join(foreignStage, "sentinel"), "compatible staging evidence");
  await linkDirectory(f.stable, destination);
  assert.throws(() => prepared.publish(), /storage ownership changed/);
  prepared.discard();
  assert.equal(await readFile(join(foreignStage, "sentinel"), "utf8"), "compatible staging evidence");
  assert.deepEqual(await readdir(f.stable), [staging]);
  assert.deepEqual(await readFile(original.path), original.bytes);
  assert.ok((await readdir(join(f.root, "retained-destination", staging))).length > 0);
});

test("exclusive independent copy publication never removes a pre-existing target", async t => {
  const f = await fixture(t);
  const chat = join(f.agent, "chats", "fixture-chat");
  const cwd = join(f.root, "target-project");
  await mkdir(chat, { recursive: true });
  await mkdir(cwd);
  const original = await f.transcript(f.own, "private-source", "private source", undefined, chat);
  const { chatContinuationPort } = await jiti.import("./chat-continuation-runtime.ts");
  const source = await chatContinuationPort.readSource(original.id);
  const prepared = await chatContinuationPort.prepare(source, cwd);
  const destination = SessionManager.create(cwd).getSessionDir();
  const [staging] = await readdir(destination);
  const [name] = await readdir(join(destination, staging));
  const target = join(destination, name);
  await writeFile(target, "pre-existing target evidence", { flag: "wx" });
  assert.throws(() => prepared.publish(), { code: "EEXIST" });
  prepared.discard();
  assert.equal(await readFile(target, "utf8"), "pre-existing target evidence");
  assert.deepEqual(await readFile(original.path), original.bytes);
});

test("production browser fixture environment reaches actual independent session catalogue",async t=>{
  const f=await fixture(t);
  const env=createE2EServerEnv({PI_AGENT_INDEPENDENT_DEV:"1",PI_INDEPENDENT_DATA_ROOT:"/foreign"},f.profile,"start");
  for(const key of ["PI_AGENT_INDEPENDENT_DEV","PI_INDEPENDENT_DATA_ROOT","PI_AGENT_HOME","PI_CODING_AGENT_DIR","HOME","USERPROFILE","XDG_DATA_HOME"])process.env[key]=env[key];
  reset();
  const local=await f.transcript(f.own,"browser-fixture-private","owned fixture");
  const response=await list.GET(request("/api/sessions?force=1"));
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).sessions.map(item=>item.id),[local.id]);
});
