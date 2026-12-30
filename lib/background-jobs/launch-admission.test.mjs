import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const runtime = await jiti.import("./runtime.ts");
const store = await jiti.import("./store.ts");
const types = await jiti.import("./types.ts");
const { GET, POST } = await jiti.import("../../app/api/background-jobs/route.ts");

const ID = "11111111-1111-1111-1111-111111111111";
const PID = 1234567; // only a number attached to fake child; never passed to the actual OS
const fixtureShell = { shell: "not-a-real-shell", args: ["-c"], degraded: false };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "background-launch-fixture-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousJobs = globalThis.__piBackgroundJobs;
  process.env.PI_CODING_AGENT_DIR = dir;
  globalThis.__piBackgroundJobs = new Map();
  t.after(() => {
    for (const entry of globalThis.__piBackgroundJobs.values()) if (entry.timer) clearTimeout(entry.timer);
    globalThis.__piBackgroundJobs = previousJobs;
    store.forgetOutputBytes(ID);
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(dir, { recursive: true, force: true });
  });
  const request = { sessionId: "synthetic-session", toolCallId: "fixture", command: "synthetic not executed", label: "fixture", cwd: dir };
  let launches = 0;
  const child = Object.assign(new EventEmitter(), { pid: PID, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: null });
  const terminal = [];
  const killRequests = [];
  const port = {
    makeId: () => ID,
    resolveShell: () => fixtureShell,
    spawn: () => {
      launches++;
      const intent = store.readJob(ID, dir);
      assert.equal(intent?.launchUnconfirmed, true, "durable launch intent must precede the child");
      assert.equal(intent?.pid, undefined);
      assert.equal(existsSync(store.jobOutputPath(ID, dir)), true);
      return child;
    },
    killTree: (pid) => killRequests.push(pid),
    notifyTerminal: (job) => terminal.push(job),
  };
  return {
    dir, request, port, child, terminal, killRequests,
    launchCount: () => launches,
    exit: (code = 0) => { child.emit("exit", code, null); child.emit("close", code, null); },
  };
}

test("oversized UTF-8 and escaping-heavy launch candidates never create files or call spawn", (t) => {
  const f = fixture(t);
  for (const label of ["🙂".repeat(300_000), "\u0000".repeat(200_000)]) {
    assert.throws(() => runtime.startBackgroundJob({ ...f.request, label }, f.port), /metadata exceeds its storage limit/);
    assert.equal(f.launchCount(), 0);
    assert.equal(existsSync(store.jobsDir(f.dir)), false);
    assert.equal(runtime.isJobActive(ID), false);
  }
});

test("failure to persist the first exclusive job receipt refuses launch and removes only its own output", (t) => {
  const f = fixture(t);
  mkdirSync(store.jobsDir(f.dir), { recursive: true });
  const oldRecord = store.jobRecordPath(ID, f.dir);
  writeFileSync(oldRecord, "existing synthetic receipt");
  assert.throws(() => runtime.startBackgroundJob(f.request, f.port), /not launched.*initial record/);
  assert.equal(f.launchCount(), 0);
  assert.equal(readFileSync(oldRecord, "utf8"), "existing synthetic receipt");
  assert.equal(existsSync(store.jobOutputPath(ID, f.dir)), false);
  assert.equal(runtime.isJobActive(ID), false);
});

test("a synchronous spawn failure leaves no orphan intent or output", (t) => {
  const f = fixture(t);
  assert.throws(() => runtime.startBackgroundJob(f.request, { ...f.port, spawn: () => {
    assert.equal(store.readJob(ID, f.dir)?.launchUnconfirmed, true);
    throw new Error("synthetic synchronous failure");
  } }), /synthetic synchronous failure/);
  assert.deepEqual(readdirSync(store.jobsDir(f.dir)), []);
  assert.equal(runtime.isJobActive(ID), false);
});

