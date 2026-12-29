import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { DELETE: deleteSession, GET: getSessionDetail, PATCH: renameSession } = await jiti.import("./[id]/route.ts");
const { GET: getSessionList } = await jiti.import("./route.ts");
const { GET: getRunningSessions } = await jiti.import("../agent/running/route.ts");
const { GET: getSessionState } = await jiti.import("./[id]/state/route.ts");
const {
  cacheSessionPath,
  invalidateSessionPathCache,
  invalidateSessionListCache,
} = await jiti.import("../../../lib/session-reader.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { AgentSessionWrapper } = await jiti.import("../../../lib/rpc-manager.ts");
const { disposeComposerQueueState } = await jiti.import("../../../lib/composer-queue.ts");
const {
  readSessionUiState,
  resetSessionUiStateCacheForTests,
  updateSessionUiState,
} = await jiti.import("../../../lib/session-ui-state.ts");

test("list versions expose idle session creation, rename and deletion to other windows", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-sync-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  let sessionId;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (sessionId) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => {
    const response = await getSessionList(new Request("http://localhost/api/sessions"));
    assert.equal(response.status, 200);
    return response.json();
  };
  const initial = await list();
  assert.deepEqual(initial.sessions, []);

  const manager = SessionManager.create(dir);
  manager.appendMessage({ role: "user", content: "Cross-window search fixture", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Already finished" }], timestamp: Date.now() });
  sessionId = manager.getSessionId();
  invalidateSessionListCache();
  const created = await list();
  assert.ok(created.sessionListVersion > initial.sessionListVersion);
  assert.equal(created.sessions[0].id, sessionId);
  assert.deepEqual(created.runningSessionIds, []);

  const context = { params: Promise.resolve({ id: sessionId }) };
  const url = `http://localhost/api/sessions/${sessionId}`;
  const renamed = await renameSession(new Request(url, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({ name: "Renamed elsewhere" }),
  }), context);
  assert.equal(renamed.status, 200);
  const poll = await (await getRunningSessions()).json();
  assert.deepEqual(poll.runningSessionIds, []);
  assert.deepEqual(poll.awaitingInputSessionIds, [], "the sidebar's awaiting-input badge reads the same poll");
  assert.ok(poll.sessionListVersion > created.sessionListVersion);
  const updated = await list();
  assert.equal(updated.sessionListVersion, poll.sessionListVersion);
  assert.equal(updated.sessions[0].name, "Renamed elsewhere");
  assert.equal((await list()).sessionListVersion, poll.sessionListVersion, "reads must not create a refresh loop");

  assert.equal((await deleteSession(new Request(url, { method: "DELETE" }), context)).status, 200);
  const deleted = await list();
  assert.ok(deleted.sessionListVersion > updated.sessionListVersion);
  assert.deepEqual(deleted.sessions, []);
  assert.equal((await (await getRunningSessions()).json()).sessionListVersion, deleted.sessionListVersion);
});

test("the running poll carries the sidebar state revision and deleting a session forgets its pins", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-ui-state-delete-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  resetSessionUiStateCacheForTests();
  let sessionId;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (sessionId) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    resetSessionUiStateCacheForTests();
    await rm(dir, { recursive: true, force: true });
  });
  const revision = async () => (await (await getRunningSessions()).json()).sessionUiStateRevision;
  assert.equal(await revision(), 0);

  const manager = SessionManager.create(dir);
  manager.appendMessage({ role: "user", content: "Pinned then deleted", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.now() });
  sessionId = manager.getSessionId();
  invalidateSessionListCache();
  await updateSessionUiState({ action: "set", ids: [sessionId, "other-session"], pinned: true });
  assert.equal(await revision(), 1);

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${sessionId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: sessionId }) },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, folderTrashed: false });
  assert.deepEqual(Object.keys(readSessionUiState().sessions), ["other-session"]);
  assert.equal(await revision(), 2);
});

