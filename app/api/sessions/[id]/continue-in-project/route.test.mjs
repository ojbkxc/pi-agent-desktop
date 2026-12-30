import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, appendFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-chat-continuation-route-"));
const agentDir = join(root, "agent");
const chat = join(agentDir, "chats", "fixture-chat");
const project = join(root, "project");
const previous = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_AGENT_HOME: process.env.PI_AGENT_HOME,
  PI_OFFLINE: process.env.PI_OFFLINE,
};
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_AGENT_HOME = root;
process.env.PI_OFFLINE = "1";
await mkdir(chat, { recursive: true });
await mkdir(project);
const originalFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = async () => { fetches++; throw new Error("Unexpected fixture network request"); };

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./route.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { cacheSessionPath, invalidateSessionPathCache, resolveSessionPath, listAllSessions } = await jiti.import("../../../../../lib/session-reader.ts");
const { ComposerQueue, getPendingComposerMessages, getComposerQueueVersion, disposeComposerQueueState } =
  await jiti.import("../../../../../lib/composer-queue.ts");
const { readSessionToolSelection } = await jiti.import("../../../../../lib/session-tool-selection.ts");
const { chatContinuationPort } = await jiti.import("../../../../../lib/chat-continuation-runtime.ts");
const { continueChatInProject } = await jiti.import("../../../../../lib/chat-continuation.ts");
const targetDir = SessionManager.create(project).getSessionDir();
const sourceDir = SessionManager.create(chat).getSessionDir();
await mkdir(sourceDir, { recursive: true });
const known = new Set();
after(async () => {
  for (const id of known) {
    invalidateSessionPathCache(id);
    disposeComposerQueueState(id);
  }
  assert.equal(fetches, 0, "continuation never makes a provider request");
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});

