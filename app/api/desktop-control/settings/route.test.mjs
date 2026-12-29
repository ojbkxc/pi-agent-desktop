import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * `/api/desktop-control/settings` — GET/PUT for desktop control preferences.
 *
 * Pinned here: default shape (off / sensitive), partial PUT and merge on disk,
 * the 403/415/413/400/500 ladder (origin, local-only, content type, body bound,
 * malformed JSON, field types), and a corrupt settings file: GET falls back to
 * the defaults and PUT answers a JSON 500 instead of taking the server down.
 */

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const testAgentDir = mkdtempSync(join(tmpdir(), "pi-web-desktop-control-route-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, PUT } = await jiti.import("./route.ts");
const { RELAY_MARK_HEADER } = await jiti.import("@/lib/relay/mark.ts");

after(() => {
  if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
  rmSync(testAgentDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const settingsPath = join(testAgentDir, "pi-web", "settings.json");

function request({ method = "PUT", url = "http://localhost/api/desktop-control/settings", body, contentType = "application/json", headers = {} } = {}) {
  const merged = { Host: "localhost", ...headers };
  if (contentType !== null) merged["Content-Type"] = contentType;
  return new Request(url, {
    method,
    headers: merged,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

function putRequest(body, options = {}) {
  return request({ method: "PUT", body, ...options });
}

async function resetSettings(contents) {
  mkdirSync(dirname(settingsPath), { recursive: true });
  if (contents === undefined) rmSync(settingsPath, { force: true });
  else writeFileSync(settingsPath, contents);
}

test("GET defaults to off / sensitive with no-store", async () => {
  await resetSettings();
  const response = await GET(request({ method: "GET", contentType: null }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { enabled: false, approvalMode: "sensitive" });

  const untrusted = await GET(request({
    method: "GET",
    contentType: null,
    headers: { Host: "evil.example", Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
  }));
  assert.equal(untrusted.status, 403);
  assert.deepEqual(await untrusted.json(), { error: "Untrusted API request" });
});

test("PUT writes the desktopControl key, echoes the effective value, GET reads it back", async () => {
  await resetSettings(JSON.stringify({ version: 1, artifactsPrompt: false }));

  let response = await PUT(putRequest({ enabled: true }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await response.json(), { enabled: true, approvalMode: "sensitive" });
  let stored = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(stored.desktopControl, { enabled: true, approvalMode: "sensitive" });
  assert.equal(stored.artifactsPrompt, false, "other settings keys survive");

  response = await PUT(putRequest({ approvalMode: "all" }));
  assert.deepEqual(await response.json(), { enabled: true, approvalMode: "all" });
  stored = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(stored.desktopControl, { enabled: true, approvalMode: "all" });

  assert.deepEqual(await (await GET(request({ method: "GET", contentType: null }))).json(), { enabled: true, approvalMode: "all" });

  response = await PUT(putRequest({ enabled: false, approvalMode: "sensitive" }));
  assert.deepEqual(await response.json(), { enabled: false, approvalMode: "sensitive" });
});

test("PUT refuses untrusted origins, relayed/remote requests, and non-JSON bodies", async () => {
  await resetSettings();

  let response = await PUT(putRequest({ enabled: true }, {
    headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" },
  }));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: "Untrusted API request" });

  response = await PUT(putRequest({ enabled: true }, { headers: { Host: "evil.example" } }));
  assert.equal(response.status, 403);

  response = await PUT(putRequest({ enabled: true }, { headers: { [RELAY_MARK_HEADER]: "phone" } }));
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /on this computer/);

  response = await PUT(putRequest({ enabled: true }, { contentType: "text/plain" }));
  assert.equal(response.status, 415);
  assert.deepEqual(await response.json(), { error: "Content-Type must be application/json" });

  assert.deepEqual(await (await GET(request({ method: "GET", contentType: null }))).json(), { enabled: false, approvalMode: "sensitive" });
});

test("PUT rejects malformed JSON, non-object bodies and invalid fields with 400", async () => {
  await resetSettings();

  for (const body of ["{not json", "", "null"]) {
    const response = await PUT(putRequest(body));
    assert.equal(response.status, 400, `body ${JSON.stringify(body)}`);
    const payload = await response.json();
    assert.equal(payload.error, "Invalid JSON body");
  }

  for (const body of ["[]", "\"text\"", "42"]) {
    const response = await PUT(putRequest(body));
    assert.equal(response.status, 400, `body ${body}`);
    assert.match((await response.json()).error, /must be a JSON object/);
  }

  const refuses = async (body, pattern) => {
    const response = await PUT(putRequest(body));
    assert.equal(response.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.match((await response.json()).error, pattern);
  };
  await refuses({}, /No desktop control settings provided/);
  await refuses({ enabled: "yes" }, /enabled must be a boolean/);
  await refuses({ enabled: 1 }, /enabled must be a boolean/);
  await refuses({ approvalMode: "everything" }, /approvalMode must be one of/);
  await refuses({ approvalMode: 1 }, /approvalMode must be one of/);
  await refuses({ approvalMode: null }, /approvalMode must be one of/);
  await refuses({ enabled: true, unknown: 1 }, /may only contain enabled and approvalMode/);

  assert.deepEqual(await (await GET(request({ method: "GET", contentType: null }))).json(), { enabled: false, approvalMode: "sensitive" });
});

test("PUT refuses an oversized body with 413", async () => {
  await resetSettings();
  const response = await PUT(putRequest(JSON.stringify({ enabled: true, pad: "x".repeat(5000) })));
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "Request body too large" });
});

test("a corrupt settings file reads as the defaults and a PUT answers JSON 500, not a crash", async () => {
  await resetSettings("{not json");

  let response = await GET(request({ method: "GET", contentType: null }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { enabled: false, approvalMode: "sensitive" });

  response = await PUT(putRequest({ enabled: true }));
  assert.equal(response.status, 500);
  const payload = await response.json();
  assert.equal(typeof payload.error, "string");
  assert.ok(payload.error.length > 0);

  // The server still answers after the failed write.
  assert.equal((await GET(request({ method: "GET", contentType: null }))).status, 200);
  await resetSettings();
});
