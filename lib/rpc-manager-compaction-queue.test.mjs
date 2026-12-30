import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { AgentSessionWrapper, SESSION_IDLE_TIMEOUT_MS, setRpcSessionTools, setRpcChatUnlock } = await jiti.import("./rpc-manager.ts");
const { getPendingComposerMessages, getComposerQueueVersion, disposeComposerQueueState, ComposerQueue } = await jiti.import("./composer-queue.ts");

const COMPACTING_REFUSAL =
  "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

// The fork's get_state carries the composer outbox (#147: pending/pendingVersion)
// beside pi's queue: pick the two surfaces the parked-prompt machinery owns.
const queuedTexts = (state) => {
  const q = state.queuedMessages;
  return { steering: q.steering, followUp: q.followUp };
};

const nextTurn = async () => {
  // The flush goes through the prompt admission chain, one submission after another.
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * A compacting SDK session that refuses prompts the way `AgentSession.prompt()`
 * does, with the queue, event and prompt surfaces the wrapper touches. `promptImpl`
 * is swapped per phase of a test: refusal while compacting, a recorder for the flush.
 */
function makeInner(manager, promptImpl) {
  const listeners = new Set();
  const inner = {
    sessionId: manager.getSessionId(),
    sessionFile: manager.getSessionFile(),
    sessionManager: manager,
    isStreaming: false,
    isCompacting: true,
    isBashRunning: false,
    autoCompactionEnabled: true,
    autoRetryEnabled: true,
    pendingMessageCount: 0,
    model: undefined,
    systemPrompt: "",
    agent: { state: {} },
    extensionRunner: {},
    steering: [],
    followUp: [],
    prompt: (message, options) => promptImpl(message, options),
    getSteeringMessages: () => [...inner.steering],
    getFollowUpMessages: () => [...inner.followUp],
    clearQueue: () => {
      const steering = inner.steering;
      const followUp = inner.followUp;
      inner.steering = [];
      inner.followUp = [];
      return { steering: [...steering], followUp: [...followUp] };
    },
    getContextUsage: () => undefined,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {},
  };
  inner.emit = (event) => {
    for (const listener of [...listeners]) listener(event);
  };
  return inner;
}

/** The SDK's refusal during compaction; a registered extension command still runs. */
function refuseDuringCompaction(registeredCommand) {
  return (message, options) => {
    if (message.startsWith("/") && message.slice(1).split(" ")[0] === registeredCommand) {
      options?.preflightResult?.("handled");
      return Promise.resolve();
    }
    return Promise.reject(new Error(COMPACTING_REFUSAL));
  };
}

/** The flush's side: record the call, answer the disposition, resolve (or refuse). */
function recordDeliveries(calls, { fail = false, dispositions = [] } = {}) {
  return (message, options) => {
    const disposition = dispositions[calls.length] ?? (calls.length === 0 ? "started" : "queued");
    calls.push({
      message,
      streamingBehavior: options?.streamingBehavior,
      images: options?.images,
      source: options?.source,
      disposition,
    });
    // A refusal (no model, no API key) rejects before preflight, as the SDK's does.
    if (fail) return Promise.reject(new Error("Model not found: p/m"));
    options?.preflightResult?.(disposition);
    return Promise.resolve();
  };
}

async function makeSessionDir(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const sessionDir = join(root, "sessions");
  await mkdir(sessionDir);
  return { root, sessionDir };
}

test("prompts sent while compaction runs park and flush FIFO at compaction end", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-queue-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  // Both submissions are accepted and acked as queued (the composer clears and
  // shows a queue row; the message is not a sent one until the flush delivers it).
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "first" }), { queued: true });
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "second", streamingBehavior: "steer" }), { queued: true });

  let state = await wrapper.send({ type: "get_state" });
  // A plain parked prompt is a steer row (the TUI parks Enter as steer), in arrival order.
  assert.deepEqual(queuedTexts(state), { steering: ["first", "second"], followUp: [] });
  assert.equal(state.isCompacting, true);
  // Parked prompts keep their admission outstanding: the wrapper is not idle.
  assert.equal(state.isPromptRunning, true);
  assert.equal(wrapper.isRunning(), true);
  assert.ok(events.some((event) => event.type === "queue_update"
    && event.steering?.join() === "first,second" && event.followUp?.length === 0));

  // An extension command typed during compaction runs instead of parking, and
  // is not acked as queued: it is a handled command, not a queued message.
  assert.deepEqual(await wrapper.send({ type: "prompt", message: "/mcp now" }), null);
  state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(queuedTexts(state), { steering: ["first", "second"], followUp: [] });

  // Only the delivery that started a run completes its client's prompt (the
  // extension command above already emitted its own prompt_done).
  const promptDoneBefore = events.filter((event) => event.type === "prompt_done").length;
  const deliveries = [];
  inner.prompt = recordDeliveries(deliveries);
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();

  // FIFO, each with a streamingBehavior so the SDK decides start-or-join: the
  // plain parked prompt goes out as a steer of whatever run is left.
  assert.deepEqual(deliveries.map(({ message, streamingBehavior, source }) => ({ message, streamingBehavior, source })), [
    { message: "first", streamingBehavior: "steer", source: "rpc" },
    { message: "second", streamingBehavior: "steer", source: "rpc" },
  ]);
  // Only the delivery that started a run completes its client's prompt.
  assert.equal(
    events.filter((event) => event.type === "prompt_done").length - promptDoneBefore,
    1,
  );

  state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(queuedTexts(state), { steering: [], followUp: [] });
  assert.equal(state.isPromptRunning, false);
  assert.ok(events.some((event) => event.type === "queue_update"
    && event.steering?.length === 0 && event.followUp?.length === 0));
});

