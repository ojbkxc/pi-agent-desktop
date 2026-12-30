import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { fileSymlinkSkip, linkDirectory } from "../../../scripts/test-platform.mjs";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const { GET } = await jiti.import("./route.ts");
const store = await jiti.import("../../../lib/background-jobs/store.ts");
const { BACKGROUND_JOB_MAX_OUTPUT_BYTES: cap } = await jiti.import("../../../lib/background-jobs/types.ts");
const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const get = (id) => GET(new Request(`http://localhost/api/background-jobs${id ? `?id=${id}` : ""}`));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "job-storage-fixture-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    store.forgetOutputBytes(A);
    store.forgetOutputBytes(B);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(store.jobsDir(dir), { recursive: true });
  const record = (id) => ({
    version: 1, id, sessionId: "synthetic-session", toolCallId: "fixture",
    command: "synthetic command text (never executed)", cwd: dir, label: "fixture",
    status: "completed", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:01Z",
    exitCode: 0, outputPath: store.jobOutputPath(id, dir), outputTruncated: false, timeoutSec: 30,
  });
  return { dir, record };
}

test("GET refuses a different job's identity stored under a requested filename", async (t) => {
  const f = await fixture(t);
  store.writeJob(f.record(B), f.dir);
  const foreign = JSON.stringify(f.record(B));
  const wrong = store.jobRecordPath(A, f.dir);
  await writeFile(wrong, foreign);
  await writeFile(store.jobOutputPath(A, f.dir), "unrelated synthetic output");
  assert.equal((await get(A)).status, 404);
  const list = await (await get()).json();
  assert.deepEqual(list.jobs.map((job) => job.id), [B]);
  assert.equal(await readFile(wrong, "utf8"), foreign);
});

test("UTF-8 truncation never expands beyond the 8 MiB output bound or reopens the terminal prefix", async (t) => {
  const f = await fixture(t);
  const path = store.createOutputFile(A, f.dir);
  // Two bytes remain; the next scalar needs four. The old decode/encode
  // produces a three-byte replacement and exceeds the cap.
  await writeFile(path, Buffer.alloc(cap - 2, 0x61));
  store.forgetOutputBytes(A);
  assert.equal(store.appendOutput(A, "🙂", f.dir), true);
  assert.equal((await stat(path)).size, cap - 2);
  assert.equal(store.appendOutput(A, "Z", f.dir), true);
  assert.equal((await stat(path)).size, cap - 2);
  store.writeJob(f.record(A), f.dir);
  const response = await get(A);
  assert.equal(response.status, 200);
  assert.ok((await response.json()).tail.endsWith("aaaa"));
});

test("a stale cached append count cannot overwrite the cap or recreate a deleted log", async (t) => {
  const f = await fixture(t);
  const path = store.createOutputFile(A, f.dir);
  assert.equal(store.appendOutput(A, "first", f.dir), false);
  await writeFile(path, Buffer.alloc(cap, 0x61));
  assert.equal(store.appendOutput(A, "external growth", f.dir), true);
  assert.equal((await stat(path)).size, cap);
  const deleted = store.createOutputFile(B, f.dir);
  assert.equal(store.appendOutput(B, "first", f.dir), false);
  await unlink(deleted);
  assert.equal(store.appendOutput(B, "late", f.dir), true);
  assert.equal(existsSync(deleted), false);
});

test("the same log directory through an alias shares the terminal UTF-8 boundary", async (t) => {
  const f = await fixture(t);
  const aliasRoot = await mkdtemp(join(tmpdir(), "job-alias-"));
  t.after(() => rm(aliasRoot, { recursive: true, force: true }));
  const alias = join(aliasRoot, "agent");
  await linkDirectory(f.dir, alias);
  const path = store.createOutputFile(A, f.dir);
  await writeFile(path, Buffer.alloc(cap - 1, 0x61));
  assert.equal(store.appendOutput(A, "é", f.dir), true);
  assert.equal((await stat(path)).size, cap - 1);
  assert.equal(store.appendOutput(A, "Z", alias), true);
  assert.equal((await stat(path)).size, cap - 1);
});

