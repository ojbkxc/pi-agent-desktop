import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-model-default-api-"));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const foreign = join(root, "foreign");
const settingsPath = join(agentDir, "settings.json");
const modelsPath = join(agentDir, "models.json");
const secret = "fixture-key-not-real";
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_AGENT_HOME = root;
process.env.PI_OFFLINE = "1";
await mkdir(agentDir);
await mkdir(cwd);
await mkdir(foreign);
await writeFile(modelsPath, JSON.stringify({ providers: { acme: {
  baseUrl: "https://fixture.invalid/v1", api: "openai-completions", apiKey: secret,
  models: [
    { id: "one", name: "Acme One", reasoning: true, thinkingLevelMap: { low: "low", high: "high" }, input: ["text"] },
    { id: "two", name: "Acme Two", input: ["text", "image"] },
  ],
} } }));
after(async () => rm(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET } = await jiti.import("../route.ts");
const { PUT } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../../lib/file-access.ts");
const { trustProject } = await jiti.import("../../../../lib/project-trust.ts");
const { invalidateModelsCache } = await jiti.import("../../../../lib/models-cache.ts");
allowFileRoot(cwd);

const put = (body, headers = { "Content-Type": "application/json", Host: "localhost" }) =>
  PUT(new Request("http://localhost/api/models/default", { method: "PUT", headers, body: JSON.stringify(body) }));
const get = () => GET(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(cwd)}`, { headers: { Host: "localhost" } }));
const settings = (value) => writeFile(settingsPath, JSON.stringify(value));

test("malformed JSON values and invalid cwd never write settings or fall back", async () => {
  await settings({ defaultProvider: "acme", defaultModel: "one", defaultThinkingLevel: "low" });
  const before = await readFile(settingsPath);
  for (const body of [null, [], 0, "high", { cwd: 42, thinkingLevel: "high" }, { cwd, provider: "acme" }, { cwd, thinkingLevel: "invalid" }, { cwd, modelId: "one" }]) {
    const response = await put(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.ok((await response.json()).error);
  }
  assert.equal((await put({ cwd: foreign, thinkingLevel: "high" })).status, 403);
  assert.equal((await put({ cwd, thinkingLevel: "high" }, { "Content-Type": "application/json", Host: "localhost", Origin: "https://evil.invalid" })).status, 403);
  assert.deepEqual(await readFile(settingsPath), before);
});

test("real picker and default API share provider selection, capability, pins and durable settings", async () => {
  await settings({ defaultProvider: "acme", defaultModel: "one", defaultThinkingLevel: "low", enabledModels: ["acme/one:high"] });
  invalidateModelsCache();
  const originalModels = await readFile(modelsPath);
  const listed = await get();
  assert.equal(listed.status, 200);
  const body = await listed.json();
  assert.equal(body.modelList.length, 1);
  assert.deepEqual(body.modelList.map(({ id, name, provider, input }) => ({ id, name, provider, input })), [
    { id: "one", name: "Acme One", provider: "acme", input: ["text"] },
  ]);
  assert.deepEqual(body.defaultModel, { provider: "acme", modelId: "one" });
  assert.equal(body.defaultThinkingLevel, "high");
  assert.equal(body.savedDefaultThinkingLevel, "low");
  assert.equal(body.thinkingLevelPins["acme/one"], "high");
  assert.ok(body.thinkingLevels["acme:one"].includes("high"));
  assert.deepEqual(body.thinkingLevelMaps["acme:one"], { low: "low", high: "high" });
  assert.equal(JSON.stringify(body).includes(secret), false);
  const before = await readFile(settingsPath);
  const unavailable = await put({ cwd, provider: "acme", modelId: "two" });
  assert.equal(unavailable.status, 404, await unavailable.text());
  assert.deepEqual(await readFile(settingsPath), before);

  const saved = await put({ cwd, provider: "acme", modelId: "one", thinkingLevel: "medium" });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { ok: true, defaultModel: { provider: "acme", modelId: "one" }, defaultThinkingLevel: "medium" });
  const durable = JSON.parse(await readFile(settingsPath));
  assert.equal(durable.defaultProvider, "acme");
  assert.equal(durable.defaultModel, "one");
  assert.equal(durable.defaultThinkingLevel, "medium");
  assert.deepEqual(durable.enabledModels, ["acme/one:high"]);
  const refreshed = await (await get()).json();
  assert.equal(refreshed.savedDefaultThinkingLevel, "medium", "the successful write invalidates the cached picker");
  assert.equal(refreshed.defaultThinkingLevel, "high", "the scope pin is not rewritten");
  assert.deepEqual(await readFile(modelsPath), originalModels);
});

test("trusted project shadow and malformed settings refuse success; raw errors never escape", async () => {
  const local = join(cwd, ".pi");
  await mkdir(local);
  const projectSettings = join(local, "settings.json");
  await writeFile(projectSettings, JSON.stringify({ defaultThinkingLevel: "off" }));
  // The same file is ignored before trust is explicitly recorded. An
  // untrusted repository cannot shadow global defaults or run its settings.
  const untrusted = await put({ cwd, thinkingLevel: "low" });
  assert.equal(untrusted.status, 200);
  assert.equal(JSON.parse(await readFile(settingsPath)).defaultThinkingLevel, "low");
  assert.equal(JSON.parse(await readFile(projectSettings)).defaultThinkingLevel, "off");
  assert.equal(trustProject(cwd, agentDir).trusted, true);
  const before = await readFile(settingsPath);
  const shadow = await put({ cwd, thinkingLevel: "high" });
  assert.equal(shadow.status, 409);
  const conflict = await shadow.json();
  assert.equal(conflict.reason, "project-scope");
  assert.deepEqual(conflict.keys, ["defaultThinkingLevel"]);
  assert.equal(conflict.settingsPath.endsWith("settings.json"), true);
  assert.deepEqual(await readFile(settingsPath), before);
  await writeFile(projectSettings, "{ malformed fixture project settings");
  const broken = await put({ cwd, thinkingLevel: "high" });
  assert.equal(broken.status, 500);
  assert.equal((await broken.json()).error, "Unable to save default preferences. Check your configuration and try again.");
  assert.deepEqual(await readFile(settingsPath), before);
  assert.equal(await readFile(projectSettings, "utf8"), "{ malformed fixture project settings");

  await writeFile(projectSettings, "{}");
  await writeFile(settingsPath, "{ malformed fixture global settings");
  const invalidGlobal = await put({ cwd, thinkingLevel: "high" });
  assert.equal(invalidGlobal.status, 500);
  assert.equal((await invalidGlobal.json()).error, "Unable to save default preferences. Check your configuration and try again.");
  assert.equal(await readFile(settingsPath, "utf8"), "{ malformed fixture global settings");
});