test("a committed PID receipt follows real fake-launch admission, and exit delivers one actual terminal receipt", async (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  assert.equal(f.launchCount(), 1);
  assert.equal(job.pid, PID);
  assert.equal(job.launchUnconfirmed, undefined);
  assert.equal(runtime.isJobActive(ID), true);
  assert.deepEqual(store.readJob(ID, f.dir), job);
  f.child.stdout.emit("data", Buffer.from("synthetic output"));
  f.exit();
  assert.equal(runtime.isJobActive(ID), false);
  assert.equal(store.readJob(ID, f.dir).status, "completed");
  assert.equal(store.readJob(ID, f.dir).tail, "synthetic output");
  assert.equal(f.terminal.length, 1);
  assert.equal(f.terminal[0].sessionId, f.request.sessionId);
});

test("PID persistence failure remains live and non-retryable; restart finds uncertainty and stop waits for actual exit", async (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, { ...f.port, persistPid: () => {
    assert.equal(runtime.isJobActive(ID), true, "handle must be installed before PID persistence");
    throw new Error("synthetic disk failure");
  } });
  assert.equal(f.launchCount(), 1);
  assert.equal(job.status, "running");
  assert.equal(job.pid, undefined);
  assert.equal(job.launchUnconfirmed, true);
  assert.match(job.error, /Child launched.*Do not retry/);
  const persisted = store.readJob(ID, f.dir);
  assert.equal(persisted.launchUnconfirmed, true);
  assert.equal(persisted.pid, undefined);
  assert.deepEqual(store.settleOrphanedJobs(f.dir), [], "restart must not infer a dead or completed process");
  const detail = await (await GET(new Request(`http://localhost/api/background-jobs?id=${ID}`))).json();
  assert.equal(detail.job.launchUnconfirmed, true);
  const stop = await POST(new Request(`http://localhost/api/background-jobs?id=${ID}`, { method: "POST", headers: { Host: "localhost" } }));
  assert.equal(stop.status, 409);
  assert.match((await stop.json()).error, /Stop outcome is unconfirmed/);
  assert.deepEqual(f.killRequests, [PID]);
  // Losing the receipt does not lose the live handle or turn a repeated
  // stop into a false "not running" response, or a second signal request.
  rmSync(store.jobRecordPath(ID, f.dir));
  const repeated = await POST(new Request(`http://localhost/api/background-jobs?id=${ID}`, { method: "POST", headers: { Host: "localhost" } }));
  assert.equal(repeated.status, 409);
  assert.match((await repeated.json()).error, /Stop outcome is unconfirmed/);
  assert.deepEqual(f.killRequests, [PID]);
  store.writeJob(persisted, f.dir);
  assert.equal(runtime.isJobActive(ID), true, "signal request is not exit proof");
  assert.equal(store.readJob(ID, f.dir).status, "running");
  assert.deepEqual(f.terminal, []);
  f.exit(null);
  assert.equal(runtime.isJobActive(ID), false);
  const done = store.readJob(ID, f.dir);
  assert.equal(done.status, "stopped");
  assert.equal(done.launchUnconfirmed, undefined);
  assert.equal(f.terminal.length, 1);
  assert.deepEqual(f.killRequests, [PID]);
});

test("oversized legacy records stay unreadable but untouched; no oversized persisted update can replace a good record", (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  f.exit();
  const path = store.jobRecordPath(ID, f.dir);
  const original = readFileSync(path, "utf8");
  const oversized = { ...job, label: "X".repeat(types.BACKGROUND_JOB_MAX_RECORD_BYTES) };
  assert.throws(() => store.writeJob(oversized, f.dir), /metadata exceeds its storage limit/);
  assert.equal(readFileSync(path, "utf8"), original);
  const bytes = JSON.stringify(oversized);
  writeFileSync(path, bytes);
  assert.equal(store.readJob(ID, f.dir), null);
  assert.equal(readFileSync(path, "utf8"), bytes);
});

test("an already active UUID cannot be reused even if its durable receipt was externally removed", async (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  rmSync(store.jobRecordPath(ID, f.dir));
  assert.throws(() => runtime.startBackgroundJob(f.request, f.port), /ID is already active/);
  assert.equal(f.launchCount(), 1);
  assert.equal(runtime.isJobActive(ID), true);
  // Restore the synthetic receipt before the simulated real exit.
  store.writeJob(job, f.dir);
  f.exit();
});

