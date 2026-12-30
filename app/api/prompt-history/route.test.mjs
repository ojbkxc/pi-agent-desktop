import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createJiti } from "jiti";

// getAgentDir() reads PI_CODING_AGENT_DIR; point it at a temp dir so the
// prompt-history.jsonl never touches the real ~/.pi/agent.
const original = process.env.PI_CODING_AGENT_DIR;
const agent = await mkdtemp(join(tmpdir(), "pi-prompt-history-"));
process.env.PI_CODING_AGENT_DIR = agent;
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST } = await jiti.import("./route.ts");
const { appendPromptHistory, listPromptHistory } = await jiti.import("../../../../lib/prompt-history.ts");
after(async () => {
  if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = original;
  await rm(agent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const request = (url, method, body, headers = {}) => new Request(url, {
  method,
  headers: { Host: "localhost", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...headers },
  ...(body !== undefined ? { body } : {}),
});

test("POST appends and GET lists entries, newest-first", async () => {
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "first", project: agent })))).status, 200);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "second", project: agent })))).status, 200);
  const { entries } = await (await GET(request(`http://localhost/api/prompt-history?project=${encodeURIComponent(agent)}`, "GET"))).json();
  assert.deepEqual(entries.map((e) => e.display), ["second", "first"]);
  assert.ok(typeof entries[0].timestamp === "number");
});

test("GET scopes by project: only matching-project entries return", async () => {
  const otherProject = join(agent, "other-project");
  appendPromptHistory({ display: "other-project prompt", project: otherProject });
  const { entries } = await (await GET(request(`http://localhost/api/prompt-history?project=${encodeURIComponent(agent)}`, "GET"))).json();
  assert.ok(entries.every((e) => e.display !== "other-project prompt"), "other project excluded");
  assert.ok(entries.some((e) => e.display === "first"), "current project kept");
});

test("GET orders current session first, then same-project other sessions", async () => {
  // Two sessions in the same project.
  appendPromptHistory({ display: "session-A older", project: agent, sessionId: "A" });
  appendPromptHistory({ display: "session-B prompt", project: agent, sessionId: "B" });
  appendPromptHistory({ display: "session-A newer", project: agent, sessionId: "A" });
  const { entries } = await (await GET(request(`http://localhost/api/prompt-history?project=${encodeURIComponent(agent)}&sessionId=A&limit=100`, "GET"))).json();
  // Current session (A) entries come first, newest-first; then other sessions.
  const displays = entries.map((e) => e.display);
  const aIdx = displays.indexOf("session-A newer");
  const bIdx = displays.indexOf("session-B prompt");
  assert.ok(aIdx !== -1 && bIdx !== -1);
  assert.ok(aIdx < bIdx, "current session entries precede other-session entries");
  assert.ok(displays.indexOf("session-A older") > aIdx, "current session newest-first");
});

test("GET with sessionOnly returns only the current session", async () => {
  const { entries } = await (await GET(request(`http://localhost/api/prompt-history?project=${encodeURIComponent(agent)}&sessionId=A&sessionOnly=1`, "GET"))).json();
  assert.ok(entries.length > 0);
  assert.ok(entries.every((e) => e.sessionId === "A"), "only session A");
});

test("GET with no project and no session fails closed to an empty list", async () => {
  const { entries } = await (await GET(request("http://localhost/api/prompt-history", "GET"))).json();
  assert.deepEqual(entries, []);
});

test("GET with sessionOnly but no sessionId returns an empty list", async () => {
  const { entries } = await (await GET(request("http://localhost/api/prompt-history?sessionOnly=1", "GET"))).json();
  assert.deepEqual(entries, []);
});

test("GET bounds the result by limit", async () => {
  const { entries } = await (await GET(request(`http://localhost/api/prompt-history?project=${encodeURIComponent(agent)}&limit=2`, "GET"))).json();
  assert.equal(entries.length, 2);
});

test("GET rejects an invalid limit", async () => {
  assert.equal((await GET(request("http://localhost/api/prompt-history?limit=abc", "GET"))).status, 400);
});

test("POST rejects empty display, wrong content-type and untrusted origin", async () => {
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "   " })))).status, 400);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "x" }), { "Content-Type": "text/plain" }))).status, 415);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "x" }), { Origin: "https://untrusted.example" }))).status, 403);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: 42 })))).status, 400);
});

test("GET rejects an untrusted origin", async () => {
  assert.equal((await GET(request("http://localhost/api/prompt-history", "GET", undefined, { Origin: "https://untrusted.example", "sec-fetch-site": "cross-site" }))).status, 403);
});

test("partial last line from a crash mid-append is skipped, not fatal", async () => {
  // Simulate a truncated final line (crash mid-append).
  const { appendFileSync } = await import("node:fs");
  appendFileSync(join(agent, "prompt-history.jsonl"), '{"display":"cut', "utf8");
  const { entries } = await (await GET(request(`http://localhost/api/prompt-history?project=${encodeURIComponent(agent)}&limit=200`, "GET"))).json();
  assert.ok(entries.every((e) => e.display.length > 0), "no empty/partial entries");
  assert.ok(entries.some((e) => e.display === "second"), "prior entries survive");
});