test("actual GET tail and full legacy reads remain bounded without a split UTF-8 leading character", async (t) => {
  const f = await fixture(t);
  const path = store.createOutputFile(A, f.dir);
  await writeFile(path, "🙂TAIL");
  assert.equal(store.readOutput(A, f.dir, 5), "TAIL");
  await writeFile(path, Buffer.concat([Buffer.alloc(cap + 16, 0x61), Buffer.from("🙂TAIL")]));
  store.writeJob(f.record(A), f.dir);
  const result = await (await get(A)).json();
  assert.equal(Buffer.byteLength(result.tail), 64 * 1024);
  assert.ok(result.tail.endsWith("🙂TAIL"));
  const bounded = store.readOutput(A, f.dir);
  assert.equal(Buffer.byteLength(bounded), cap);
  assert.ok(bounded.endsWith("🙂TAIL"));
});

test("nonregular logs and records cannot be read or appended as regular files", async (t) => {
  const f = await fixture(t);
  await mkdir(store.jobRecordPath(A, f.dir));
  assert.equal((await get(A)).status, 404);
  store.writeJob(f.record(B), f.dir);
  await mkdir(store.jobOutputPath(B, f.dir));
  assert.equal(store.appendOutput(B, "ignored", f.dir), true);
  assert.equal((await get(B)).status, 500);
  assert.equal((await stat(store.jobOutputPath(B, f.dir))).isDirectory(), true);
  assert.throws(() => store.jobRecordPath("../escape", f.dir), /Invalid background job ID/);
  assert.throws(() => store.readOutput("../escape", f.dir), /Invalid background job ID/);
});

test("the application-owned job directory resolves exactly like the real SDK", async (t) => {
  const { dir, record } = await fixture(t);
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const { pathToFileURL } = await import("node:url");
  for (const option of [dir, pathToFileURL(join(dir, "nested")).href]) {
    process.env.PI_CODING_AGENT_DIR = option;
    assert.equal(store.jobsDir(), join(getAgentDir(), "pi-web", "jobs"));
    store.writeJob(record(A));
    assert.equal(store.readJob(A)?.id, A);
  }
});

test("truncation stores the maximal complete scalar prefix within its byte budget", async (t) => {
  const f = await fixture(t);
  const path = store.createOutputFile(A, f.dir);
  await writeFile(path, Buffer.alloc(cap - 3, 0x61));
  assert.equal(store.appendOutput(A, "éA🙂", f.dir), true);
  assert.equal((await stat(path)).size, cap);
  assert.equal(store.readOutput(A, f.dir, 3), "éA");
  assert.equal(store.appendOutput(A, "Z", f.dir), true);
});

test("an app-owned log or record cannot be redirected through a final symlink", { skip: fileSymlinkSkip }, async (t) => {
  const f = await fixture(t);
  const targetRecord = join(f.dir, "outside-record.json");
  const targetLog = join(f.dir, "outside-output.txt");
  const original = JSON.stringify(f.record(A));
  await writeFile(targetRecord, original);
  await writeFile(targetLog, "OUTSIDE SYNTHETIC FILE");
  await symlink(targetRecord, store.jobRecordPath(A, f.dir), "file");
  assert.equal((await get(A)).status, 404);
  store.writeJob(f.record(B), f.dir);
  await symlink(targetLog, store.jobOutputPath(B, f.dir), "file");
  assert.equal((await get(B)).status, 500);
  assert.equal(store.appendOutput(B, "late", f.dir), true);
  assert.equal(await readFile(targetLog, "utf8"), "OUTSIDE SYNTHETIC FILE");
  assert.equal(await readFile(targetRecord, "utf8"), original);
});