test("an asynchronous launch error without a PID resolves the intent only on actual child error", async (t) => {
  const f = fixture(t);
  f.child.pid = undefined;
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  assert.equal(job.launchUnconfirmed, true);
  assert.equal(job.pid, undefined);
  assert.equal(runtime.isJobActive(ID), true);
  assert.deepEqual(store.settleOrphanedJobs(f.dir), []);
  f.child.emit("error", new Error("synthetic no-process launch failure"));
  const done = store.readJob(ID, f.dir);
  assert.equal(done.status, "failed");
  assert.equal(done.launchUnconfirmed, undefined);
  assert.equal(runtime.isJobActive(ID), false);
  assert.equal(f.terminal.length, 1);
});

test("terminal capacity failure of an old near-limit record does not abort other recovery", (t) => {
  const f = fixture(t);
  const B = "22222222-2222-2222-2222-222222222222";
  const base = {
    version: 1, id: ID, sessionId: "fixture", toolCallId: "fixture", command: "",
    cwd: f.dir, label: "fixture", status: "running", startedAt: "2026-01-01T00:00:00Z",
    outputPath: store.jobOutputPath(ID, f.dir), timeoutSec: 30, outputTruncated: false,
  };
  const near = { ...base, command: "x".repeat(types.BACKGROUND_JOB_MAX_RECORD_BYTES - Buffer.byteLength(JSON.stringify(base, null, 2)) - 8) };
  store.writeJob(near, f.dir);
  store.writeJob({ ...base, id: B, command: "synthetic", outputPath: store.jobOutputPath(B, f.dir) }, f.dir);
  const before = readFileSync(store.jobRecordPath(ID, f.dir), "utf8");
  assert.deepEqual(store.settleOrphanedJobs(f.dir).map((item) => item.id), [B]);
  assert.equal(readFileSync(store.jobRecordPath(ID, f.dir), "utf8"), before);
  assert.equal(store.readJob(B, f.dir).status, "interrupted");
});

test("preflight reserve covers a large admitted record and worst-case escaped terminal text", (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob({ ...f.request, label: "\u0000".repeat(160_000) }, f.port);
  assert.equal(f.launchCount(), 1);
  assert.equal(job.launchUnconfirmed, undefined);
  f.child.stdout.emit("data", Buffer.from("\u0000".repeat(5000)));
  f.child.emit("error", new Error("\u0000".repeat(10000)));
  assert.equal(runtime.isJobActive(ID), false);
  const terminal = store.readJob(ID, f.dir);
  assert.equal(terminal.status, "failed");
  assert.equal(terminal.error.length, types.BACKGROUND_JOB_MAX_ERROR_CHARS);
  assert.equal(f.terminal.length, 1);
  assert.ok(readFileSync(store.jobRecordPath(ID, f.dir)).length <= types.BACKGROUND_JOB_MAX_RECORD_BYTES);
});

test("a failed terminal write after observed exit preserves the unresolved intent and does not publish a durable conclusion", (t) => {
  const f = fixture(t);
  runtime.startBackgroundJob(f.request, { ...f.port, persistPid: () => { throw new Error("synthetic failure"); } });
  const persisted = store.readJob(ID, f.dir);
  const saturated = { ...persisted, label: "" };
  saturated.label = "x".repeat(types.BACKGROUND_JOB_MAX_RECORD_BYTES - Buffer.byteLength(JSON.stringify(saturated, null, 2)) - 8);
  // Synthetic external growth, bypassing launch reserve, creates a valid
  // legacy record at the read limit. Terminal persistence must not claim it.
  store.writeJob(saturated, f.dir);
  const original = readFileSync(store.jobRecordPath(ID, f.dir), "utf8");
  f.child.stdout.emit("data", Buffer.from("x".repeat(4000)));
  f.exit();
  assert.equal(runtime.isJobActive(ID), false, "actual exit was observed");
  assert.equal(store.readJob(ID, f.dir).launchUnconfirmed, true);
  assert.equal(readFileSync(store.jobRecordPath(ID, f.dir), "utf8"), original);
  assert.deepEqual(f.terminal, []);
});

