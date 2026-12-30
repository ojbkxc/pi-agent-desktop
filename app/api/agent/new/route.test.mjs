import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-new-session-route-fixture-"));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const fileCwd = join(root, "not-a-folder");
const chatRoot = join(agentDir, "chats");
const previous = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_AGENT_HOME: process.env.PI_AGENT_HOME,
  PI_OFFLINE: process.env.PI_OFFLINE,
};
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_AGENT_HOME = root;
process.env.PI_OFFLINE = "1";
await mkdir(agentDir);
await mkdir(cwd);
await writeFile(fileCwd, "fixture");
const settingsPath = join(agentDir, "settings.json");
const modelsPath = join(agentDir, "models.json");
await writeFile(settingsPath, JSON.stringify({
  defaultProvider: "synthetic", defaultModel: "default", defaultThinkingLevel: "medium",
  enabledModels: ["synthetic/default:high"], retry: { enabled: false }, compaction: { enabled: false },
}));
const syntheticKey = "synthetic-not-a-real-key";
await writeFile(modelsPath, JSON.stringify({ providers: { synthetic: {
  baseUrl: "https://synthetic.invalid", api: "openai-completions", apiKey: syntheticKey,
  models: [
    { id: "default", reasoning: true, thinkingLevelMap: { low: "low", medium: "medium", high: "high" }, contextWindow: 16384, maxTokens: 1024 },
    { id: "org/selected", reasoning: true, thinkingLevelMap: { low: "low", high: "high" }, contextWindow: 32768, maxTokens: 1024 },
    { id: "plain", reasoning: false, contextWindow: 8192, maxTokens: 1024 },
  ],
} } }));
const settingsBefore = await readFile(settingsPath);
const modelsBefore = await readFile(modelsPath);
const originalFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = async () => { fetches++; throw new Error("Unexpected fixture network request"); };

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { POST } = await jiti.import("./route.ts");
const { getRpcSession, getRpcSessionInfos } = await jiti.import("../../../../lib/rpc-manager.ts");
const { readSessionToolSelection } = await jiti.import("../../../../lib/session-tool-selection.ts");
const liveIds = new Set();
after(async () => {
  try {
    for (const { id } of getRpcSessionInfos({ includeTransient: true })) liveIds.add(id);
    for (const id of liveIds) await getRpcSession(id)?.shutdown();
    assert.equal(fetches, 0, "no provider request or network during fixture");
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

function post(body, headers = { "Content-Type": "application/json", Host: "localhost" }) {
  return POST(new Request("http://localhost/api/agent/new", { method: "POST", headers, body: JSON.stringify(body) }));
}
function count() { return getRpcSessionInfos({ includeTransient: true }).length; }
async function ensure(body) {
  const response = await post({ cwd, type: "ensure_session", ...body });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.success, true);
  assert.equal(result.data, null);
  assert.equal(typeof result.sessionId, "string");
  liveIds.add(result.sessionId);
  const wrapper = getRpcSession(result.sessionId);
  assert.ok(wrapper?.isAlive(), "actual runtime has the returned session id");
  assert.equal(JSON.stringify(result).includes(syntheticKey), false);
  assert.equal(JSON.stringify(result).includes("https://synthetic.invalid"), false);
  return { result, wrapper };
}

test("malformed startup/model/prompt/tool options are rejected before runtime or chat workspace creation", async () => {
  const baseline = count();
  assert.equal(existsSync(chatRoot), false);
  const cases = [
    null, [], { cwd }, { cwd, type: 1 }, { cwd: "", type: "ensure_session" },
    { cwd, type: "ensure_session", provider: "synthetic" },
    { cwd, type: "ensure_session", provider: [], modelId: {} },
    { cwd, type: "ensure_session", provider: "synthetic", modelId: "" },
    { cwd: chatRoot, type: "ensure_session", thinkingLevel: "invented" },
    { cwd: chatRoot, type: "ensure_session", provider: null, modelId: null },
    { cwd, type: "ensure_session", toolNames: ["read", "+write"] },
    { cwd, type: "ensure_session", toolNames: ["mcp:unknown"] },
    { cwd, type: "ensure_session", toolNames: false },
    { cwd, type: "prompt", message: { invalid: true } },
    { cwd: chatRoot, type: "prompt", message: "synthetic", images: [{ type: "image", data: "invalid", mimeType: "image/png" }] },
  ];
  for (const body of cases) {
    const response = await post(body);
    const result = await response.json();
    assert.equal(response.status, 400, JSON.stringify(result));
    assert.ok(result.error);
    if (body?.type === "prompt") {
      assert.equal(result.code, "prompt_rejected");
      assert.equal(result.accepted, false);
    }
  }
  assert.equal(count(), baseline);
  assert.equal(existsSync(chatRoot), false);
  const missing = await post({ cwd: join(root, "missing"), type: "ensure_session" });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).reason, "cwd-missing");
  const file = await post({ cwd: fileCwd, type: "ensure_session" });
  assert.equal(file.status, 400);
  assert.match((await file.json()).error, /Not a directory/);
  const denied = await post({ cwd, type: "ensure_session" }, { "Content-Type": "application/json", Host: "localhost", Origin: "https://evil.invalid" });
  assert.equal(denied.status, 403);
  assert.equal(count(), baseline);
  assert.deepEqual(await readFile(settingsPath), settingsBefore);
  assert.deepEqual(await readFile(modelsPath), modelsBefore);
});

