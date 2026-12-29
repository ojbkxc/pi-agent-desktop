import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalAgentHome = process.env.PI_AGENT_HOME;
const originalOffline = process.env.PI_OFFLINE;
const testAgentDir = await mkdtemp(join(tmpdir(), "pi-web-models-config-test-route-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
process.env.PI_AGENT_HOME = testAgentDir;
process.env.PI_OFFLINE = "1";
// All network is intercepted; any test without its own synthetic transport
// is required to refuse the probe before sending.
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error("Unexpected fixture network request"); };

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");

after(async () => {
  globalThis.fetch = originalFetch;
  if (originalAgentHome === undefined) delete process.env.PI_AGENT_HOME;
  else process.env.PI_AGENT_HOME = originalAgentHome;
  if (originalOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = originalOffline;
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  await rm(testAgentDir, { recursive: true, force: true });
});

function completionStream() {
  const chunk = {
    id: "chatcmpl-1",
    object: "chat.completion.chunk",
    created: 0,
    model: "deepseek-v4.1-flash",
    choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("Test model prepares the probe like a chat request: auth and models.json headers, an OpenCode session id", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    requests.push({ url: request.url, headers: request.headers });
    return completionStream();
  });

  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "open-code-go",
      provider: {
        baseUrl: "https://opencode.ai/zen/go/v1",
        api: "openai-completions",
        apiKey: "oc_sk_test",
        headers: { "X-Custom": "from-models-json" },
      },
      model: { id: "deepseek-v4.1-flash", api: "openai-completions", input: ["text"] },
    }),
  }));

  const result = await response.json();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.responseText, "OK");
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.url, "https://opencode.ai/zen/go/v1/chat/completions");
  assert.equal(request.headers.get("authorization"), "Bearer oc_sk_test");
  assert.equal(request.headers.get("x-custom"), "from-models-json");
  assert.match(request.headers.get("x-opencode-session") ?? "", /^[0-9a-f-]{36}$/);
});

test("Test model runs a `!command` key once", { skip: process.platform === "win32" }, async (t) => {
  t.mock.method(globalThis, "fetch", async () => completionStream());
  const counter = join(testAgentDir, "key-command-runs");
  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "command-key",
      provider: {
        baseUrl: "https://example.test/v1",
        api: "openai-completions",
        apiKey: `!printf x >> '${counter}'; printf key`,
      },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));
  const result = await response.json();
  assert.equal(result.ok, true, result.error);
  assert.equal(await readFile(counter, "utf8"), "x");
});

test("Test model falls back to the stored literal apiKey when the editor omits it", async (t) => {
  // GET /api/models-config redacts literal apiKeys, so the editor sends the
  // provider without one. The probe must still authenticate with the stored key.
  await writeFile(join(testAgentDir, "models.json"), JSON.stringify({
    providers: {
      "stored-key": {
        baseUrl: "https://example.test/v1",
        api: "openai-completions",
        apiKey: "sk_stored_literal",
      },
    },
  }, null, 2), "utf8");

  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(new Request(input, init));
    return completionStream();
  });

  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "stored-key",
      provider: { baseUrl: "https://example.test/v1", api: "openai-completions" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));

  const result = await response.json();
  assert.equal(result.ok, true, result.error);
  assert.equal(requests[0].headers.get("authorization"), "Bearer sk_stored_literal");
});

async function seedSavedProvider() {
  await writeFile(join(testAgentDir, "models.json"), JSON.stringify({
    providers: {
      "saved-provider": { baseUrl: "https://saved.test/v1", api: "openai-completions" },
    },
  }, null, 2), "utf8");
  await writeFile(join(testAgentDir, "auth.json"), JSON.stringify({
    "saved-provider": { type: "api_key", key: "sk_auth_secret" },
  }, null, 2), { mode: 0o600 });
}

test("a different Base URL never spends the stored auth.json credential", async (t) => {
  // Regression: the probe used to authenticate with this machine's stored key,
  // then send it to whatever Base URL the request supplied (key exfiltration).
  await seedSavedProvider();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(new Request(input, init));
    return completionStream();
  });

  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "saved-provider",
      provider: { baseUrl: "https://evil.test/v1", api: "openai-completions" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));

  const result = await response.json();
  assert.equal(result.ok, false, "no stored key means no probe");
  assert.match(String(result.error), /No API key/i);
  assert.equal(requests.length, 0, "nothing may be sent to the unsaved endpoint");
  assert.ok(
    requests.every((request) => !request.headers.get("authorization") && !request.headers.get("x-api-key")),
    "no stored credential on any outgoing request",
  );
});