test("active missing/damaged job is still visible in actual detail, list and tool get/stop; profile scope is preserved", async (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  const { createBackgroundJobsExtension } = await jiti.import("./extension.ts");
  const tools = new Map();
  createBackgroundJobsExtension().factory({ registerTool: (tool) => tools.set(tool.name, tool) });
  const path = store.jobRecordPath(ID, f.dir);
  rmSync(path);
  const detailUrl = `http://localhost/api/background-jobs?id=${ID}`;
  const observe = async () => {
    const res = await GET(new Request(detailUrl));
    assert.equal(res.status, 200);
    const detail = await res.json();
    assert.equal(detail.job.launchUnconfirmed, true);
    assert.equal(detail.job.status, "running");
    assert.equal(detail.job.pid, undefined);
    assert.match(detail.job.error, /receipt is missing, damaged or mismatched.*Do not restart/);
    const list = await (await GET(new Request("http://localhost/api/background-jobs"))).json();
    assert.deepEqual(list.jobs, [detail.job]);
    const got = await tools.get("get_background_job").execute("inspect", { job_id: ID });
    assert.notEqual(got.isError, true);
    assert.match(got.content[0].text, /Do not start a duplicate/);
  };
  await observe();
  assert.equal(existsSync(path), false, "readback must not recreate a durable receipt");
  writeFileSync(path, "{truncated");
  await observe();
  assert.equal(readFileSync(path, "utf8"), "{truncated");
  f.child.emit("error", new Error("synthetic error with retained PID"));
  assert.equal(runtime.isJobActive(ID), true, "an error is not observed exit when the receipt is missing");
  assert.deepEqual(f.terminal, []);
  const other = mkdtempSync(join(tmpdir(), "background-other-profile-"));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  process.env.PI_CODING_AGENT_DIR = other;
  try {
    assert.equal((await GET(new Request(detailUrl))).status, 404);
    assert.deepEqual((await (await GET(new Request("http://localhost/api/background-jobs"))).json()).jobs, []);
    const stop = await tools.get("stop_background_job").execute("stop", { job_id: ID });
    assert.equal(stop.isError, true);
    assert.deepEqual(f.killRequests, []);
  } finally { process.env.PI_CODING_AGENT_DIR = f.dir; }
  const stop = await tools.get("stop_background_job").execute("stop", { job_id: ID });
  assert.notEqual(stop.isError, true);
  assert.match(stop.content[0].text, /Stop outcome is unconfirmed.*Do not restart/);
  assert.deepEqual(f.killRequests, [PID]);
  store.writeJob(job, f.dir);
  const waiting = await (await GET(new Request(detailUrl))).json();
  assert.equal(waiting.job.launchUnconfirmed, true);
  assert.match(waiting.job.error, /Stop requested; exit has not been confirmed/);
  f.exit(null);
  assert.equal(store.readJob(ID, f.dir).status, "stopped");
  assert.equal(f.terminal.length, 1);
});

test("a same-ID substituted receipt cannot be presented as our terminal, stopped or overwritten by actual exit", async (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  const foreign = { ...job, sessionId: "foreign-session", command: "foreign-command", status: "completed", finishedAt: "2026-01-02T00:00:00Z", exitCode: 0 };
  store.writeJob(foreign, f.dir);
  const path = store.jobRecordPath(ID, f.dir);
  const before = readFileSync(path, "utf8");
  const detail = await (await GET(new Request(`http://localhost/api/background-jobs?id=${ID}`))).json();
  assert.equal(detail.job.status, "running");
  assert.equal(detail.job.launchUnconfirmed, true);
  assert.equal(detail.job.sessionId, f.request.sessionId);
  assert.equal(detail.job.command, f.request.command);
  assert.equal(detail.job.exitCode, undefined);
  const response = await POST(new Request(`http://localhost/api/background-jobs?id=${ID}`, { method: "POST", headers: { Host: "localhost" } }));
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Stop outcome is unconfirmed/);
  f.exit(null);
  assert.equal(runtime.isJobActive(ID), false);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(f.terminal, []);
  assert.deepEqual(f.killRequests, [PID]);
});

