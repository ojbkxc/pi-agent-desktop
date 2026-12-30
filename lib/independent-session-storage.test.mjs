import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { linkDirectory, fileSymlinkSkip } from "../scripts/test-platform.mjs";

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
  async function transcript(dir, id, marker, parentSession) {
    const path = join(dir, `2026-01-01T00-00-00.000Z_${id}.jsonl`);
    const timestamp = "2026-01-01T00:00:00.000Z";
    const header = { type: "session", version: 3, id, timestamp, cwd: root, ...(parentSession ? { parentSession } : {}) };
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