test("recall returns parked prompts to the input and settles their admissions", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-recall-");
  const manager = SessionManager.create(root, sessionDir);
  const deliveries = [];
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  const events = [];
  wrapper.onEvent((event) => events.push(event));
  await wrapper.send({ type: "prompt", message: "first" });
  await wrapper.send({ type: "prompt", message: "second", streamingBehavior: "followUp" });

  inner.prompt = recordDeliveries(deliveries);
  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, { steering: ["first"], followUp: ["second"] });
  // The plain prompt's client is released: nothing ran.
  assert.ok(events.some((event) => event.type === "prompt_done" && event.aborted === true));

  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(queuedTexts(state), { steering: [], followUp: [] });
  assert.equal(state.isPromptRunning, false);
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();
  assert.deepEqual(deliveries, []);
});

test("clear_queue returns pi's own queue beside the parked prompts", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-clear-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  inner.steering = ["sdk-steer"];
  inner.followUp = ["sdk-follow-up"];
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  await wrapper.send({ type: "prompt", message: "parked" });
  const cleared = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(cleared, { steering: ["sdk-steer", "parked"], followUp: ["sdk-follow-up"] });

  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(queuedTexts(state), { steering: [], followUp: [] });
});

test("a failed flush puts the prompt back in the queue and reports the error", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-flushfail-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  const events = [];
  wrapper.onEvent((event) => events.push(event));
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  await wrapper.send({ type: "prompt", message: "doomed" });
  inner.prompt = recordDeliveries([], { fail: true });
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();

  const state = await wrapper.send({ type: "get_state" });
  // Back in the queue for Recall or the next compaction end, but no longer
  // admitted: the session can go idle.
  assert.deepEqual(queuedTexts(state), { steering: ["doomed"], followUp: [] });
  assert.equal(state.isPromptRunning, false);
  assert.equal(wrapper.isRunning(), false);
  assert.ok(events.some((event) => event.type === "prompt_error" && event.errorMessage === "Model not found: p/m"));
  // The plain prompt's client is released even though the delivery failed.
  assert.ok(events.some((event) => event.type === "prompt_done"));
});