test("another actual fake-job completion cannot prune a live job whose receipt was replaced with old terminal history", async (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  const foreign = { ...job, sessionId: "foreign-session", status: "completed", finishedAt: "2020-01-01T00:00:00Z", exitCode: 0 };
  store.writeJob(foreign, f.dir);
  f.child.stdout.emit("data", Buffer.from("active evidence"));
  const before = readFileSync(store.jobRecordPath(ID, f.dir), "utf8");
  for (let i = 0; i < types.BACKGROUND_JOB_MAX_KEPT; i++) {
    const id = `22222222-2222-2222-2222-${i.toString(16).padStart(12, "0")}`;
    store.writeJob({ ...foreign, id, outputPath: store.jobOutputPath(id, f.dir), finishedAt: "2021-01-01T00:00:00Z" }, f.dir);
  }
  const B = "33333333-3333-3333-3333-333333333333";
  const otherChild = Object.assign(new EventEmitter(), { pid: PID + 1, stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: null });
  runtime.startBackgroundJob({ ...f.request, toolCallId: "another" }, {
    ...f.port, makeId: () => B, spawn: () => otherChild,
  });
  otherChild.emit("exit", 0, null);
  otherChild.emit("close", 0, null);
  assert.equal(runtime.isJobActive(ID), true);
  assert.equal(readFileSync(store.jobRecordPath(ID, f.dir), "utf8"), before);
  assert.equal(readFileSync(store.jobOutputPath(ID, f.dir), "utf8"), "active evidence");
  assert.equal(store.listJobs(f.dir).length, types.BACKGROUND_JOB_MAX_KEPT + 1, "terminal retention excludes the live UUID");
  f.exit();
});

test("real startup cleanup never settles a same-process job even when its on-disk PID acknowledgment is missing", async (t) => {
  const f = fixture(t);
  const { job } = runtime.startBackgroundJob(f.request, f.port);
  const lost = { ...job };
  delete lost.pid;
  store.writeJob(lost, f.dir);
  const before = readFileSync(store.jobRecordPath(ID, f.dir), "utf8");
  const service = await jiti.import("./service.ts");
  assert.deepEqual(service.initBackgroundJobs(), []);
  assert.equal(readFileSync(store.jobRecordPath(ID, f.dir), "utf8"), before);
  assert.equal(runtime.isJobActive(ID), true);
  const observed = service.getBackgroundJob(ID);
  assert.equal(observed.launchUnconfirmed, true);
  assert.equal(observed.status, "running");
  store.writeJob(job, f.dir);
  f.exit();
});

test("real API/tool recovery without a local handle must not report confirmed running or generic stop failure", async (t) => {
  const f = fixture(t);
  const record = {
    version: 1, id: ID, sessionId: f.request.sessionId, toolCallId: f.request.toolCallId,
    command: f.request.command, cwd: f.dir, label: "fixture", status: "running",
    startedAt: "2026-01-01T00:00:00Z", outputPath: store.jobOutputPath(ID, f.dir),
    outputTruncated: false, timeoutSec: 30, pid: process.pid,
  };
  store.writeJob(record, f.dir);
  const path = store.jobRecordPath(ID, f.dir);
  const before = readFileSync(path, "utf8");
  const service = await jiti.import("./service.ts");
  assert.deepEqual(service.initBackgroundJobs(), [], "signal-zero existence probe cannot prove ownership");
  const detailUrl = `http://localhost/api/background-jobs?id=${ID}`;
  const detail = await (await GET(new Request(detailUrl))).json();
  assert.equal(detail.job.status, "running");
  assert.equal(detail.job.launchUnconfirmed, true);
  assert.equal(detail.job.pid, undefined);
  assert.match(detail.job.error, /no local process handle.*Do not restart/i);
  const list = await (await GET(new Request("http://localhost/api/background-jobs"))).json();
  assert.deepEqual(list.jobs, [detail.job]);
  const stopped = await POST(new Request(detailUrl, { method: "POST", headers: { Host: "localhost" } }));
  assert.equal(stopped.status, 409);
  assert.match((await stopped.json()).error, /Stop outcome is unconfirmed/);
  const { createBackgroundJobsExtension } = await jiti.import("./extension.ts");
  const tools = new Map();
  createBackgroundJobsExtension().factory({ registerTool: (tool) => tools.set(tool.name, tool) });
  const got = await tools.get("get_background_job").execute("inspect", { job_id: ID });
  assert.match(got.content[0].text, /Do not start a duplicate/);
  const stop = await tools.get("stop_background_job").execute("stop", { job_id: ID });
  assert.match(stop.content[0].text, /Stop outcome is unconfirmed.*Do not restart/);
  assert.equal(readFileSync(path, "utf8"), before, "read-only projection must preserve the original PID receipt");
  assert.equal(f.launchCount(), 0);
  assert.deepEqual(f.killRequests, []);
});