test("listPromptHistory returns [] when the file does not exist", async () => {
  const fresh = await mkdtemp(join(tmpdir(), "pi-prompt-history-empty-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fresh;
  try {
    assert.deepEqual(await listPromptHistory({ project: fresh }), []);
  } finally {
    process.env.PI_CODING_AGENT_DIR = saved;
    await rm(fresh, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

async function freshHistory(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-history-regression-"));
  const prior = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prior;
    await rm(dir, { recursive: true, force: true });
  });
  const historyPath = join(dir, "prompt-history.jsonl");
  const historyUrl = `http://localhost/api/prompt-history?project=${encodeURIComponent(dir)}`;
  return { dir, historyPath, historyUrl };
}

test("a successful submission after a truncated JSONL tail is recalled without rewriting the old bytes", async (t) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const { dir, historyPath, historyUrl } = await freshHistory(t);
  const original = JSON.stringify({ display: "prior synthetic prompt", project: dir, timestamp: 1 }) + '\n{"display":"truncated';
  await writeFile(historyPath, original);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "accepted synthetic prompt", project: dir })))).status, 200);
  const bytes = await readFile(historyPath, "utf8");
  assert.ok(bytes.startsWith(original));
  const { entries } = await (await GET(request(historyUrl, "GET"))).json();
  assert.deepEqual(entries.map((item) => item.display), ["accepted synthetic prompt", "prior synthetic prompt"]);
  assert.equal(await readFile(historyPath, "utf8"), bytes, "GET must not repair/truncate source bytes");
});

test("a complete legacy JSONL record lacking its closing newline is preserved on append", async (t) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const { dir, historyPath, historyUrl } = await freshHistory(t);
  const original = JSON.stringify({ display: "legacy synthetic prompt", project: dir, timestamp: 1 });
  await writeFile(historyPath, original);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "next synthetic prompt", project: dir })))).status, 200);
  const bytes = await readFile(historyPath, "utf8");
  assert.ok(bytes.startsWith(original));
  const { entries } = await (await GET(request(historyUrl, "GET"))).json();
  assert.deepEqual(entries.map((item) => item.display), ["next synthetic prompt", "legacy synthetic prompt"]);
});

test("reverse scan preserves UTF-8 across chunk boundaries, recent-window ordering and project scope", async (t) => {
  const { readFile, writeFile } = await import("node:fs/promises");
  const { dir, historyPath, historyUrl } = await freshHistory(t);
  const long = "图🙂é".repeat(16_000);
  // This valid record spans multiple 64 KiB reads, including split Unicode
  // codepoints. An overlarge record in between must not discard earlier ones.
  const rows = [
    { display: "too old", project: dir, sessionId: "A", timestamp: 1 },
    { display: "older match", project: dir, sessionId: "B", timestamp: 2 },
    { display: "X".repeat(1_048_577), project: dir, sessionId: "A", timestamp: 3 },
    { display: long, project: dir, sessionId: "A", timestamp: 4 },
    { display: "other project secret fixture", project: join(dir, "unrelated"), sessionId: "Z", timestamp: 5 },
    { display: "recent same project", project: dir, sessionId: "B", timestamp: 6 },
  ];
  const original = rows.map((row) => JSON.stringify(row)).join("\r\n");
  await writeFile(historyPath, original);
  const selected = (await (await GET(request(historyUrl + "&sessionId=A&limit=3", "GET"))).json()).entries;
  assert.equal(selected.length, 3);
  assert.equal(selected[0].display, long);
  assert.deepEqual(selected.slice(1).map((entry) => entry.display), ["recent same project", "older match"]);
  const recentOnly = (await (await GET(request(historyUrl + "&sessionId=A&limit=1", "GET"))).json()).entries;
  assert.deepEqual(recentOnly.map((entry) => entry.display), ["recent same project"]);
  const ownOnly = (await (await GET(request(historyUrl + "&sessionId=A&sessionOnly=1", "GET"))).json()).entries;
  assert.equal(ownOnly[0].display, long);
  assert.equal(ownOnly[1].display, "too old");
  assert.equal(await readFile(historyPath, "utf8"), original);
});

test("nonregular history files are refused without read blocking or writes", async (t) => {
  const { mkdir, stat } = await import("node:fs/promises");
  const { dir, historyPath, historyUrl } = await freshHistory(t);
  await mkdir(historyPath);
  assert.equal((await GET(request(historyUrl, "GET"))).status, 500);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "ignored", project: dir })))).status, 500);
  assert.equal((await stat(historyPath)).isDirectory(), true);
});

test("a FIFO prompt log cannot block the reader or append request", { skip: process.platform === "win32" }, async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { lstat } = await import("node:fs/promises");
  const { dir, historyPath, historyUrl } = await freshHistory(t);
  execFileSync("mkfifo", [historyPath]);
  assert.equal((await GET(request(historyUrl, "GET"))).status, 500);
  assert.equal((await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "ignored", project: dir })))).status, 500);
  assert.equal((await lstat(historyPath)).isFIFO(), true);
});

test("the append record bound rejects excessive metadata without creating a file", async (t) => {
  const { existsSync } = await import("node:fs");
  const { dir, historyPath } = await freshHistory(t);
  const response = await POST(request("http://localhost/api/prompt-history", "POST", JSON.stringify({ display: "small", project: dir, sessionId: "X".repeat(1_048_576) })));
  assert.equal(response.status, 400);
  assert.equal(existsSync(historyPath), false);
});

test("the owned history path matches the actual SDK's dynamic agent directory", async (t) => {
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const { pathToFileURL } = await import("node:url");
  const { getPromptHistoryFilePath } = await jiti.import("../../../../lib/prompt-history.ts");
  const { dir } = await freshHistory(t);
  for (const option of [dir, pathToFileURL(join(dir, "nested")).href]) {
    process.env.PI_CODING_AGENT_DIR = option;
    assert.equal(getPromptHistoryFilePath(), join(getAgentDir(), "prompt-history.jsonl"));
    appendPromptHistory({ display: "synthetic", project: dir });
    assert.deepEqual((await listPromptHistory({ project: dir })).map((entry) => entry.display), ["synthetic"]);
  }
});