test("parked prompts carry their images through the flush", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-images-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  const images = [{ type: "image", data: "aGk=", mimeType: "image/png" }];
  await wrapper.send({ type: "prompt", message: "look", images });
  const deliveries = [];
  inner.prompt = recordDeliveries(deliveries);
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();

  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].images, images);
  assert.equal(deliveries[0].disposition, "started");
});

test("Recall gives parked prompts' images back with their texts", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-recall-images-");
  const manager = SessionManager.create(root, sessionDir);
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner);
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(root, { recursive: true, force: true });
  });

  await wrapper.send({ type: "prompt", message: "look", images: [{ type: "image", data: "aGk=", mimeType: "image/png" }] });
  assert.deepEqual(await wrapper.send({ type: "clear_queue" }), {
    steering: ["look"],
    followUp: [],
    images: [{ data: "aGk=", mimeType: "image/png" }],
  });
});

test("failed parked input keeps text/images in custody while idle and is evictable after Recall", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-compact-custody-");
  const manager = SessionManager.create(root, sessionDir);
  // Persist a synthetic header so the ordinary idle-cap eligibility test is meaningful.
  await writeFile(manager.getSessionFile(), JSON.stringify(manager.getHeader()) + "\n");
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true });
  t.after(async () => { wrapper.destroy(); await rm(root, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  assert.ok(SESSION_IDLE_TIMEOUT_MS > 0);
  wrapper.start();
  const events = [];
  const unsubscribe = wrapper.onEvent((event) => events.push(event));
  const images = [{ type: "image", data: "aGk=", mimeType: "image/png" }];
  const calls = [];
  await wrapper.send({ type: "prompt", message: "held fixture", images });
  inner.prompt = recordDeliveries(calls, { fail: true });
  inner.isCompacting = false;
  inner.emit({ type: "compaction_end" });
  await nextTurn();
  const state = await wrapper.send({ type: "get_state" });
  assert.deepEqual(queuedTexts(state), { steering: ["held fixture"], followUp: [] });
  assert.equal(wrapper.isRunning(), false);
  assert.equal(state.isPromptRunning, false);
  assert.equal(calls.length, 1);
  assert.ok(events.some((e) => e.type === "prompt_error"));
  unsubscribe();
  assert.equal(wrapper.idleCapCandidate(Date.now() + 31_000), null, "parked input cannot be capped away");
  t.mock.timers.tick(SESSION_IDLE_TIMEOUT_MS);
  await nextTurn();
  assert.equal(wrapper.isAlive(), true, "parked input cannot be timed out");
  t.mock.timers.tick(SESSION_IDLE_TIMEOUT_MS);
  await nextTurn();
  assert.equal(wrapper.isAlive(), true);
  assert.equal(calls.length, 1, "retention must never auto-submit a failed prompt");
  const recalled = await wrapper.send({ type: "clear_queue" });
  assert.deepEqual(recalled, { steering: ["held fixture"], followUp: [], images: [{ data: "aGk=", mimeType: "image/png" }] });
  assert.ok(wrapper.idleCapCandidate(Date.now() + 31_000), "after Recall clean idle wrapper is eligible");
  t.mock.timers.tick(SESSION_IDLE_TIMEOUT_MS);
  await nextTurn();
  assert.equal(wrapper.isAlive(), false);
});

for (const mode of ["tools", "unlock", "revoke"]) test("policy custody " + mode, async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-policy-custody-");
  const oldAgent = process.env.PI_CODING_AGENT_DIR, oldHost = process.env.PI_WEB_HOSTNAME;
  process.env.PI_CODING_AGENT_DIR = root; process.env.PI_WEB_HOSTNAME = "127.0.0.1";
  const cwd = mode === "tools" ? root : join(root, "chats", "fixture");
  if (mode !== "tools") await mkdir(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: "user", content: "Existing fixture", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: Date.now() });
  if (mode === "revoke") manager.appendCustomEntry("pi-web:chat-unlock", { version: 1, unlocked: true });
  const id = manager.getSessionId(), file = manager.getSessionFile();
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true, ...(mode === "tools" ? {} : { chatWorkspace: true, chatUnlocked: mode === "revoke" }) });
  globalThis.__piSessions ??= new Map();
  globalThis.__piSessions.set(id, wrapper);
  let rebound;
  t.after(async () => {
    rebound?.destroy(); wrapper.destroy(); globalThis.__piSessions.delete(id); disposeComposerQueueState(id);
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldHost === undefined) delete process.env.PI_WEB_HOSTNAME; else process.env.PI_WEB_HOSTNAME = oldHost;
    await rm(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] }); wrapper.start();
  const image = { type: "image", data: "aGk=", mimeType: "image/png" }, calls = [];
  const old = await wrapper.send({ type: "queue_composer", message: "ordinary outbox", images: [image] });
  await wrapper.send({ type: "prompt", message: "parked fixture", images: [image] });
  inner.prompt = recordDeliveries(calls, { fail: true }); inner.isCompacting = false;
  inner.emit({ type: "compaction_end" }); await nextTurn();
  assert.equal(wrapper.isRunning(), false);
  assert.equal(calls.length, 1);
  assert.deepEqual(queuedTexts(await wrapper.send({ type: "get_state" })), { steering: ["parked fixture"], followUp: [] });
  const before = await readFile(file, "utf8");
  let shutdownCalls = 0; const shutdown = wrapper.shutdown.bind(wrapper);
  wrapper.shutdown = async () => { shutdownCalls++; await shutdown(); throw new Error("fixture halt before SDK reopen"); };
  const action = () => mode === "tools" ? setRpcSessionTools(id, file, []) : setRpcChatUnlock(id, file, mode === "unlock");
  if (mode !== "tools") {
    const noOp = await setRpcChatUnlock(id, file, mode === "revoke");
    assert.equal(noOp.session, wrapper); assert.equal(shutdownCalls, 0);
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal(getPendingComposerMessages(id)[0].reviewRequired, undefined);
  }
  if (mode !== "revoke") {
    await assert.rejects(action(), { code: "session_input_review_required" });
    assert.equal(wrapper.isAlive(), true); assert.equal(shutdownCalls, 0);
    assert.equal(await readFile(file, "utf8"), before);
    assert.deepEqual(queuedTexts(await wrapper.send({ type: "get_state" })), { steering: [], followUp: [] });
    const route = await jiti.import(mode === "tools" ? "../app/api/agent/[id]/route.ts" : "../app/api/sessions/[id]/chat-access/route.ts");
    const url = mode === "tools" ? `http://localhost/api/agent/${id}` : `http://localhost/api/sessions/${id}/chat-access`;
    const response = await route.POST(new Request(url, {
      method: "POST", headers: { host: "localhost", "content-type": "application/json" },
      body: JSON.stringify(mode === "tools" ? { type: "set_tools", toolNames: [] } : { unlocked: true }),
    }), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "session_input_review_required");
    assert.equal(await readFile(file, "utf8"), before);
  } else {
    await assert.rejects(action(), /fixture halt before SDK reopen/);
    assert.equal(shutdownCalls, 1); assert.equal(wrapper.isAlive(), false);
    const disk = SessionManager.open(file);
    assert.deepEqual(disk.getEntries().filter(e => e.type === "custom" && e.customType === "pi-web:chat-unlock").at(-1).data, { version: 1, unlocked: false });
  }
  const held = getPendingComposerMessages(id);
  assert.deepEqual(held.map(i => i.message), ["ordinary outbox", "parked fixture"]);
  assert.equal(held[0].id, old.id); assert.ok(held.every(i => i.reviewRequired));
  for (const i of held) assert.deepEqual(i.images, [image]);
  let active = wrapper;
  if (mode === "revoke") {
    const refreshed = SessionManager.open(file);
    const newInner = makeInner(refreshed, () => { assert.fail("held input executed"); });
    newInner.isCompacting = false;
    rebound = new AgentSessionWrapper(newInner, { chatWorkspace: true, chatUnlocked: false, suppressCompletionNotifications: true });
    globalThis.__piSessions.set(id, rebound); rebound.start(); active = rebound;
  }
  for (const item of held) await assert.rejects(active.send({ type: "send_composer_message", id: item.id }), /Review/);
  t.mock.timers.tick(1); await nextTurn(); assert.equal(calls.length, 1);
  for (const item of held) assert.deepEqual((await active.send({ type: "take_composer_message", id: item.id })).item, item);
  assert.deepEqual(getPendingComposerMessages(id), []);
  if (mode !== "revoke") {
    await assert.rejects(action(), /fixture halt before SDK reopen/);
    assert.equal(shutdownCalls, 1); assert.equal(wrapper.isAlive(), false);
    const disk = SessionManager.open(file);
    const type = mode === "tools" ? "pi-web:tool-selection" : "pi-web:chat-unlock";
    assert.deepEqual(disk.getEntries().filter(e => e.type === "custom" && e.customType === type).at(-1).data, mode === "tools" ? { version: 1, tools: [] } : { version: 1, unlocked: true });
  }
});