test("session listing returns plain JSON even when the client accepts gzip (Next compresses it)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-gzip-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  // The list carries at most 500 characters of each first message, so a few
  // sessions make the body large enough to compress.
  const firstMessage = "compressible session content ".repeat(500);
  for (let index = 0; index < 4; index++) {
    const manager = SessionManager.create(dir);
    manager.appendMessage({ role: "user", content: firstMessage, timestamp: Date.now() });
    manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  }
  invalidateSessionListCache();

  const response = await getSessionList(new Request("http://localhost/api/sessions", {
    headers: { "Accept-Encoding": "gzip" },
  }));

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Encoding"), null);
  const payload = await response.json();
  assert.equal(payload.sessions.length, 4);
  // Bounded by the fork's sessionListFirstMessage (its own test pins the limit).
  assert.ok(payload.sessions[0].firstMessage.length < firstMessage.length);
});

test("session listing sends a bounded first-message title, not the whole first prompt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-list-title-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  // A pasted document: measured on a real ~/.pi, first messages were 84% of the list payload.
  const pasted = SessionManager.create(dir);
  pasted.appendMessage({ role: "user", content: `😀${"long pasted prompt ".repeat(1000)}`, timestamp: Date.now() });
  pasted.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  // An SDK skill expansion: the args the user typed come after the whole SKILL.md body.
  const skill = SessionManager.create(dir);
  const body = "Skill instructions. ".repeat(500);
  skill.appendMessage({
    role: "user",
    content: `<skill name="eli5" location="/s/eli5/SKILL.md">\nReferences are relative to /s/eli5.\n\n${body}\n</skill>\n\nquantum tunnelling`,
    timestamp: Date.now(),
  });
  skill.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: Date.now() });
  invalidateSessionListCache();

  for (const url of ["http://localhost/api/sessions", "http://localhost/api/sessions?summary=1"]) {
    const { sessions } = await (await getSessionList(new Request(url))).json();
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const pastedTitle = byId.get(pasted.getSessionId()).firstMessage;
    assert.equal(Array.from(pastedTitle).length, 201, url);
    assert.ok(pastedTitle.startsWith("😀long pasted prompt"), url);
    assert.ok(pastedTitle.endsWith("…"), url);
    assert.ok(!/[\uD800-\uDBFF]…$/.test(pastedTitle), "never ends on half a surrogate pair");
    assert.equal(byId.get(skill.getSessionId()).firstMessage, "/skill:eli5 quantum tunnelling", url);
  }
});

test("deleting an unpersisted session shuts down its runtime and invalidates caches", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-empty-"));
  const previousRegistry = globalThis.__piSessions;
  const ids = [];
  globalThis.__piSessions = new Map();
  t.after(async () => {
    globalThis.__piSessions = previousRegistry;
    for (const id of ids) invalidateSessionPathCache(id);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  for (const persistOnShutdown of [false, true]) {
    const manager = SessionManager.create(dir, dir);
    const id = manager.getSessionId();
    const filePath = manager.getSessionFile();
    ids.push(id);
    await assert.rejects(readFile(filePath), { code: "ENOENT" });
    cacheSessionPath(id, filePath);
    let shutdownCalled = false;
    globalThis.__piSessions.set(id, {
      isRunning: () => false,
      isAwaitingInput: () => false,
      shutdown: async () => {
        shutdownCalled = true;
        if (persistOnShutdown) await writeFile(filePath, JSON.stringify(manager.getHeader()));
        globalThis.__piSessions.delete(id);
      },
    });
    const before = (await (await getRunningSessions()).json()).sessionListVersion;
    const response = await deleteSession(
      new Request(`http://localhost/api/sessions/${id}`, { method: "DELETE" }),
      { params: Promise.resolve({ id }) },
    );

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, folderTrashed: false });
    assert.equal(shutdownCalled, true);
    assert.equal(globalThis.__piSessions.has(id), false);
    assert.equal(globalThis.__piSessionPathCache.has(id), false);
    assert.equal([...globalThis.__piPathToSessionIdCache.values()].includes(id), false);
    assert.ok((await (await getRunningSessions()).json()).sessionListVersion > before);
    await assert.rejects(readFile(filePath), { code: "ENOENT" });
  }
});