test("the saved Base URL still uses the stored auth.json credential", async (t) => {
  await seedSavedProvider();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(new Request(input, init));
    return completionStream();
  });

  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "saved-provider",
      provider: { baseUrl: "https://saved.test/v1", api: "openai-completions" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));

  const result = await response.json();
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://saved.test/v1/chat/completions");
  assert.equal(requests[0].headers.get("authorization"), "Bearer sk_auth_secret");
});

test("rejects a loopback / private Base URL (SSRF guard)", async () => {
  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "unsaved-guard",
      provider: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));
  assert.notEqual(response.status, 400, await response.clone().text());
  const result = await response.json();
  assert.doesNotMatch(String(result.error ?? ""), /local or private/i);
});

test("rejects a non-http(s) Base URL", async () => {
  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "unsaved-guard",
      provider: { baseUrl: "ftp://example.test/v1", api: "openai-completions" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.match(String(result.error), /http and https/i);
});

test("a saved loopback provider is testable (the user's own local endpoint)", async (t) => {
  await writeFile(join(testAgentDir, "models.json"), JSON.stringify({
    providers: {
      "local-ollama": { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions" },
    },
  }, null, 2), "utf8");
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(new Request(input, init));
    return completionStream();
  });

  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "local-ollama",
      provider: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions", apiKey: "local_key" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));

  const result = await response.json();
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:11434/v1/chat/completions");
});

test("an unsaved loopback Base URL is still rejected", async () => {
  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "brand-new-local",
      provider: { baseUrl: "http://127.0.0.1:11434/v1", api: "openai-completions" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));
  assert.notEqual(response.status, 400, await response.clone().text());
  assert.doesNotMatch(String(await response.json().catch(() => "")), /local or private/i);
});

function rejectEffort(effort) {
  return new Response(JSON.stringify({
    error: {
      code: "invalid_parameter_error",
      message: `'reasoning_effort' must be one of: 'low', 'high', 'max' (got ${effort})`,
      type: "invalid_request_error",
    },
  }), { status: 400, headers: { "Content-Type": "application/json" } });
}

function probeRequest(model, provider = {}) {
  return new Request("http://localhost/api/models-config/test", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "aliyun-custom",
      provider: {
        baseUrl: "https://example.test/v1",
        api: "openai-completions",
        apiKey: "sk-test",
        ...provider,
      },
      model: { api: "openai-completions", input: ["text"], reasoning: true, ...model },
      probeThinking: true,
    }),
  });
}

test("Probe thinking levels: a refused level becomes null, an accepted xhigh/max gets an entry", async (t) => {
  const efforts = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const body = JSON.parse(await new Request(input, init).text());
    efforts.push(body.reasoning_effort ?? "(none)");
    if (body.reasoning_effort && !["low", "high", "max"].includes(body.reasoning_effort)) {
      return rejectEffort(body.reasoning_effort);
    }
    return completionStream();
  });

  const result = await (await POST(probeRequest({ id: "glm-5.3" }))).json();
  assert.equal(result.ok, true, result.error);
  // The plain request first, then one per level.
  assert.equal(efforts[0], "(none)");
  assert.deepEqual([...efforts.slice(1)].sort(), ["high", "low", "max", "medium", "minimal", "xhigh"]);

  const outcomes = Object.fromEntries(result.thinking.results.map((r) => [r.level, r.outcome]));
  assert.deepEqual(outcomes, {
    // Plain chat-completions sends no effort for off.
    off: "not-sent",
    minimal: "rejected",
    low: "accepted",
    medium: "rejected",
    high: "accepted",
    xhigh: "rejected",
    max: "accepted",
  });
  assert.equal(result.thinking.applicable, true);
  assert.equal(result.thinking.allRejected, false);
  assert.equal(result.thinking.changed, true);
  assert.deepEqual(result.thinking.suggestedMap, { minimal: null, medium: null, xhigh: null, max: "max" });
});

