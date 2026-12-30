import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalEnvironment = Object.fromEntries(["PI_CODING_AGENT_DIR", "PI_AGENT_HOME", "PI_OFFLINE", "HOME", "USERPROFILE"].map((name) => [name, process.env[name]]));
const testRoot = mkdtempSync(join(tmpdir(), "pi-web-compaction-route-"));
const testAgentDir = join(testRoot, "agent");
mkdirSync(testAgentDir);
const home = join(testRoot, "home");
mkdirSync(home);
Object.assign(process.env, { PI_CODING_AGENT_DIR: testAgentDir, PI_AGENT_HOME: testRoot, PI_OFFLINE: "1", HOME: home, USERPROFILE: home });
const originalFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => { networkCalls++; throw new Error("unexpected fixture network request"); };

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT } = await jiti.import("./route.ts");
const { SettingsManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { createCompactionSettingsManager } = await jiti.import("../../../../lib/compaction-policy.ts");

after(() => {
  assert.equal(networkCalls, 0);
  globalThis.fetch = originalFetch;
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(testRoot, { recursive: true, force: true, maxRetries: 3 });
});

const settingsPath = join(testAgentDir, "pi-web", "settings.json");

function putRequest(body, { contentType = "application/json", origin } = {}) {
  const headers = { "Content-Type": contentType, Host: "localhost" };
  if (origin) headers.Origin = origin;
  return new Request("http://localhost/api/compaction/settings", {
    method: "PUT",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

test("GET returns the policy, its defaults, limits and candidate list", async () => {
  const response = await GET();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.policy, {
    mode: "balanced",
    keepRecentTokens: 65536,
    compactionModel: "auto",
    preferredModels: [],
  });
  assert.deepEqual(body.defaults, body.policy);
  assert.deepEqual(body.limits, {
    keepRecentTokens: { min: 16384, max: 262144, default: 65536 },
    preferredModels: { max: 8 },
  });
  assert.ok(Array.isArray(body.candidates));
  for (const candidate of body.candidates) {
    assert.equal(typeof candidate.provider, "string");
    assert.equal(typeof candidate.modelId, "string");
    assert.equal(typeof candidate.label, "string");
    assert.equal(typeof candidate.priceConfirmed, "boolean");
    assert.equal("apiKey" in candidate, false);
  }
  // No default model configured yet: the hint is absent rather than invented.
  assert.equal(body.thresholds, null);
});

test("GET reports the default model's real trigger per tier", async () => {
  // The labels ("balanced 50%") must describe the trigger the SDK will use.
  writeFileSync(join(testAgentDir, "models.json"), JSON.stringify({
    providers: {
      acme: {
        baseUrl: "https://example.invalid/v1",
        api: "openai-completions",
        models: [{ id: "m1", contextWindow: 128_000, maxTokens: 4_096 }],
      },
    },
  }));
  writeFileSync(join(testAgentDir, "settings.json"), JSON.stringify({
    defaultProvider: "acme",
    defaultModel: "m1",
  }));

  const response = await GET();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.thresholds.model, "acme/m1");
  assert.equal(body.thresholds.contextWindow, 128_000);
  assert.deepEqual(body.thresholds.modes.balanced, { trigger: 64_000, percent: 50, applied: true });
  assert.deepEqual(body.thresholds.modes.long, { trigger: 102_400, percent: 80, applied: true });
  assert.deepEqual(body.thresholds.modes.native, {
    trigger: 128_000 - 16_384,
    percent: ((128_000 - 16_384) / 128_000) * 100,
    applied: true,
  });
});

test("PUT refuses an untrusted origin and a non-JSON content type", async () => {
  let response = await PUT(putRequest({ mode: "long" }, { origin: "https://evil.example" }));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Untrusted API request" });

  response = await PUT(putRequest({ mode: "long" }, { contentType: "text/plain" }));
  assert.equal(response.status, 415);
  assert.deepEqual(await response.json(), { error: "Content-Type must be application/json" });
});

test("PUT refuses a malformed body and every invalid field", async () => {
  let response = await PUT(putRequest("{not json"));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid JSON body" });

  const refuses = async (body, pattern) => {
    const result = await PUT(putRequest(body));
    assert.equal(result.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.match((await result.json()).error, pattern);
  };

  await refuses({}, /No compaction settings/);
  await refuses({ mode: "cheap" }, /mode must be one of balanced, long, native/);
  await refuses({ compactionModel: "free" }, /compactionModel must be one of auto, current, preferred/);
  await refuses({ keepRecentTokens: 16383 }, /between 16384 and 262144/);
  await refuses({ keepRecentTokens: 262145 }, /between 16384 and 262144/);
  await refuses({ keepRecentTokens: 65536.5 }, /between 16384 and 262144/);
  await refuses({ preferredModels: ["openai"] }, /at most 8/);
  await refuses({ preferredModels: Array(9).fill("a/b") }, /at most 8/);
  await refuses({ keep_recent: 1 }, /Unknown compaction setting: keep_recent/);
});

test("PUT applies a partial patch, merges atomically and keeps other keys", async () => {
  mkdirSync(join(testAgentDir, "pi-web"), { recursive: true });
  writeFileSync(settingsPath, JSON.stringify({ other: 1, artifactsPrompt: false }));

  let response = await PUT(putRequest({ mode: "long", compactionModel: "preferred" }));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).policy, {
    mode: "long",
    keepRecentTokens: 65536,
    compactionModel: "preferred",
    preferredModels: [],
  });

  response = await PUT(putRequest({ preferredModels: ["acme/flash"], keepRecentTokens: 32768 }));
  assert.deepEqual((await response.json()).policy, {
    mode: "long",
    keepRecentTokens: 32768,
    compactionModel: "preferred",
    preferredModels: ["acme/flash"],
  });

  const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(stored.other, 1);
  assert.equal(stored.artifactsPrompt, false);
  assert.deepEqual(stored.compactionPolicy, {
    mode: "long",
    keepRecentTokens: 32768,
    compactionModel: "preferred",
    preferredModels: ["acme/flash"],
  });

  // The next GET reads the same effective policy back.
  const body = await (await GET()).json();
  assert.deepEqual(body.policy, stored.compactionPolicy);
});

test("a failed write answers 500 and leaves the file byte-identical with no temp file behind", async () => {
  const dir = join(testAgentDir, "pi-web");
  mkdirSync(dir, { recursive: true });
  const original = JSON.stringify({ other: 1, compactionPolicy: { mode: "long" } });
  writeFileSync(settingsPath, original);
  const fileMode = statSync(settingsPath).mode & 0o777;
  const dirMode = statSync(dir).mode & 0o777;
  // The atomic write drops a temp file beside the target and renames over it.
  // Denying the file makes the rename fail on Windows; denying the directory
  // makes the temp write fail on POSIX, where a read-only file renames fine.
  chmodSync(settingsPath, 0o444);
  chmodSync(dir, 0o555);
  try {
    const response = await PUT(putRequest({ mode: "native" }));
    assert.equal(response.status, 500);
    assert.ok((await response.json()).error);
  } finally {
    chmodSync(dir, dirMode);
    chmodSync(settingsPath, fileMode);
  }
  assert.equal(readFileSync(settingsPath, "utf8"), original);
  assert.deepEqual(readdirSync(dir), ["settings.json"]);
  // Reading still works after the failure: the policy is the one on disk.
  const body = await (await GET()).json();
  assert.equal(body.policy.mode, "long");
});


test("global compaction catalog and thresholds ignore a nested project even inside agent storage", async () => {
  const globalPath = join(testAgentDir, "settings.json");
  const oldGlobal = readFileSync(globalPath);
  const project = join(testAgentDir, ".pi");
  const globalExtensions = join(testAgentDir, "extensions");
  mkdirSync(join(project, "extensions"), { recursive: true });
  mkdirSync(globalExtensions, { recursive: true });
  const marker = "__piCompactionScopeFixture";
  globalThis[marker] = { global: 0, project: 0 };
  try {
    writeFileSync(globalPath, JSON.stringify({
      defaultProvider: "acme", defaultModel: "m1",
      compaction: { reserveTokens: 24000, modelOverrides: { "acme/m1": { reserveTokens: 32000 } } },
    }));
    writeFileSync(join(project, "settings.json"), JSON.stringify({
      defaultProvider: "acme", defaultModel: "m1", compaction: { modelOverrides: { "acme/m1": { reserveTokens: 1000 } } },
    }));
    writeFileSync(join(globalExtensions, "global.ts"), `export default function() { globalThis.${marker}.global++; }`);
    writeFileSync(join(project, "extensions", "shadow.ts"), `export default function() { globalThis.${marker}.project++; }`);
    const source = readFileSync(globalPath);
    const response = await GET();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(globalThis[marker].project, 0, "global enumeration must not execute project extensions");
    assert.equal(globalThis[marker].global, 1, "global extension compatibility is retained");
    assert.equal(body.thresholds.model, "acme/m1");
    assert.equal(body.thresholds.contextWindow, 128000);
    assert.deepEqual(body.thresholds.modes.balanced, { trigger: 96000, percent: 75, applied: false });
    assert.deepEqual(body.thresholds.modes.long, body.thresholds.modes.balanced);
    assert.deepEqual(body.thresholds.modes.native, { trigger: 96000, percent: 75, applied: true });
    // A genuine project session with an independently trusted scope still
    // honors its project override over the same global default.
    const session = createCompactionSettingsManager(SettingsManager.create(testAgentDir, testAgentDir, { projectTrusted: true }));
    assert.equal(session.getCompactionSettings({ provider: "acme", id: "m1", contextWindow: 128000 }).reserveTokens, 1000);
    assert.equal(session.getDefaultModel(), "m1");
    assert.deepEqual(readFileSync(globalPath), source);
  } finally {
    delete globalThis[marker];
    rmSync(project, { recursive: true, force: true });
    rmSync(globalExtensions, { recursive: true, force: true });
    writeFileSync(globalPath, oldGlobal);
  }
});


test("corrupt application settings stay byte-identical and the write error cannot expose their contents", async () => {
  const original = readFileSync(settingsPath);
  const damaged = Buffer.from('{"fixture-secret":"must-not-echo", "compactionPolicy": nope}');
  try {
    writeFileSync(settingsPath, damaged);
    const response = await PUT(putRequest({ mode: "native" }));
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Failed to save compaction settings" });
    assert.deepEqual(readFileSync(settingsPath), damaged);
    assert.equal((await (await GET()).json()).policy.mode, "balanced", "tolerant read stays as documented");
  } finally {
    writeFileSync(settingsPath, original);
  }
});

test("invalid SDK token setting hides only the threshold hint, not the policy", async () => {
  const globalPath = join(testAgentDir, "settings.json");
  const original = readFileSync(globalPath);
  try {
    writeFileSync(globalPath, JSON.stringify({ defaultProvider: "acme", defaultModel: "m1", compaction: { reserveTokens: "bad" } }));
    const response = await GET();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.thresholds, null);
    assert.equal(body.policy.mode, "long");
    assert.ok(Array.isArray(body.candidates));
  } finally {
    writeFileSync(globalPath, original);
  }
});

test("concurrent partial PUTs in the server preserve sibling settings and unknown policy fields", async () => {
  const original = readFileSync(settingsPath);
  try {
    writeFileSync(settingsPath, JSON.stringify({ artifactsPrompt: false, compactionPolicy: { future: { value: 1 } } }));
    const responses = await Promise.all([
      PUT(putRequest({ mode: "long" })),
      PUT(putRequest({ keepRecentTokens: 32768 })),
      PUT(putRequest({ preferredModels: ["acme/vendor/flash"] })),
    ]);
    assert.deepEqual(responses.map((response) => response.status), [200, 200, 200]);
    const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
    assert.equal(stored.artifactsPrompt, false);
    assert.deepEqual(stored.compactionPolicy, {
      future: { value: 1 },
      mode: "long",
      keepRecentTokens: 32768,
      preferredModels: ["acme/vendor/flash"],
    });
    assert.equal((await (await GET()).json()).policy.keepRecentTokens, 32768);
  } finally {
    writeFileSync(settingsPath, original);
  }
});