test("deleting a session removes all persisted subagent descendants", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-reparent-"));
  const grandparentPath = join(dir, "grandparent.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childPath = join(dir, "child.jsonl");
  const grandchildPath = join(dir, "grandchild.jsonl");
  const parentId = "delete-reparent-parent";
  const childId = "delete-reparent-child";
  const grandchildId = "delete-reparent-grandchild";
  const header = (id, parentSession) => JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    ...(parentSession ? { parentSession } : {}),
  });
  await writeFile(grandparentPath, `${header("delete-reparent-grandparent")}\n`);
  await writeFile(parentPath, `${header(parentId, grandparentPath)}\n`);
  await writeFile(childPath, [
    header(childId, parentPath),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: parentId,
        parentSessionPath: parentPath,
        profile: "Explore",
        description: "Inspect parser",
      },
    }),
    "",
  ].join("\n"));
  await writeFile(grandchildPath, [
    header(grandchildId, childPath),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "grandchild-meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: childId,
        parentSessionPath: childPath,
        profile: "Review",
        description: "Review parser",
      },
    }),
    "",
  ].join("\n"));
  cacheSessionPath(parentId, parentPath);
  t.after(async () => {
    invalidateSessionPathCache(parentId);
    await rm(dir, { recursive: true, force: true });
  });

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${parentId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: parentId }) },
  );

  assert.equal(response.status, 200);
  await assert.rejects(readFile(parentPath), { code: "ENOENT" });
  await assert.rejects(readFile(childPath), { code: "ENOENT" });
  await assert.rejects(readFile(grandchildPath), { code: "ENOENT" });
});

test("live detail and state routes work without a persisted JSONL file", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  const id = "live-route-test";
  const timestamp = "2026-08-12T01:02:03.000Z";
  const entry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp,
    message: { role: "user", content: "hello live" },
  };
  const sessionManager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp", timestamp }),
    getEntries: () => [entry],
    getLeafId: () => entry.id,
    getTree: () => [],
    getSessionName: () => undefined,
    getSessionFile: () => `/tmp/pi-web-live-route-not-persisted-${process.pid}.jsonl`,
  };
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    isRunning: () => true,
    inner: { sessionManager },
    sessionFile: sessionManager.getSessionFile(),
    sessionId: id,
    cwd: "/tmp",
    send: async () => ({ isStreaming: true }),
  }]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
  });

  const routeContext = { params: Promise.resolve({ id }) };
  const detailResponse = await getSessionDetail(
    new Request(`http://localhost/api/sessions/${id}`),
    routeContext,
  );
  const stateResponse = await getSessionState(
    new Request(`http://localhost/api/sessions/${id}/state`),
    routeContext,
  );
  const detail = await detailResponse.json();

  assert.equal(detailResponse.status, 200);
  assert.equal(detail.info.transient, true);
  assert.equal(detail.info.projectRoot, "/tmp");
  assert.equal(typeof detail.info.projectKey, "string");
  assert.deepEqual(detail.context.messages.map((message) => message.content), ["hello live"]);
  assert.equal(stateResponse.status, 200);
  assert.deepEqual(await stateResponse.json(), {
    running: true,
    state: { isStreaming: true },
  });
});

test("session detail returns plain JSON even when the client accepts gzip (Next compresses it)", async (t) => {
  const previousRegistry = globalThis.__piSessions;
  const id = "live-route-gzip-test";
  const timestamp = "2026-09-05T00:00:00.000Z";
  const firstMessage = "large session detail content ".repeat(500);
  const entry = {
    type: "message",
    id: "u1",
    parentId: null,
    timestamp,
    message: { role: "user", content: firstMessage },
  };
  const sessionManager = {
    getHeader: () => ({ type: "session", id, cwd: "/tmp", timestamp }),
    getEntries: () => [entry],
    getLeafId: () => entry.id,
    getTree: () => [],
    getSessionName: () => undefined,
    getSessionFile: () => `/tmp/pi-web-live-route-gzip-${process.pid}.jsonl`,
  };
  globalThis.__piSessions = new Map([[id, {
    isAlive: () => true,
    isRunning: () => false,
    inner: { sessionManager },
    sessionFile: sessionManager.getSessionFile(),
    sessionId: id,
    cwd: "/tmp",
  }]]);
  t.after(() => {
    globalThis.__piSessions = previousRegistry;
  });

  const response = await getSessionDetail(
    new Request(`http://localhost/api/sessions/${id}`, {
      headers: { "Accept-Encoding": "gzip" },
    }),
    { params: Promise.resolve({ id }) },
  );

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Encoding"), null);
  const payload = await response.json();
  assert.equal(payload.info.firstMessage, firstMessage);
});