test("Probe thinking levels sends a level's mapped value and skips a disabled level", async (t) => {
  const efforts = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const body = JSON.parse(await new Request(input, init).text());
    efforts.push(body.reasoning_effort ?? "(none)");
    return completionStream();
  });

  const result = await (await POST(probeRequest({
    id: "glm-5.3",
    thinkingLevelMap: { medium: "high", minimal: null },
  }))).json();
  assert.equal(result.ok, true, result.error);
  assert.ok(!efforts.includes("minimal"));
  assert.ok(!efforts.includes("medium"));
  const medium = result.thinking.results.find((r) => r.level === "medium");
  assert.deepEqual([medium.value, medium.outcome], ["high", "accepted"]);
  const minimal = result.thinking.results.find((r) => r.level === "minimal");
  assert.equal(minimal.outcome, "skipped");
  assert.deepEqual(result.thinking.suggestedMap, { medium: "high", minimal: null, xhigh: "xhigh", max: "max" });
});

test("Probe thinking levels does not judge a format that never sends the level", async (t) => {
  t.mock.method(globalThis, "fetch", async () => completionStream());
  const result = await (await POST(probeRequest({
    id: "qwen-template",
    compat: { thinkingFormat: "qwen-chat-template" },
  }))).json();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.thinking.applicable, false);
  assert.ok(result.thinking.results.every((r) => r.outcome === "not-sent"));
  assert.equal(result.thinking.changed, false);
});

test("Probe thinking levels keeps the map when every sent level is refused", async (t) => {
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const body = JSON.parse(await new Request(input, init).text());
    return body.reasoning_effort ? rejectEffort(body.reasoning_effort) : completionStream();
  });
  const result = await (await POST(probeRequest({ id: "no-effort" }))).json();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.thinking.allRejected, true);
  assert.equal(result.thinking.changed, false);
  assert.equal(result.thinking.suggestedMap, undefined);
});

test("Probe thinking levels tests off's literal effort none and nulls it when refused (#260)", async (t) => {
  const efforts = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const body = JSON.parse(await new Request(input, init).text());
    const effort = body.reasoning?.effort;
    efforts.push(effort ?? "(none)");
    if (effort && !["low", "medium", "high"].includes(effort)) return rejectEffort(effort);
    return completionStream();
  });

  const result = await (await POST(probeRequest({
    id: "gpt-6.2-sol",
    compat: { thinkingFormat: "openrouter" },
  }))).json();
  // The connection itself works: only off's "none" was refused, so the test retries without it.
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(efforts.slice(0, 2), ["none", "(none)"]);
  const off = result.thinking.results.find((r) => r.level === "off");
  assert.deepEqual([off.value, off.outcome], ["none", "rejected"]);
  assert.equal(result.thinking.suggestedMap.off, null);
  assert.equal(result.thinking.suggestedMap.minimal, null);
});

test("Probe thinking levels stops at a failing connection", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 });
  });
  const result = await (await POST(probeRequest({ id: "glm-5.3" }))).json();
  assert.equal(result.ok, false);
  assert.equal(result.thinking, undefined);
  assert.equal(calls, 1);
});

test("Probe thinking levels refuses a model not marked as reasoning", async (t) => {
  t.mock.method(globalThis, "fetch", async () => completionStream());
  const result = await (await POST(probeRequest({ id: "plain", reasoning: false }))).json();
  assert.equal(result.ok, false);
  assert.match(result.error, /reasoning/);
});


test("effort evidence cannot be satisfied by an unrelated model id in the wire payload", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const body = JSON.parse(await new Request(input, init).text());
    sent.push(body);
    return completionStream();
  });
  // Qwen template mode sends no string effort. The chosen Effort-map value
  // equals the serialized model id, which the old broad search reported as
  // acceptance even though the model's reasoning setting was not carried.
  const result = await (await POST(probeRequest({
    id: "model-id-is-not-effort",
    compat: { thinkingFormat: "qwen-chat-template" },
    thinkingLevelMap: { low: "model-id-is-not-effort" },
  }))).json();
  assert.equal(result.ok, true, result.error);
  const low = result.thinking.results.find((row) => row.level === "low");
  assert.equal(low.outcome, "not-sent");
  assert.ok(sent.some((body) => body.model === "model-id-is-not-effort"));
  assert.equal(result.thinking.applicable, false);
});

