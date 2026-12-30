import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET, PUT, DELETE } = await jiti.import("./route.ts");
const store = await jiti.import("../../../lib/pinned-sessions/store.ts");
const { resolvePinTarget } = await jiti.import("../../../lib/pinned-sessions/admission.ts");
const { cacheSessionPath, invalidateSessionPathCache, invalidateSessionListCache } = await jiti.import("../../../lib/session-reader.ts");
const { hasActiveSessionLivenessProvider } = await jiti.import("../../../lib/session-liveness.ts");

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333";
const D = "44444444-4444-4444-4444-444444444444";

function put(sessionId, role = "router", note) {
  return PUT(new Request("http://localhost/api/pinned-sessions", {
    method: "PUT", headers: { Host: "localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, role, note }),
  }));
}

function drop(id) {
  return DELETE(new Request(`http://localhost/api/pinned-sessions?id=${encodeURIComponent(id)}`, {
    method: "DELETE", headers: { Host: "localhost" },
  }));
}

async function fixture(t) {
  const agentDir = await mkdtemp(join(tmpdir(), "pinned-role-fixture-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  globalThis.__piSessions = new Map();
  store.releaseAllPinnedRegistrations();
  invalidateSessionListCache();
  t.after(async () => {
    store.releaseAllPinnedRegistrations();
    for (const id of [A, B, C, D, ...globalThis.__piSessions.keys()]) invalidateSessionPathCache(id);
    globalThis.__piSessions = previousRegistry;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    invalidateSessionListCache();
    await rm(agentDir, { recursive: true, force: true });
  });
  const sessionsDir = join(agentDir, "sessions", "--fixture--");
  await mkdir(sessionsDir, { recursive: true });
  const pinFile = store.pinnedSessionsFilePath(agentDir);
  async function transcript(id, actualId = id) {
    const path = join(sessionsDir, `2026-01-01T00-00-00_${id}.jsonl`);
    // Only a synthetic header is needed. Admission must never open/migrate a transcript.
    await writeFile(path, JSON.stringify({ type: "session", version: 1, id: actualId, timestamp: "2026-01-01T00:00:00.000Z", cwd: agentDir }));
    return path;
  }
  return { agentDir, sessionsDir, pinFile, transcript };
}

test("a verified saved session admits a persistent role without starting or altering it", async (t) => {
  const f = await fixture(t);
  const path = await f.transcript(A);
  const original = await readFile(path, "utf8");
  const response = await put(A, "router", "synthetic only");
  assert.equal(response.status, 200);
  const pinned = await response.json();
  assert.equal(pinned.session.role, "router");
  assert.equal(pinned.registered, true);
  assert.equal(hasActiveSessionLivenessProvider({sessionId: A}), true);
  assert.equal(globalThis.__piSessions.size, 0);
  assert.equal(await readFile(path, "utf8"), original);
  store.releaseAllPinnedRegistrations();
  assert.equal(hasActiveSessionLivenessProvider({sessionId: A}), false);
  store.ensurePinnedRegistrations(f.agentDir);
  assert.equal((await (await GET()).json()).sessions[0].registered, true);
  const changed = await put(A, "worker");
  assert.equal(changed.status, 200);
  const worker = await changed.json();
  assert.equal(worker.session.role, "worker");
  assert.equal(worker.session.pinnedAt, pinned.session.pinnedAt);
  assert.equal(await readFile(path, "utf8"), original);
});

test("unknown, stale-deleted and foreign-header sessions cannot create a phantom pin", async (t) => {
  const f = await fixture(t);
  const stale = await f.transcript(B);
  cacheSessionPath(B, stale);
  await unlink(stale);
  const foreign = await f.transcript(C, D);
  cacheSessionPath(C, foreign);
  for (const id of [A, B, C]) {
    const response = await put(id);
    assert.equal(response.status, 404);
    assert.equal(existsSync(f.pinFile), false);
    assert.equal(hasActiveSessionLivenessProvider({sessionId: id}), false);
  }
  assert.equal(globalThis.__piSessions.size, 0);
});

test("a genuine unflushed local session identity is admitted, a mismatched registry key is not", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.create(f.agentDir, f.sessionsDir);
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  assert.equal(existsSync(path), false);
  // Same live identity surface as the real wrapper, backed by an actual SDK manager,
  // without creating an AgentSession, loading extensions or contacting a model.
  const wrapper = { get sessionId() { return manager.getSessionId(); }, sessionFile: path, isAlive: () => true };
  globalThis.__piSessions.set(id, wrapper);
  globalThis.__piSessions.set(B, wrapper);
  assert.equal((await put(B)).status, 404);
  assert.equal(existsSync(f.pinFile), false);
  assert.equal((await put(id)).status, 200);
  assert.equal(existsSync(path), false);
  assert.equal(hasActiveSessionLivenessProvider({sessionId: id}), true);
});

test("unpin remains idempotent without writing an absent file and can remove old orphaned pins", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await (await GET()).json()).sessions, []);
  assert.equal(existsSync(f.pinFile), false);
  const before = await drop(A);
  assert.equal(before.status, 200);
  assert.equal(existsSync(f.pinFile), false);
  store.pinSession(B, "worker", undefined, f.agentDir);
  const original = await readFile(f.pinFile, "utf8");
  assert.equal((await drop(C)).status, 200);
  assert.equal(await readFile(f.pinFile, "utf8"), original);
  assert.equal(hasActiveSessionLivenessProvider({sessionId: B}), true);
  assert.equal((await put(B, "router")).status, 404);
  assert.equal(await readFile(f.pinFile, "utf8"), original);
  const removed = await drop(B);
  assert.deepEqual(await removed.json(), { ok: true, stillPinned: false, registered: false });
});

test("an admitted target is rechecked at commit time after a live replacement or transcript change", async (t) => {
  const f = await fixture(t);
  const path = await f.transcript(A);
  cacheSessionPath(A, path);
  const checkSaved = await resolvePinTarget(A);
  assert.equal(checkSaved(), true);
  await writeFile(path, JSON.stringify({ type: "session", version: 1, id: B }));
  assert.equal(checkSaved(), false);

  const wrapper = { sessionId: C, isAlive: () => true };
  globalThis.__piSessions.set(C, wrapper);
  const checkLive = await resolvePinTarget(C);
  assert.equal(checkLive(), true);
  globalThis.__piSessions.set(C, { sessionId: C, isAlive: () => true });
  assert.equal(checkLive(), false, "a replacement wrapper is not the observed live target");
  globalThis.__piSessions.delete(C);
  assert.equal(checkLive(), false);
  assert.equal(existsSync(f.pinFile), false);
  assert.equal(hasActiveSessionLivenessProvider({sessionId: A}), false);
});

test("invalid pin bodies are rejected without persistence or role registration", async (t) => {
  const f = await fixture(t);
  for (const body of [null, [], 42, {}, { sessionId: A, role: "lead" }, { sessionId: A, role: "router", note: 1 }]) {
    const response = await PUT(new Request("http://localhost/api/pinned-sessions", {
      method: "PUT", headers: { Host: "localhost", "Content-Type": "application/json" }, body: JSON.stringify(body),
    }));
    assert.equal(response.status, 400);
    assert.equal(existsSync(f.pinFile), false);
    assert.equal(hasActiveSessionLivenessProvider({sessionId: A}), false);
  }
});