test("deleting a session re-parents a sibling subagent and preserves its transcript body (backend-8)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-reparent-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  // Grandparent (the delete target's parent): a real session file so the
  // cascade can resolve its path.
  const grandparent = SessionManager.create(dir);
  grandparent.appendMessage({ role: "user", content: "grandparent", timestamp: Date.now() });
  const grandparentPath = grandparent.getSessionFile();

  // The parent being deleted.
  const parent = SessionManager.create(dir, undefined, { parentSession: grandparentPath });
  parent.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
  const parentId = parent.getSessionId();
  const parentPath = parent.getSessionFile();

  // A fork child of the parent (re-parent applies to forks; a subagent child
  // is cascade-deleted with its parent) with a transcript body the rewrite
  // must keep.
  const child = SessionManager.create(dir, undefined, { parentSession: parentPath });
  child.appendMessage({ role: "user", content: "child task", timestamp: Date.now() });
  child.appendMessage({ role: "assistant", content: [{ type: "text", text: "child done" }], timestamp: Date.now() });
  const childId = child.getSessionId();
  const childPath = child.getSessionFile();
  const bodyBefore = (await readFile(childPath, "utf8")).split("\n");

  invalidateSessionListCache();
  const context = { params: Promise.resolve({ id: parentId }) };
  const response = await deleteSession(new Request(`http://localhost/api/sessions/${parentId}`, { method: "DELETE" }), context);
  assert.equal(response.status, 200);

  const after = (await readFile(childPath, "utf8")).split("\n");
  // Header re-pointed at the grandparent: the file stores the path relative to
  // the sessions dir, so compare by resolved key rather than the raw string.
  const header = JSON.parse(after[0]);
  const { sessionPathKey } = await jiti.import("../../../lib/session-path.ts");
  assert.equal(sessionPathKey(header.parentSession), sessionPathKey(grandparentPath));
  // The transcript body (user/assistant lines) is untouched.
  const bodyAfter = after.slice(1);
  assert.deepEqual(
    bodyAfter.filter((l) => l.includes("child done")),
    bodyBefore.filter((l) => l.includes("child done")),
    "assistant message lines preserved",
  );
  // The user message line survives too, in order.
  assert.ok(after.some((l) => l.includes("child task")), "user message line preserved");
  invalidateSessionPathCache(childId);
});

test("deleting a session stops a live fork child before re-parenting its file (d1-5)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-live-child-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    globalThis.__piSessions = previousRegistry;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  const parent = SessionManager.create(dir);
  parent.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
  const parentId = parent.getSessionId();
  const parentPath = parent.getSessionFile();

  const child = SessionManager.create(dir, undefined, { parentSession: parentPath });
  child.appendMessage({ role: "user", content: "child task", timestamp: Date.now() });
  const childId = child.getSessionId();
  const childPath = child.getSessionFile();

  // A live wrapper owns the child's file, and one writer per JSONL is the
  // house rule (see GET): the delete must stop it before swapping the file
  // underneath it, the way the cascade treats deleted children.
  let shutdownCalled = false;
  globalThis.__piSessions = new Map([[childId, {
    isAlive: () => true,
    isRunning: () => true,
    shutdown: async () => {
      shutdownCalled = true;
      globalThis.__piSessions.delete(childId);
    },
  }]]);
  invalidateSessionListCache();

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${parentId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: parentId }) },
  );
  assert.equal(response.status, 200);
  assert.equal(shutdownCalled, true, "live child stopped before its file is rewritten");
  await assert.rejects(readFile(parentPath), { code: "ENOENT" });
  // No grandparent: the child's parentSession key is removed entirely.
  const header = JSON.parse((await readFile(childPath, "utf8")).split("\n")[0]);
  assert.equal(header.parentSession, undefined);
  invalidateSessionPathCache(childId);
});

