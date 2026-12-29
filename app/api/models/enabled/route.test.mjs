import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-enabled-models-api-"));
const agentDir = join(root, "agent");
const cwd = join(root, "project");
const otherCwd = join(root, "second-project");
const deniedCwd = join(root, "denied-project");
const settingsPath = join(agentDir, "settings.json");
const modelsPath = join(agentDir, "models.json");
const credential = "fake-fixture-credential";
process.env.PI_AGENT_HOME = root;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
for (const path of [agentDir, cwd, otherCwd, deniedCwd]) await mkdir(path);
const model = (id) => ({ id, name: id, reasoning: true, contextWindow: 12345, thinkingLevelMap: { low: "low", high: "high" } });
await writeFile(modelsPath, JSON.stringify({ providers: {
  acme: { baseUrl: "https://fixture.invalid/v1", api: "openai-completions", apiKey: credential, models: [model("one"), model("two-renamed"), model("team/three")] },
  other: { baseUrl: "https://other.fixture.invalid/v1", api: "openai-completions", apiKey: credential, models: [model("one")] },
} }));
const originalModels = await readFile(modelsPath);
after(async () => rm(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET, PUT } = await jiti.import("./route.ts");
const { GET: picker } = await jiti.import("../route.ts");
const { allowFileRoot } = await jiti.import("../../../../lib/file-access.ts");
const { trustProject } = await jiti.import("../../../../lib/project-trust.ts");
const { invalidateModelsCache } = await jiti.import("../../../../lib/models-cache.ts");
allowFileRoot(cwd);
allowFileRoot(otherCwd);
const put = (body, headers = { "Content-Type": "application/json", Host: "localhost" }) =>
  PUT(new Request("http://localhost/api/models/enabled", { method: "PUT", headers, body: JSON.stringify(body) }));
const get = (dir = cwd) => GET(new Request(`http://localhost/api/models/enabled?cwd=${encodeURIComponent(dir)}`, { headers: { Host: "localhost" } }));
const set = async (enabledModels) => {
  await writeFile(settingsPath, JSON.stringify({ theme: "dark", ...(enabledModels === undefined ? {} : { enabledModels }) }));
  invalidateModelsCache();
};
const models = (view) => Object.fromEntries(view.providers.flatMap((provider) => provider.models.map((row) => [row.ref, row])));
const visible = (view) => Object.keys(models(view)).filter((ref) => models(view)[ref].enabled).sort();

test("actual model editor and picker expose identical first-match pins, IDs and capabilities", async () => {
  const patterns = ["acme/one", "acme/**:high", "other/*", "gone/private:low"];
  await set(patterns);
  const response = await get();
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.deepEqual(view.patterns, patterns);
  assert.deepEqual(view.stalePatterns, ["gone/private:low"]);
  assert.equal(view.scope, "global");
  const items = models(view);
  assert.equal(items["acme/one"].thinkingPin, undefined);
  assert.equal(items["acme/team/three"].thinkingPin, "high");
  assert.equal(items["acme/team/three"].contextWindow, 12345);
  assert.equal(view.providers.find((provider) => provider.id === "acme").kind, "custom");
  const selection = await picker(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(cwd)}`));
  assert.equal(selection.status, 200);
  const catalog = await selection.json();
  const reportedPins = Object.fromEntries(Object.entries(items).filter(([, row]) => row.thinkingPin).map(([ref, row]) => [ref, row.thinkingPin]));
  assert.deepEqual(reportedPins, catalog.thinkingLevelPins);
  assert.deepEqual(visible(view), catalog.modelList.map((m) => `${m.provider}/${m.id}`).sort());
  assert.equal(JSON.stringify(view).includes(credential), false);

  // Expanding the broad pinned pattern after a toggle must not promote its
  // later pin over the first, explicit unpinned match.
  const edited = await put({ cwd, op: "models", refs: ["acme/two-renamed"], enabled: false });
  assert.equal(edited.status, 200);
  const afterEdit = models(await edited.json());
  assert.equal(afterEdit["acme/one"].thinkingPin, undefined);
  assert.equal(afterEdit["acme/team/three"].thinkingPin, "high");
  const updatedPicker = await (await picker(new Request(`http://localhost/api/models?cwd=${encodeURIComponent(cwd)}`))).json();
  assert.deepEqual(
    Object.fromEntries(Object.entries(afterEdit).filter(([, row]) => row.thinkingPin).map(([ref, row]) => [ref, row.thinkingPin])),
    updatedPicker.thinkingLevelPins,
  );
  assert.deepEqual(await readFile(modelsPath), originalModels);
});

test("simultaneous toggles from different project dirs persist both changes, keep stale and pins", async () => {
  await set(["acme/**:high", "other/*", "gone/private:low"]);
  const results = await Promise.all([
    put({ cwd, op: "models", refs: ["acme/one"], enabled: false }),
    put({ cwd: otherCwd, op: "models", refs: ["acme/two-renamed"], enabled: false }),
  ]);
  assert.deepEqual(results.map((response) => response.status), [200, 200]);
  const current = await (await get()).json();
  assert.deepEqual(visible(current), ["acme/team/three", "other/one"]);
  assert.equal(models(current)["acme/team/three"].thinkingPin, "high");
  assert.deepEqual(current.stalePatterns, ["gone/private:low"]);
  const saved = JSON.parse(await readFile(settingsPath));
  assert.equal(saved.theme, "dark");
  assert.deepEqual(saved.enabledModels, current.patterns);
  const last = await put({ cwd, op: "models", refs: visible(current), enabled: false });
  assert.equal(last.status, 409);
  assert.equal((await last.json()).reason, "last-model");
  assert.deepEqual(JSON.parse(await readFile(settingsPath)), saved);
});

test("resync rewrites exact model alias with pin, prunes only explicit stale entries and clears scope", async () => {
  await set(["acme/two:low", "other/*", "gone/private:low"]);
  const response = await put({ cwd, op: "resync", renames: [], modelRenames: [{ from: "acme/two", to: "acme/two-renamed" }], fullyEnabled: ["other"] });
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.deepEqual(visible(view), ["acme/two-renamed", "other/one"]);
  assert.equal(models(view)["acme/two-renamed"].thinkingPin, "low");
  assert.deepEqual(view.stalePatterns, ["gone/private:low"]);
  const prune = await put({ cwd, op: "prune" });
  assert.equal(prune.status, 200);
  const pruned = await prune.json();
  assert.deepEqual(pruned.stalePatterns, []);
  assert.deepEqual(visible(pruned), visible(view));
  const clear = await put({ cwd, op: "clear" });
  assert.equal(clear.status, 200);
  assert.equal((await clear.json()).allEnabled, true);
  assert.deepEqual(JSON.parse(await readFile(settingsPath)), { theme: "dark" });
  assert.deepEqual(await readFile(modelsPath), originalModels);
});

test("invalid commands and denied cwd are rejected; trusted malformed settings cannot report successful read/no-op", async () => {
  await set(["acme/**"]);
  const before = await readFile(settingsPath);
  for (const body of [null, [], { cwd, op: "provider", enabled: true }, { cwd, op: "models", refs: [true], enabled: false }, { cwd, op: "resync", renames: [{ from: "a", to: 1 }] }, { cwd: false, op: "clear" }]) {
    assert.equal((await put(body)).status, 400);
  }
  assert.equal((await put({ cwd: deniedCwd, op: "clear" })).status, 403);
  assert.equal((await put({ cwd, op: "clear" }, { "Content-Type": "application/json", Host: "localhost", Origin: "https://evil.invalid" })).status, 403);
  assert.deepEqual(await readFile(settingsPath), before);

  const local = join(cwd, ".pi");
  await mkdir(local);
  const projectPath = join(local, "settings.json");
  await writeFile(projectPath, JSON.stringify({ enabledModels: ["other/*"] }));
  assert.equal((await (await get()).json()).scope, "global");
  trustProject(cwd, agentDir);
  const trusted = await (await get()).json();
  assert.equal(trusted.scope, "project");
  assert.equal(trusted.editable, false);
  const conflict = await put({ cwd, op: "clear" });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).reason, "project-scope");
  assert.deepEqual(await readFile(settingsPath), before);

  for (const malformed of ["{ corrupt fixture", '{"enabledModels":42}', '{"enabledModels":[null]}']) {
    await writeFile(projectPath, malformed);
    const read = await get();
    assert.equal(read.status, 500);
    const noOp = await put({ cwd, op: "models", refs: [], enabled: true });
    assert.equal(noOp.status, 500);
    assert.equal((await noOp.json()).error, "Unable to save model selection. Check your configuration and try again.");
    assert.equal(await readFile(projectPath, "utf8"), malformed);
    assert.deepEqual(await readFile(settingsPath), before);
  }
  await writeFile(projectPath, "{}");
  await writeFile(settingsPath, "{ corrupt fixture global");
  assert.equal((await get()).status, 500);
  assert.equal((await put({ cwd, op: "clear" })).status, 500);
  assert.equal(await readFile(settingsPath, "utf8"), "{ corrupt fixture global");
  assert.deepEqual(await readFile(modelsPath), originalModels);
});