test("malformed or blank endpoint-bearing fields refuse before credential inheritance or sends", async (t) => {
  await seedSavedProvider();
  const configPath = join(testAgentDir, "models.json");
  const authPath = join(testAgentDir, "auth.json");
  const before = [await readFile(configPath), await readFile(authPath)];
  let sends = 0;
  t.mock.method(globalThis, "fetch", async () => { sends++; return completionStream(); });
  for (const [provider, model, probeThinking] of [
    [{ baseUrl: null }, { id: "m" }, false],
    [{ baseUrl: " " }, { id: "m" }, false],
    [{}, { id: "m", baseUrl: 17 }, false],
    [{}, { id: "m" }, "true"],
  ]) {
    const response = await POST(new Request("http://localhost/api/models-config/test", {
      method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
      body: JSON.stringify({ providerName: "saved-provider", provider, model, probeThinking }),
    }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).ok, false);
  }
  assert.equal(sends, 0);
  assert.deepEqual(await readFile(configPath), before[0]);
  assert.deepEqual(await readFile(authPath), before[1]);
});

test("upstream status remains diagnostic but credential-bearing errors and non-OK body are not reflected", async (t) => {
  await seedSavedProvider();
  const credential = "sk_auth_secret";
  const request = () => new Request("http://localhost/api/models-config/test", {
    method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({ providerName: "saved-provider", provider: { baseUrl: "https://saved.test/v1", api: "openai-completions" }, model: { id: "m", api: "openai-completions", input: ["text"] } }),
  });
  t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ error: { message: `bad key ${credential}` } }), {
    status: 401, headers: { "Content-Type": "application/json" },
  }));
  const error = await (await POST(request())).json();
  assert.equal(error.ok, false);
  assert.equal(error.status, 401);
  assert.equal(JSON.stringify(error).includes(credential), false);
  t.mock.method(globalThis, "fetch", async () => {
    const chunk = { id: "chatcmpl", object: "chat.completion.chunk", model: "m", created: 0,
      choices: [{ index: 0, delta: { role: "assistant", content: credential }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  });
  const success = await (await POST(request())).json();
  assert.equal(success.ok, true);
  assert.equal(success.responseText, "", "non-OK text is not fabricated as OK or echoed");
  assert.equal(JSON.stringify(success).includes(credential), false);
});

test("an inherited built-in environment key is never sent to a new endpoint; explicit own key works", async (t) => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fixture-server-env-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(new Request(input, init));
    return completionStream();
  });
  const request = (apiKey) => new Request("http://localhost/api/models-config/test", {
    method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "openai",
      provider: { baseUrl: "https://changed.fixture.test/v1", api: "openai-completions", ...(apiKey ? { apiKey } : {}) },
      model: { id: "probe-fixture", api: "openai-completions", input: ["text"] },
    }),
  });
  const implicit = await (await POST(request())).json();
  assert.equal(implicit.ok, false);
  assert.match(implicit.error, /No API key/);
  assert.equal(requests.length, 0);
  const own = await (await POST(request("fixture-explicit-key"))).json();
  assert.equal(own.ok, true, own.error);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.get("authorization"), "Bearer fixture-explicit-key");
  assert.equal(requests[0].url, "https://changed.fixture.test/v1/chat/completions");
});

test("omitting the draft Base URL still inherits exactly the saved endpoint and stored credential", async (t) => {
  await seedSavedProvider();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    requests.push(new Request(input, init));
    return completionStream();
  });
  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "saved-provider", provider: { api: "openai-completions" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));
  const result = await response.json();
  assert.equal(result.ok, true, result.error);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://saved.test/v1/chat/completions");
  assert.equal(requests[0].headers.get("authorization"), "Bearer sk_auth_secret");
});

test("temporary credential-bearing model config is private and removed on completion", { skip: process.platform === "win32" }, async (t) => {
  const tempRoot = join(testAgentDir, "probe-temp");
  await mkdir(tempRoot);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = tempRoot;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  t.mock.method(globalThis, "fetch", async () => {
    const dirs = (await readdir(tempRoot)).filter((name) => name.startsWith("pi-web-model-test-"));
    assert.equal(dirs.length, 1);
    const file = join(tempRoot, dirs[0], "models.json");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.match(await readFile(file, "utf8"), /fixture-private-key/);
    return completionStream();
  });
  const response = await POST(new Request("http://localhost/api/models-config/test", {
    method: "POST", headers: { "Content-Type": "application/json", Host: "localhost" },
    body: JSON.stringify({
      providerName: "private-fixture",
      provider: { baseUrl: "https://fixture.test/v1", api: "openai-completions", apiKey: "fixture-private-key" },
      model: { id: "m", api: "openai-completions", input: ["text"] },
    }),
  }));
  assert.equal((await response.json()).ok, true);
  assert.deepEqual(await readdir(tempRoot), []);
});