for (const mode of ["tools", "unlock"]) test("cold policy change holds pending input " + mode, async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-cold-policy-custody-");
  const oldAgent = process.env.PI_CODING_AGENT_DIR, oldHost = process.env.PI_WEB_HOSTNAME;
  process.env.PI_CODING_AGENT_DIR = root; process.env.PI_WEB_HOSTNAME = "127.0.0.1";
  const cwd = mode === "tools" ? root : join(root, "chats", "fixture");
  if (mode === "unlock") await mkdir(cwd, { recursive: true });
  const manager = SessionManager.create(cwd, sessionDir);
  manager.appendMessage({ role: "user", content: "Existing fixture", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "Done" }], timestamp: Date.now() });
  const id = manager.getSessionId(), file = manager.getSessionFile();
  const q = new ComposerQueue(id, { canDeliver: () => false, deliver: async () => assert.fail("cold pending dispatched"), changed() {}, failed() {} });
  t.after(async () => {
    q.dispose(); disposeComposerQueueState(id);
    if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgent;
    if (oldHost === undefined) delete process.env.PI_WEB_HOSTNAME; else process.env.PI_WEB_HOSTNAME = oldHost;
    await rm(root, { recursive: true, force: true });
  });
  const queued = q.enqueue("cold input", [{ type: "image", data: "aGk=", mimeType: "image/png" }]);
  q.dispose();
  globalThis.__piSessions?.delete(id);
  const before = await readFile(file, "utf8");
  const action = () => mode === "tools" ? setRpcSessionTools(id, file, []) : setRpcChatUnlock(id, file, true);
  await assert.rejects(action(), { code: "session_input_review_required" });
  assert.equal(globalThis.__piSessions?.has(id), false);
  assert.equal(await readFile(file, "utf8"), before);
  assert.deepEqual(getPendingComposerMessages(id), [{ ...queued, reviewRequired: true }]);
  const version = getComposerQueueVersion(id);
  await assert.rejects(action(), { code: "session_input_review_required" });
  assert.equal(getComposerQueueVersion(id), version);
});