let next = 0;
const timestamp = "2026-01-01T00:00:00.000Z";
const message = (id, parentId, role, content) => ({ type: "message", id, parentId, timestamp, message: { role, content, timestamp: 1 } });
async function fixture(entries, { cwd = chat, version = 3, newline = false, corruptLine } = {}) {
  const id = `fixture-chat-${++next}`;
  const path = join(sourceDir, `2026-01-01_${id}.jsonl`);
  const source = Buffer.from([
    JSON.stringify({ type: "session", id, cwd, version, timestamp }),
    ...entries.map((entry) => JSON.stringify(entry)),
    ...(corruptLine ? [corruptLine] : []),
  ].join("\n") + (newline ? "\n" : ""));
  await writeFile(path, source);
  cacheSessionPath(id, path);
  known.add(id);
  return { id, path, source };
}
const params = (id) => ({ params: Promise.resolve({ id }) });
const post = (id, body = { cwd: project }) => POST(new Request(`http://localhost/api/sessions/${id}/continue-in-project`, {
  method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
  body: JSON.stringify(body),
}), params(id));
async function targetFiles() {
  try { return (await readdir(targetDir)).sort(); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
}
const readEntries = async (path) => (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);

test("real continuation publishes sanitized complete project session; original bytes and queued input custody unchanged", async () => {
  const f = await fixture([
    message("u", null, "user", "visible user text"),
    message("s1", "u", "system", "obsolete chat prompt"),
    message("s2", "s1", "system", "obsolete chat tools"),
    message("a", "s2", "assistant", "visible answer"),
    { type: "custom", id: "p", parentId: "a", timestamp, customType: "pi-web:tool-selection", data: { version: 1, tools: [] } },
    { type: "custom", id: "opaque", parentId: "p", timestamp, customType: "opaque-fixture", data: { exact: ["keep", 42] } },
  ]);
  const queue = new ComposerQueue(f.id, {
    canDeliver: () => false, deliver: async () => assert.fail("continuation must not deliver input"),
    changed: () => {}, failed: () => assert.fail("continuation must not act on queue"),
  });
  queue.enqueue("pending private fixture", undefined, "queued");
  queue.pause();
  const pending = getPendingComposerMessages(f.id);
  const queueVersion = getComposerQueueVersion(f.id);

  try {
    const response = await post(f.id);
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    known.add(result.sessionId);
    assert.notEqual(result.sessionId, f.id);
    assert.equal(result.cwd, project);
    assert.equal(result.chatFolder, chat);
    assert.equal(dirname(result.path), targetDir);
    assert.equal(await resolveSessionPath(result.sessionId), result.path);
    assert.equal((await listAllSessions({ force: true })).some((item) => item.id === result.sessionId), true);
    assert.deepEqual(await readFile(f.path), f.source, "even missing final newline in source must remain identical");

    const entries = await readEntries(result.path);
    assert.equal(entries[0].id, result.sessionId);
    assert.equal(entries[0].cwd, project);
    assert.equal(entries[0].parentSession, f.path);
    assert.equal(entries.find((entry) => entry.id === "a").parentId, "u");
    assert.ok(entries.every((entry) => entry.message?.role !== "system"));
    assert.deepEqual(entries.find((entry) => entry.id === "opaque").data, { exact: ["keep", 42] });
    assert.equal(readSessionToolSelection(entries.slice(1)), undefined);
    assert.equal(entries.at(-1).data.cleared, true);
    assert.equal(JSON.stringify(entries).includes("pending private fixture"), false);
    assert.deepEqual(getPendingComposerMessages(f.id), pending);
    assert.equal(getComposerQueueVersion(f.id), queueVersion);
    assert.deepEqual(getPendingComposerMessages(result.sessionId), []);
    assert.equal((await targetFiles()).some((name) => name.startsWith(".chat-continuation-")), false);
    if (process.platform !== "win32") assert.equal((await stat(result.path)).mode & 0o777, 0o600);
  } finally {
    queue.dispose();
  }
});

test("legacy transcript is migrated only in its private snapshot", async () => {
  const f = await fixture([
    { type: "message", timestamp, message: { role: "user", content: "legacy user" } },
    { type: "message", timestamp, message: { role: "system", content: "legacy system" } },
    { type: "message", timestamp, message: { role: "assistant", content: "legacy response" } },
  ], { version: 1 });
  const reply = await post(f.id);
  assert.equal(reply.status, 200, await reply.clone().text());
  const result = await reply.json();
  known.add(result.sessionId);
  assert.deepEqual(await readFile(f.path), f.source);
  const entries = await readEntries(result.path);
  const [user, assistant] = entries.filter((entry) => entry.type === "message");
  assert.equal(user.message.content, "legacy user");
  assert.equal(assistant.message.content, "legacy response");
  assert.equal(typeof user.id, "string");
  assert.equal(assistant.parentId, user.id);
  assert.equal(entries[0].parentSession, f.path);
});

test("foreign cached source, malformed/cyclic source and non-chat refuse without publication", async () => {
  const before = await targetFiles();
  const f = await fixture([message("u", null, "user", "fixture")]);
  const falseId = "fixture-other-id";
  known.add(falseId);
  cacheSessionPath(falseId, f.path);
  assert.equal((await post(falseId)).status, 404);
  assert.deepEqual(await readFile(f.path), f.source);
  const nonChat = await fixture([message("u", null, "user", "fixture")], { cwd: project });
  assert.equal((await post(nonChat.id)).status, 400);
  const malformed = await fixture([message("u", null, "user", "fixture")], { corruptLine: '{"type":"message"' });
  assert.equal((await post(malformed.id)).status, 500);
  assert.deepEqual(await readFile(malformed.path), malformed.source);
  const cycle = await fixture([
    message("s1", "s2", "system", "fixture system"),
    message("s2", "s1", "system", "fixture system"),
  ]);
  assert.equal((await post(cycle.id)).status, 500);
  assert.deepEqual(await readFile(cycle.path), cycle.source);
  for (const body of [null, [], {}, { cwd: chat }, { cwd: 123 }]) {
    assert.equal((await post(f.id, body)).status, 400);
  }
  assert.deepEqual(await targetFiles(), before);
});

test("source edit during private preparation refuses publish; staging not visible before commit", async () => {
  const f = await fixture([message("u", null, "user", "fixture original")], { newline: true });
  const before = await targetFiles();
  const beforeCatalog = (await listAllSessions({ force: true })).filter((item) => item.cwd === project).map((item) => item.id).sort();
  const result = await continueChatInProject({
    ...chatContinuationPort,
    async prepare(source, cwd) {
      const prepared = await chatContinuationPort.prepare(source, cwd);
      try {
        assert.deepEqual((await targetFiles()).filter((name) => name.endsWith(".jsonl")), before.filter((name) => name.endsWith(".jsonl")));
        assert.deepEqual((await listAllSessions({ force: true })).filter((item) => item.cwd === project).map((item) => item.id).sort(), beforeCatalog);
        // Simulate another local writer while asynchronous preparation was in progress.
        await appendFile(f.path, JSON.stringify(message("later", "u", "assistant", "external fixture edit")) + "\n");
        return prepared;
      } catch (error) {
        prepared.discard();
        throw error;
      }
    },
  }, { sessionId: f.id, cwd: project });
  assert.equal(result.status, 409);
  assert.deepEqual(await targetFiles(), before);
  assert.match(await readFile(f.path, "utf8"), /external fixture edit/);
});

test("a running source is refused without touching its file, queue or destination", async () => {
  const f = await fixture([message("u", null, "user", "running fixture")]);
  const before = await targetFiles();
  const previousRegistry = globalThis.__piSessions;
  // Exercise actual route's registry lookup without starting a model run.
  globalThis.__piSessions = new Map([...(previousRegistry ?? []), [f.id, { isRunning: () => true }]]);
  try {
    const response = await post(f.id);
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /finish/);
    assert.deepEqual(await readFile(f.path), f.source);
    assert.deepEqual(await targetFiles(), before);
  } finally {
    globalThis.__piSessions = previousRegistry;
  }
});

test("actual prepared publication fails closed if the generated destination already exists", async () => {
  const f = await fixture([message("u", null, "user", "fixture source")]);
  const source = await chatContinuationPort.readSource(f.id);
  assert.ok(source);
  const prepared = await chatContinuationPort.prepare(source, project);
  let occupied;
  try {
    const dirs = (await targetFiles()).filter((name) => name.startsWith(".chat-continuation-"));
    assert.equal(dirs.length, 1);
    const stage = await readdir(join(targetDir, dirs[0]));
    const [name] = stage.filter((file) => file.endsWith(".jsonl"));
    assert.ok(name);
    occupied = join(targetDir, name);
    await writeFile(occupied, "existing destination fixture", { flag: "wx" });
    assert.throws(() => prepared.publish(), { code: "EEXIST" });
    assert.equal(await readFile(occupied, "utf8"), "existing destination fixture");
  } finally {
    prepared.discard();
    if (occupied) await rm(occupied, { force: true });
  }
  assert.deepEqual(await readFile(f.path), f.source);
  assert.ok(!(await targetFiles()).some((name) => name.startsWith(".chat-continuation-")));
});