test("startup cannot treat an invalid PID or a non-ESRCH probe failure as proven process exit", async (t) => {
  const f = fixture(t);
  const job = {
    version: 1, id: ID, sessionId: f.request.sessionId, toolCallId: f.request.toolCallId,
    command: f.request.command, cwd: f.dir, label: "fixture", status: "running",
    startedAt: "2026-01-01T00:00:00Z", outputPath: store.jobOutputPath(ID, f.dir),
    outputTruncated: false, timeoutSec: 30, pid: Number.MAX_SAFE_INTEGER,
  };
  store.writeJob(job, f.dir);
  const path = store.jobRecordPath(ID, f.dir);
  const before = readFileSync(path, "utf8");
  const service = await jiti.import("./service.ts");
  assert.deepEqual(service.initBackgroundJobs(), []);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(service.getBackgroundJob(ID).launchUnconfirmed, true);
});

test("only missing PID evidence admits legacy interruption and a changed record after probe is never overwritten", (t) => {
  const f = fixture(t);
  const job = {
    version: 1, id: ID, sessionId: f.request.sessionId, toolCallId: f.request.toolCallId,
    command: f.request.command, cwd: f.dir, label: "fixture", status: "running",
    startedAt: "2026-01-01T00:00:00Z", outputPath: store.jobOutputPath(ID, f.dir),
    outputTruncated: false, timeoutSec: 30, pid: PID,
  };
  store.writeJob(job, f.dir);
  const path = store.jobRecordPath(ID, f.dir);
  const before = readFileSync(path, "utf8");
  const fail = (code) => Object.assign(new Error("synthetic existence response"), { code });
  for (const code of ["EPERM", "EIO", "EINVAL", undefined]) {
    assert.deepEqual(store.settleOrphanedJobs(f.dir, new Set(), (pid) => {
      assert.equal(pid, PID);
      throw fail(code);
    }), []);
    assert.equal(readFileSync(path, "utf8"), before);
  }
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, Infinity]) {
    assert.equal(store.probeBackgroundJobPid(invalid, () => assert.fail("invalid PIDs must never reach a probe")), "unknown");
  }
  const foreign = { ...job, sessionId: "other", toolCallId: "foreign" };
  assert.deepEqual(store.settleOrphanedJobs(f.dir, new Set(), () => {
    store.writeJob(foreign, f.dir);
    throw fail("ESRCH");
  }), [], "ESRCH for the previous receipt cannot settle the changed record");
  assert.deepEqual(store.readJob(ID, f.dir), foreign);
  store.writeJob(job, f.dir);
  const settled = store.settleOrphanedJobs(f.dir, new Set(), () => { throw fail("ESRCH"); });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].status, "interrupted");
  assert.equal(settled[0].exitCode, null);
  assert.match(settled[0].error, /未确认命令结果/);
  assert.deepEqual(store.readJob(ID, f.dir), settled[0]);
});