for (const mode of ["fork", "clone", "fork-active"]) test(mode + " copies only history and holds source input for explicit review", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-replacement-custody-");
  const manager = SessionManager.create(root, sessionDir);
  const user = manager.appendMessage({ role: "user", content: "first persisted", timestamp: Date.now() });
  const assistant = manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "first answer" }], api: "test", provider: "test", model: "test",
    stopReason: "stop", timestamp: Date.now(), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const later = manager.appendMessage({ role: "user", content: "later persisted", timestamp: Date.now() });
  const id = manager.getSessionId(), file = manager.getSessionFile();
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true });
  let rebound, childId;
  t.after(async () => {
    rebound?.destroy(); wrapper.destroy(); disposeComposerQueueState(id);
    if (childId) disposeComposerQueueState(childId);
    await rm(root, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout"] }); wrapper.start();
  const image = { type: "image", data: "aGk=", mimeType: "image/png" }, calls = [];
  const old = await wrapper.send({ type: "queue_composer", message: "source outbox", images: [image] });
  await wrapper.send({ type: "prompt", message: "source parked", images: [image] });
  inner.prompt = recordDeliveries(calls, { fail: true }); inner.isCompacting = false;
  inner.emit({ type: "compaction_end" }); await nextTurn();
  assert.equal(wrapper.isRunning(), false); assert.equal(calls.length, 1);
  assert.deepEqual(queuedTexts(await wrapper.send({ type: "get_state" })), { steering: ["source parked"], followUp: [] });
  const before = await readFile(file, "utf8"), version = getComposerQueueVersion(id);
  if (mode.startsWith("fork")) await assert.rejects(wrapper.send({ type: "fork", entryId: "missing fixture" }), /Invalid entry/);
  else assert.deepEqual(await wrapper.send({ type: "clone", leafId: user }), { cancelled: true });
  assert.equal(wrapper.isAlive(), true);
  assert.deepEqual(getPendingComposerMessages(id), [old]); assert.equal(getComposerQueueVersion(id), version);
  assert.deepEqual(queuedTexts(await wrapper.send({ type: "get_state" })), { steering: ["source parked"], followUp: [] });

  if (mode === "fork-active") inner.isIdle = false;
  const result = await wrapper.send(mode.startsWith("fork") ? { type: "fork", entryId: later } : { type: "clone", leafId: assistant });
  assert.equal(result.cancelled, false); childId = result.newSessionId;
  assert.ok(childId && childId !== id);
  assert.equal(wrapper.isAlive(), mode === "fork-active"); assert.equal(await readFile(file, "utf8"), before);
  const sessions = await SessionManager.list(root, sessionDir), childInfo = sessions.find(s => s.id === childId);
  assert.ok(childInfo);
  const child = SessionManager.open(childInfo.path, sessionDir);
  assert.equal(child.getHeader().parentSession, file); assert.equal(child.getLeafId(), assistant);
  assert.deepEqual(child.getEntries().map(e => e.id), [user, assistant]);
  assert.deepEqual(getPendingComposerMessages(childId), []);
  if (mode === "fork-active") {
    assert.deepEqual(getPendingComposerMessages(id), [old]);
    assert.equal(getComposerQueueVersion(id), version);
    assert.deepEqual(queuedTexts(await wrapper.send({ type: "get_state" })), { steering: ["source parked"], followUp: [] });
    inner.isIdle = true;
    assert.deepEqual(await wrapper.send({ type: "clear_queue" }), { steering: ["source parked"], followUp: [], images: [{ data: "aGk=", mimeType: "image/png" }] });
    assert.deepEqual((await wrapper.send({ type: "take_composer_message", id: old.id })).item, old);
    assert.deepEqual(getPendingComposerMessages(id), []);
    assert.equal(calls.length, 1); assert.equal(await readFile(file, "utf8"), before);
    return;
  }
  const held = getPendingComposerMessages(id);
  assert.deepEqual(held.map(i => i.message), ["source outbox", "source parked"]);
  assert.equal(held[0].id, old.id); assert.ok(held.every(i => i.reviewRequired));
  for (const item of held) assert.deepEqual(item.images, [image]);
  assert.ok(getComposerQueueVersion(id) > version);
  let unexpected = 0;
  const newInner = makeInner(SessionManager.open(file, sessionDir), () => { unexpected++; throw Error("unexpected prompt"); });
  newInner.isCompacting = false;
  rebound = new AgentSessionWrapper(newInner, { suppressCompletionNotifications: true }); rebound.start();
  t.mock.timers.tick(1); await nextTurn(); assert.equal(unexpected, 0); assert.equal(calls.length, 1);
  assert.deepEqual((await rebound.send({ type: "get_state" })).queuedMessages.pending, held);
  for (const item of held) {
    await assert.rejects(rebound.send({ type: "send_composer_message", id: item.id }), /Review/);
    assert.deepEqual((await rebound.send({ type: "take_composer_message", id: item.id })).item, item);
  }
  assert.deepEqual(getPendingComposerMessages(id), []); assert.deepEqual(getPendingComposerMessages(childId), []);
  assert.equal(unexpected, 0); assert.equal(await readFile(file, "utf8"), before);
});

for (const action of ["abort", "clear_queue", "none"]) for (const lateMessage of ["Model auth preflight refused fixture", COMPACTING_REFUSAL]) test("late parked preflight " + action + " " + lateMessage, async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-parked-recall-generation-");
  const manager = SessionManager.create(root, sessionDir), id = manager.getSessionId();
  const inner = makeInner(manager, refuseDuringCompaction("mcp"));
  let aborted = 0;
  inner.abort = async () => { aborted++; };
  const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true });
  t.after(async () => { wrapper.destroy(); disposeComposerQueueState(id); await rm(root, { recursive: true, force: true }); });
  t.mock.timers.enable({ apis: ["setTimeout"] }); wrapper.start();
  const events = []; wrapper.onEvent(e => events.push(e));
  const image = { type: "image", data: "aGk=", mimeType: "image/png" };
  const entered = Promise.withResolvers(), late = Promise.withResolvers();
  let firstFlush = 0;
  await wrapper.send({ type: "prompt", message: "old input", images: [image] });
  inner.prompt = (message, opts) => {
    firstFlush++; assert.equal(message, "old input"); assert.deepEqual(opts.images, [image]);
    entered.resolve(); return late.promise;
  };
  inner.isCompacting = false; inner.emit({ type: "compaction_end" }); await entered.promise;
  if (action === "abort") { assert.equal(await wrapper.send({ type: action }), null); assert.equal(aborted, 1); }
  else if (action === "clear_queue") assert.deepEqual(await wrapper.send({ type: action }), { steering: [], followUp: [] });
  late.reject(new Error(lateMessage)); await nextTurn(); assert.equal(firstFlush, 1);
  const deliveries = []; inner.prompt = recordDeliveries(deliveries);
  inner.emit({ type: "compaction_end" }); await nextTurn();
  if (action === "none") {
    assert.equal(deliveries.length, 1); assert.equal(deliveries[0].message, "old input");
    assert.deepEqual(deliveries[0].images, [image]); assert.deepEqual(getPendingComposerMessages(id), []); return;
  }
  assert.equal(deliveries.length, 0, "unrelated compaction cannot resurrect recalled input");
  assert.deepEqual(queuedTexts(await wrapper.send({ type: "get_state" })), { steering: [], followUp: [] });
  assert.equal(wrapper.isRunning(), false);
  const held = getPendingComposerMessages(id); assert.equal(held.length, 1); assert.ok(held[0].id);
  assert.deepEqual(held[0], { id: held[0].id, message: "old input", images: [image], reviewRequired: true });
  assert.ok(events.some(e => e.type === "prompt_error" && e.errorMessage.includes("held for review")));
  await assert.rejects(wrapper.send({ type: "send_composer_message", id: held[0].id }), /Review/);
  const fresh = await wrapper.send({ type: "queue_composer", message: "new user input" });
  assert.deepEqual(getPendingComposerMessages(id).map(i => i.id), [held[0].id, fresh.id]);
  t.mock.timers.tick(1); await nextTurn();
  assert.equal(deliveries.length, 0, "new automatic message cannot skip held head");
  assert.deepEqual((await wrapper.send({ type: "take_composer_message", id: held[0].id })).item, held[0]);
  t.mock.timers.tick(1); await nextTurn();
  assert.deepEqual(deliveries.map(d => d.message), ["new user input"]);
  assert.deepEqual(getPendingComposerMessages(id), []);
});