test("a failed re-parent rewrite fails the delete instead of reporting ok (d1-5)", { skip: process.platform === "win32" && "POSIX dir permissions" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-rewrite-fail-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  const parent = SessionManager.create(dir);
  parent.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
  const parentId = parent.getSessionId();
  const parentPath = parent.getSessionFile();
  const child = SessionManager.create(dir, undefined, { parentSession: parentPath });
  child.appendMessage({ role: "user", content: "child task", timestamp: Date.now() });
  const childPath = child.getSessionFile();
  // The rewrite cannot create its temp file: reattachSessionFile throws, and
  // the delete must surface that instead of deleting the parent anyway and
  // leaving the child pointing at a removed file behind an ok:true.
  const childDir = dirname(childPath);
  await chmod(childDir, 0o555);
  t.after(async () => {
    await chmod(childDir, 0o755);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  invalidateSessionListCache();

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${parentId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: parentId }) },
  );
  assert.equal(response.status, 500);
  // Nothing was deleted: the parent still exists and the child still points
  // at it, so a retry sees a consistent tree.
  await readFile(parentPath);
  const header = JSON.parse((await readFile(childPath, "utf8")).split("\n")[0]);
  const { sessionPathKey } = await jiti.import("../../../lib/session-path.ts");
  assert.equal(sessionPathKey(header.parentSession), sessionPathKey(parentPath));
});

test("an unreadable sibling is skipped while the delete still succeeds (d1-5)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-delete-broken-sibling-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  invalidateSessionListCache();
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });

  const parent = SessionManager.create(dir);
  parent.appendMessage({ role: "user", content: "parent", timestamp: Date.now() });
  const parentId = parent.getSessionId();
  const parentPath = parent.getSessionFile();

  const child = SessionManager.create(dir, undefined, { parentSession: parentPath });
  child.appendMessage({ role: "user", content: "child task", timestamp: Date.now() });
  const childPath = child.getSessionFile();

  // A sibling whose "file" is a directory: unreadable as a transcript, so it
  // is skipped without failing — or silently swallowing — the delete.
  const brokenPath = join(dirname(parentPath), "broken.jsonl");
  await mkdir(brokenPath);
  invalidateSessionListCache();

  const response = await deleteSession(
    new Request(`http://localhost/api/sessions/${parentId}`, { method: "DELETE" }),
    { params: Promise.resolve({ id: parentId }) },
  );
  assert.equal(response.status, 200);
  await assert.rejects(readFile(parentPath), { code: "ENOENT" });
  const header = JSON.parse((await readFile(childPath, "utf8")).split("\n")[0]);
  assert.equal(header.parentSession, undefined);
});