test("actual ensure_session resolves default scope/pin and explicit out-of-scope aliases at startup", async () => {
  const { result: scoped, wrapper: defaultWrapper } = await ensure({});
  assert.deepEqual(scoped.model, { provider: "synthetic", modelId: "default" });
  assert.equal(scoped.thinkingLevel, "high", "effective enabledModels reasoning pin wins over global medium");
  assert.equal(defaultWrapper.inner.model.contextWindow, 16384);
  assert.equal(readSessionToolSelection(defaultWrapper.inner.sessionManager.getEntries()), undefined);

  const { result: selected, wrapper } = await ensure({
    provider: "synthetic", modelId: "org/selected", thinkingLevel: "low", toolNames: ["read", "read"],
  });
  assert.notEqual(selected.sessionId, scoped.sessionId);
  assert.deepEqual(selected.model, { provider: "synthetic", modelId: "org/selected" });
  assert.equal(selected.thinkingLevel, "low");
  assert.equal(wrapper.inner.model.contextWindow, 32768);
  assert.deepEqual(readSessionToolSelection(wrapper.inner.sessionManager.getEntries()), ["read"]);

  const { result: plain } = await ensure({ provider: "synthetic", modelId: "plain", thinkingLevel: "high", toolNames: [] });
  assert.deepEqual(plain.model, { provider: "synthetic", modelId: "plain" });
  assert.equal(plain.thinkingLevel, "off", "nonreasoning capability clamps the explicit request, no fabricated high level");

  const beforeMissing = count();
  const missing = await post({ cwd, type: "ensure_session", provider: "synthetic", modelId: "not-present" });
  assert.equal(missing.status, 500);
  assert.match((await missing.json()).error, /not available/i);
  assert.equal(count(), beforeMissing, "unavailable explicit model is not silently replaced or registered");
  assert.deepEqual(await readFile(settingsPath), settingsBefore);
  assert.deepEqual(await readFile(modelsPath), modelsBefore);
});

test("chat creation ignores even a crafted tool preset and uses a real restricted chat folder", async () => {
  const { result, wrapper } = await ensure({ cwd: chatRoot, toolNames: ["bash", "+write", "not-a-tool"] });
  assert.deepEqual(result.model, { provider: "synthetic", modelId: "default" });
  assert.equal(dirname(wrapper.cwd), chatRoot);
  assert.notEqual(wrapper.cwd, chatRoot);
  assert.equal(readSessionToolSelection(wrapper.inner.sessionManager.getEntries()), undefined);
  const tools = wrapper.inner.getActiveToolNames();
  assert.ok(!tools.includes("bash") && !tools.includes("powershell"), "chat shell policy cannot be replaced by a client tool preset");
  assert.equal(fetches, 0);
});

test("actual ensure_session private startup wrapper state, no tools or persisted transcript",async()=>{
  const {GET:readAgent,POST:agentCommand}=await jiti.import("../[id]/route.ts");
  for(const item of [{request:{},modelId:"default",thinking:"high"},{request:{provider:"synthetic",modelId:"plain",thinkingLevel:"high"},modelId:"plain",thinking:"off"}]){
    const {result,wrapper}=await ensure({...item.request,toolNames:[]});
    assert.equal(result.thinkingLevel,item.thinking);
    const path="http://localhost/api/agent/"+encodeURIComponent(result.sessionId),args={params:Promise.resolve({id:result.sessionId})};
    const read=await readAgent(new Request(path+"?systemPrompt=0",{headers:{Host:"localhost"}}),args);
    assert.equal(read.status,200);const {running,state}=await read.json();
    assert.equal(running,true);assert.equal(state.sessionId,result.sessionId);assert.deepEqual(state.model,{provider:"synthetic",id:item.modelId});
    assert.equal(state.thinkingLevel,item.thinking);assert.equal(state.isRunning,false);assert.equal(state.ownedNativeQueueCaptureObserved,false);assert.equal(state.isStreaming,false);assert.equal(state.isAgentRunActive,false);
    assert.equal(state.pendingMessageCount,0);assert.equal(state.queuedMessages.steering.length,0);assert.equal(state.queuedMessages.followUp.length,0);assert.equal(state.queuedMessages.pending.length,0);
    const tools=await agentCommand(new Request(path,{method:"POST",headers:{Host:"localhost","Content-Type":"application/json"},body:JSON.stringify({type:"get_tools"})}),args);
    assert.equal(tools.status,200);const resultTools=await tools.json();
    assert.equal(resultTools.success,true);assert.ok(Array.isArray(resultTools.data));assert.equal(resultTools.data.every(t=>t?.active===false),true);
    assert.ok(!wrapper.sessionFile||!existsSync(wrapper.sessionFile));assert.equal(fetches,0);
    assert.deepEqual(await readFile(settingsPath),settingsBefore);assert.deepEqual(await readFile(modelsPath),modelsBefore);
  }
});