for (const disposition of ["started", "queued", "handled", "no-callback-resolved"]) test("late " + disposition + " after Stop is not reconstructed", async (t) => {
  const { root, sessionDir } = await makeSessionDir("pi-web-parked-late-effect-");
  const manager = SessionManager.create(root, sessionDir), id = manager.getSessionId();
  const inner = makeInner(manager, refuseDuringCompaction("mcp")); inner.abort = async () => {};
  const wrapper = new AgentSessionWrapper(inner, { suppressCompletionNotifications: true });
  t.after(async () => { wrapper.destroy(); disposeComposerQueueState(id); await rm(root, { recursive: true, force: true }); });
  wrapper.start(); const events = []; wrapper.onEvent(e => events.push(e));
  const entered = Promise.withResolvers(), late = Promise.withResolvers(), image = { type: "image", data: "aGk=", mimeType: "image/png" };
  await wrapper.send({ type: "prompt", message: "late effect fixture", images: [image] });
  inner.prompt = (_message, opts) => { entered.resolve(opts); return late.promise; };
  inner.isCompacting = false; inner.emit({ type: "compaction_end" }); const opts = await entered.promise;
  assert.equal(await wrapper.send({ type: "abort" }), null);
  if (disposition === "no-callback-resolved") late.resolve();
  else { opts.preflightResult(disposition); late.reject(new Error("late accepted outcome unknown fixture")); }
  await nextTurn();
  const calls = []; inner.prompt = recordDeliveries(calls);
  inner.emit({ type: "compaction_end" }); await nextTurn();
  assert.deepEqual(calls, []); assert.deepEqual(getPendingComposerMessages(id), []);
  assert.deepEqual(queuedTexts(await wrapper.send({ type: "get_state" })), { steering: [], followUp: [] });
  assert.equal(wrapper.getTaskSnapshot().lastRun, null, "no observed SDK agent_start");
  if (disposition !== "no-callback-resolved") assert.ok(events.some(e => e.type === "prompt_error" && e.errorMessage === "late accepted outcome unknown fixture"));
  else assert.equal(events.some(e => e.type === "prompt_error"), false);
});