test("external JSONL append recovers all app-owned unsent input without executing it", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-disk-ahead-custody-"));
  const oldAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  const manager = SessionManager.create(dir);
  manager.appendMessage({ role: "user", content: "Original fixture", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: Date.now() });
  const id = manager.getSessionId(), file = manager.getSessionFile();
  cacheSessionPath(id, file);
  const previousRegistry = globalThis.__piSessions;
  globalThis.__piSessions = new Map();
  let rebound;
  const listeners = new Set(), events = [], image = { type: "image", data: "aGk=", mimeType: "image/png" };
  let disposed = 0, flushCalls = 0, unexpected = 0;
  const inner = {
    sessionId: id, sessionFile: file, sessionManager: manager,
    isStreaming: false, isCompacting: true, isBashRunning: false,
    model: undefined, systemPrompt: "", agent: { state: {} }, extensionRunner: {},
    getContextUsage: () => undefined, getSteeringMessages: () => [], getFollowUpMessages: () => [],
    clearQueue: () => ({ steering: [], followUp: [] }),
    subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    dispose: () => { disposed++; },
    async prompt() { throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry."); },
  };
  const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true });
  t.after(async () => {
    rebound?.destroy(); wrapper.destroy(); globalThis.__piSessions = previousRegistry;
    disposeComposerQueueState(id); invalidateSessionPathCache(id); invalidateSessionListCache();
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.__piSessions.set(id, wrapper); wrapper.start();
  const unsub = wrapper.onEvent((e) => events.push(e));
  const old = await wrapper.send({ type: "queue_composer", message: "existing outbox", images: [image] });
  await wrapper.send({ type: "prompt", message: "parked fixture", images: [image] });
  inner.prompt = async () => { flushCalls++; throw new Error("Model not found: fixture"); };
  inner.isCompacting = false;
  for (const emit of [...listeners]) emit({ type: "compaction_end" });
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
  assert.equal(flushCalls, 1);
  assert.equal(wrapper.isRunning(), false);
  assert.deepEqual(events.filter((e) => e.type === "queue_update").at(-1).steering, ["parked fixture"]);
  unsub();
  const oldVersion = (await wrapper.send({ type: "get_state" })).queuedMessages.pendingVersion;
  assert.equal(wrapper.evictIfDiskAhead(), false, "same history does not transfer");
  const other = SessionManager.open(file);
  other.appendMessage({ role: "user", content: "External fixture append", timestamp: Date.now() });
  assert.equal(manager.getEntry(other.getLeafId()), undefined);
  const externalBytes = await readFile(file, "utf8");
  const ctx = { params: Promise.resolve({ id }) }, url = "http://localhost/api/sessions/" + id;
  const detailResp = await getSessionDetail(new Request(url + "?force=1"), ctx);
  assert.equal(detailResp.status, 200);
  const detail = await detailResp.json();
  assert.equal(detail.wrapperRebuilt, true);
  assert.equal(detail.leafId, other.getLeafId());
  assert.equal(wrapper.isAlive(), false); assert.equal(disposed, 1);
  assert.equal(await readFile(file, "utf8"), externalBytes);
  const state = await (await getSessionState(new Request(url + "/state"), ctx)).json();
  assert.equal(state.running, false);
  const recovered = state.state.queuedMessages.pending;
  assert.deepEqual(recovered.map((i) => i.message), ["existing outbox", "parked fixture"]);
  assert.equal(recovered[0].id, old.id);
  assert.equal(new Set(recovered.map((i) => i.id)).size, 2);
  assert.ok(recovered.every((i) => i.reviewRequired === true));
  assert.ok(state.state.queuedMessages.pendingVersion > oldVersion);
  for (const item of recovered) assert.deepEqual(item.images, [image]);

  const reboundInner = {
    ...inner, sessionManager: other, isCompacting: false,
    prompt: async () => { unexpected++; throw new Error("unexpected dispatch"); },
    subscribe: () => () => {}, dispose() {},
  };
  rebound = new AgentSessionWrapper(reboundInner, { suppressCompletionNotifications: true });
  globalThis.__piSessions.set(id, rebound); rebound.start();
  for (const item of recovered) await assert.rejects(rebound.send({ type: "send_composer_message", id: item.id }), /Review/);
  t.mock.timers.tick(1);
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  assert.equal(unexpected, 0);
  const reboundState = await (await getSessionState(new Request(url + "/state"), ctx)).json();
  assert.deepEqual(reboundState.state.queuedMessages.pending, recovered);
  for (const item of recovered) {
    const recall = await rebound.send({ type: "take_composer_message", id: item.id });
    assert.deepEqual(recall.item, item);
  }
  assert.deepEqual((await rebound.send({ type: "get_state" })).queuedMessages.pending, []);
  assert.equal(unexpected, 0);
  assert.equal(await readFile(file, "utf8"), externalBytes);
});
