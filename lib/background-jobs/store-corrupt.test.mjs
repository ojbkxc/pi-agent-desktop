import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

// readJob 的损坏记录分支（数据/测试审计 A-5）：坏 JSON 应返回 null（→ 路由 404），
// 而不是把 V8 的 "Unexpected token ..." 原文以 500 抛给客户端。
const agentDir = mkdtempSync(join(tmpdir(), "pi-bgjobs-store-agent-"));
const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const store = await jiti.import("./store.ts");

after(() => {
  try { rmSync(agentDir, { recursive: true, force: true }); } catch { /* 临时目录 */ }
});

// isJobId 只接受 UUID 形状（id 直接拼进路径，须先校验防目录穿越）。
const JOB_ID = "abc123de-f456-7890-abcd-ef1234567890";

test("a truncated job record reads as null instead of throwing", () => {
  mkdirSync(store.jobsDir(agentDir), { recursive: true });
  writeFileSync(store.jobRecordPath(JOB_ID, agentDir), "{\"id\":\"abc123de-f456-7890-abcd-ef12", "utf8");
  assert.equal(store.readJob(JOB_ID, agentDir), null);
});

test("a well-formed record still reads back", () => {
  const job = {
    version: 1,
    id: JOB_ID,
    sessionId: "session-1",
    toolCallId: "tool-1",
    command: "echo hi",
    cwd: agentDir,
    label: "test",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    exitCode: 0,
    outputPath: store.jobOutputPath(JOB_ID, agentDir),
    outputTruncated: false,
    timeoutSec: 30,
  };
  store.writeJob(job, agentDir);
  const read = store.readJob(JOB_ID, agentDir);
  assert.equal(read?.id, JOB_ID);
  assert.equal(read?.status, "completed");
});

test("a missing record reads as null", () => {
  assert.equal(store.readJob("11111111-2222-3333-4444-555555555555", agentDir), null);
});

test("retention reports actual metadata removal, preserves its log on refusal, and does not touch running or unconfirmed records", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-bgjobs-retention-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ids = Array.from({ length: 5 }, (_, i) => `55555555-5555-5555-5555-${i.toString(16).padStart(12, "0")}`);
  const base = {
    version: 1, sessionId: "fixture", toolCallId: "fixture", command: "synthetic not executed",
    cwd: dir, label: "fixture", status: "completed", startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-02T00:00:00Z", exitCode: 0, outputTruncated: false, timeoutSec: 30,
  };
  const [old, newer, running, uncertain, malformedTime] = ids;
  for (const id of ids) {
    const terminal = id !== running && id !== uncertain;
    const job = { ...base, id, outputPath: store.jobOutputPath(id, dir) };
    if (!terminal) {
      job.status = "running";
      delete job.finishedAt;
      delete job.exitCode;
    }
    if (id === uncertain) job.launchUnconfirmed = true;
    if (id === newer) job.finishedAt = "2026-01-03T00:00:00Z";
    if (id === malformedTime) job.finishedAt = "x".repeat(2000);
    store.writeJob(job, dir);
    store.createOutputFile(id, dir);
    store.appendOutput(id, "synthetic evidence", dir);
  }
  // POSIX unwritable directory is an actual unlink refusal, not an injected
  // exception. Windows and root can bypass these permission bits.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(store.jobsDir(dir), 0o500);
    try {
      assert.deepEqual(store.pruneJobs(dir, 1), []);
      assert.equal(readFileSync(store.jobOutputPath(old, dir), "utf8"), "synthetic evidence");
      assert.equal(existsSync(store.jobRecordPath(old, dir)), true);
    } finally { chmodSync(store.jobsDir(dir), 0o700); }
  }
  assert.deepEqual(store.pruneJobs(dir, 1), [old]);
  assert.equal(existsSync(store.jobRecordPath(old, dir)), false);
  assert.equal(existsSync(store.jobOutputPath(old, dir)), false);
  for (const id of [newer, running, uncertain, malformedTime]) {
    assert.equal(existsSync(store.jobRecordPath(id, dir)), true);
    assert.equal(readFileSync(store.jobOutputPath(id, dir), "utf8"), "synthetic evidence");
  }
  assert.deepEqual(store.pruneJobs(dir, 1), []);
});

test("initOrphanedBackgroundJobs creates jobs dir and settles only confirmed orphan running records", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-bgjobs-init-orphans-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(existsSync(store.jobsDir(dir)), false);
  assert.deepEqual(store.initOrphanedBackgroundJobs(dir), []);
  assert.equal(existsSync(store.jobsDir(dir)), true);

  const legacyId = "66666666-6666-6666-6666-000000000001";
  const liveId = "66666666-6666-6666-6666-000000000002";
  const unconfirmedId = "66666666-6666-6666-6666-000000000003";
  const activeInProcessId = "66666666-6666-6666-6666-000000000004";
  const base = {
    version: 1,
    sessionId: "fixture",
    toolCallId: "fixture",
    command: "synthetic not executed",
    cwd: dir,
    label: "fixture",
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    outputTruncated: false,
    timeoutSec: 30,
  };
  store.writeJob({ ...base, id: legacyId, outputPath: store.jobOutputPath(legacyId, dir) }, dir);
  store.writeJob({ ...base, id: liveId, pid: process.pid, outputPath: store.jobOutputPath(liveId, dir) }, dir);
  store.writeJob({ ...base, id: unconfirmedId, launchUnconfirmed: true, outputPath: store.jobOutputPath(unconfirmedId, dir) }, dir);
  store.writeJob({ ...base, id: activeInProcessId, outputPath: store.jobOutputPath(activeInProcessId, dir) }, dir);

  const previous = globalThis.__piBackgroundJobs;
  t.after(() => {
    if (previous === undefined) delete globalThis.__piBackgroundJobs;
    else globalThis.__piBackgroundJobs = previous;
  });
  globalThis.__piBackgroundJobs = new Map([[activeInProcessId, { agentDir: dir }]]);

  const settled = store.initOrphanedBackgroundJobs(dir);
  assert.deepEqual(settled.map((job) => job.id), [legacyId]);
  assert.equal(store.readJob(legacyId, dir)?.status, "interrupted");
  assert.equal(store.readJob(liveId, dir)?.status, "running");
  assert.equal(store.readJob(unconfirmedId, dir)?.status, "running");
  assert.equal(store.readJob(activeInProcessId, dir)?.status, "running");
});