test('unsettled non-running RPC mutation retains the session across normal idle eviction',async t=>{
 const {root,sessionDir}=await makeSessionDir('pi-web-pending-mutation-');
 const manager=SessionManager.create(root,sessionDir);await writeFile(manager.getSessionFile(),JSON.stringify(manager.getHeader())+'\n');
 const inner=makeInner(manager,recordDeliveries([]));inner.isCompacting=false;inner.isIdle=true;
 const entered=Promise.withResolvers(),release=Promise.withResolvers();let disposed=0;
 inner.steer=async()=>{entered.resolve();await release.promise;return 'handled';};inner.dispose=()=>{disposed++;};
 const wrapper=new AgentSessionWrapper(inner,{suppressCompletionNotifications:true});
 t.after(async()=>{release.resolve();wrapper.destroy();await rm(root,{recursive:true,force:true});});
 t.mock.timers.enable({apis:['setTimeout','Date'],now:1_700_000_000_000});assert.ok(SESSION_IDLE_TIMEOUT_MS>0);
 wrapper.start();const operation=wrapper.send({type:'steer',message:'held synthetic command'});await entered.promise;
 assert.equal(wrapper.isRunning(),false);assert.equal(wrapper.getDebugSnapshot().run.mutatingCommands,1);
 assert.equal(wrapper.idleCapCandidate(Date.now()+31_000),null);
 t.mock.timers.tick(SESSION_IDLE_TIMEOUT_MS);await nextTurn();assert.equal(wrapper.isAlive(),true);assert.equal(disposed,0);
 release.resolve();await operation;assert.equal(wrapper.getDebugSnapshot().run.mutatingCommands,0);
 assert.ok(wrapper.idleCapCandidate(Date.now()+31_000));
 t.mock.timers.tick(SESSION_IDLE_TIMEOUT_MS);await nextTurn();assert.equal(wrapper.isAlive(),false);assert.equal(disposed,1);
});
