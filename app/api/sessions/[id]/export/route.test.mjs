import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { after } from "node:test";
import { createJiti } from "jiti";

const root = await mkdtemp(join(tmpdir(), "pi-export-route-"));
const agentDir = join(root, "agent");
const tempRoot = join(root, "tmp");
const fixtureDir = join(agentDir, "sessions", "--fixture--");
await mkdir(fixtureDir, { recursive: true });
await mkdir(tempRoot);
const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, PI_AGENT_HOME: process.env.PI_AGENT_HOME, PI_OFFLINE: process.env.PI_OFFLINE, TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
Object.assign(process.env, { PI_CODING_AGENT_DIR: agentDir, PI_AGENT_HOME: root, PI_OFFLINE: "1", TMPDIR: tempRoot, TEMP: tempRoot, TMP: tempRoot });
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { GET } = await jiti.import("./route.ts");
const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("../../../../../lib/session-reader.ts");
const { childProcessEnvironment } = await jiti.import("../../../../../lib/project-command-env.ts");
const { sessionExportPort } = await jiti.import("../../../../../lib/session-export-runtime.ts");

const known = new Set();
after(async () => {
  for (const id of known) invalidateSessionPathCache(id);
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
});
const timestamp = "2026-01-01T00:00:00.000Z";
const fixtureMessage = { type: "message", id: "fixture-message", parentId: null, timestamp, message: { role: "user", content: "**exact markdown** 中文 <script>fixture</script>", timestamp: 1 } };
async function fixture(id, { version = 3, fileName = `fixture_${id}.jsonl`, entries = [fixtureMessage], newline = false } = {}) {
  const path = join(fixtureDir, fileName);
  const bytes = Buffer.from([
    JSON.stringify({ type: "session", version, id, cwd: root, timestamp }),
    ...entries.map((entry) => JSON.stringify(entry)),
  ].join("\n") + (newline ? "\n" : ""));
  await writeFile(path, bytes);
  cacheSessionPath(id, path);
  known.add(id);
  return { path, id, bytes, fileName };
}
function get(id, inline = false) {
  return GET(new Request(`http://localhost/api/sessions/${encodeURIComponent(id)}/export${inline ? "?inline=1" : ""}`), { params: Promise.resolve({ id }) });
}
function embedded(html) {
  const matched = html.match(/<script id="session-data" type="application\/json">([^<]+)<\/script>/);
  assert.ok(matched, "unmodified SDK template embeds original data");
  return JSON.parse(Buffer.from(matched[1], "base64").toString("utf8"));
}
const cleanTemp = async () => assert.deepEqual((await readdir(tempRoot)).filter((name) => name.startsWith("pi-web-export-")), [], "private staging is removed after export");

test("real route matches SDK's existing export bytes; preserves attachment and inline headers, transcript and markdown", async () => {
  const f = await fixture("current", { fileName: "fixture-中文;_current.jsonl" });
  // Compare directly with the previous public rendering path on an isolated
  // copy; the original route formerly handed the actual user's file to it.
  const baseline = join(root, "baseline.jsonl");
  const baselineHtml = join(root, "baseline.html");
  await writeFile(baseline, f.bytes);
  await promisify(execFile)(process.execPath, [
    join(process.cwd(), "node_modules/@earendil-works/pi-coding-agent/dist/cli.js"), "--export", baseline, baselineHtml
  ], { env: childProcessEnvironment({ PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" }), timeout: 30_000 });
  assert.notDeepEqual(await readFile(baseline), f.bytes, "old export actually repaired its input's final newline");

  const response = await get(f.id);
  assert.equal(response.status, 200, await response.clone().text());
  const html = await response.text();
  assert.equal(html, await readFile(baselineHtml, "utf8"), "the upstream template and data are byte-identical");
  assert.equal(embedded(html).entries[0].message.content, fixtureMessage.message.content);
  assert.equal(response.headers.get("Content-Type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("Content-Disposition"), "attachment; filename=\"pi-session-fixture-____current.html\"; filename*=UTF-8''pi-session-fixture-%E4%B8%AD%E6%96%87%3B_current.html");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Content-Security-Policy"), "frame-ancestors 'none'");
  assert.equal(response.headers.get("X-Frame-Options"), "DENY");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  const inline = await get(f.id, true);
  assert.equal(inline.status, 200);
  assert.match(inline.headers.get("Content-Disposition"), /^inline;/);
  assert.equal(await inline.text(), html);
  assert.deepEqual(await readFile(f.path), f.bytes);
  await cleanTemp();
});

test("legacy export migrates only the private copy and keeps opaque provider signatures", async () => {
  const legacy = await fixture("legacy", { version: 2, entries: [
    { ...fixtureMessage, message: { role: "assistant", content: [{ type: "text", text: "legacy fixture", textSignature: "synthetic-signature" }], timestamp: 1 } },
  ] });
  const response = await get(legacy.id);
  assert.equal(response.status, 200, await response.clone().text());
  const data = embedded(await response.text());
  assert.equal(data.header.version, 3);
  assert.equal(data.header.id, legacy.id);
  assert.equal(data.entries[0].message.content[0].textSignature, "synthetic-signature");
  assert.deepEqual(await readFile(legacy.path), legacy.bytes);
  await cleanTemp();
});

test("stale, foreign, missing, non-session and path-shaped identities cannot export another file", async () => {
  const f = await fixture("owner");
  const wrong = join(fixtureDir, "wrong.jsonl");
  await writeFile(wrong, "local diagnostic fixture only");
  for (const [id, path] of [["stale-cache", f.path], ["unsaved", join(fixtureDir, "missing.jsonl")], ["malformed", wrong], ["directory", fixtureDir]]) {
    cacheSessionPath(id, path);
    known.add(id);
    const response = await get(id);
    assert.equal(response.status, 404, await response.clone().text());
    assert.deepEqual(await response.json(), { error: "Session not found" });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
  assert.equal((await get("../owner")).status, 404);
  assert.deepEqual(await readFile(f.path), f.bytes);
  await cleanTemp();
});

test("adapter failures cannot disclose raw paths or stderr", async () => {
  const original = sessionExportPort.renderSavedSession;
  try {
    sessionExportPort.renderSavedSession = async () => { throw new Error("fixture-secret/path"); };
    const response = await get("failure");
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Failed to export session" });
    sessionExportPort.renderSavedSession = async () => ({ status: "source_changed" });
    const conflict = await get("failure");
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), { error: "Session changed during export" });
  } finally {
    sessionExportPort.renderSavedSession = original;
  }
});

// The route used to rewrite these three helpers to survive deep linear sessions.
// Serving the template as is stays safe only while the SDK keeps them iterative.
test("the SDK export template has no recursive tree helpers", async () => {
  const templateSource = await readFile(new URL(
    "../../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/template.js",
    import.meta.url,
  ), "utf8");
  for (const helper of ["sortChildren", "mapNodes", "markActive"]) {
    assert.doesNotMatch(templateSource, new RegExp(`function ${helper}\\(`), `${helper} is back in template.js`);
  }
});
