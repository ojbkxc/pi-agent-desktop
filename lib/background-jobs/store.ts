/**
 * 后台 job 的**磁盘存储**与输出文件管理。
 *
 * 目录布局（都在 `<agent dir>/pi-web/`）：
 *   jobs/<id>.json   一条 job 记录（原子写，0600）
 *   jobs/<id>.log    stdout+stderr 全量输出
 *
 * 为什么落盘而不是 `globalThis`：`lib/subagent-runtime.ts` 的 `__piSubagentRuns` 只在
 * 进程内存里，重启即丢——那是既有的已知缺陷，这里不重复它。落盘后：
 * - 服务重启，遗留 `running` 能被结算成 `interrupted`（`settleOrphanedJob`）；
 * - 用户在 UI/工具里能查历史 job，而不是重启就查不到。
 *
 * 输出文件用**追加写**而非原子替换：它是长任务的流式日志，可能几十 MB，
 * 原子替换要整份重写。记录文件很小，仍走原子写。
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, opendirSync, readSync, realpathSync, unlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { join, resolve } from "node:path";
import { defaultAgentDir } from "../agent-dir";
import { writePrivateFileAtomicSync } from "../atomic-file";
import {
  BACKGROUND_JOB_MAX_KEPT,
  BACKGROUND_JOB_MAX_OUTPUT_BYTES,
  BACKGROUND_JOB_MAX_RECORD_BYTES,
  BACKGROUND_JOB_TERMINAL_RESERVE_BYTES,
  BACKGROUND_JOB_VERSION,
  settleOrphanedJob,
  isTerminalJobStatus,
  type BackgroundJob,
  type BackgroundJobStatus,
} from "./types";

export function jobsDir(agentDir = defaultAgentDir()): string {
  return join(agentDir, "pi-web", "jobs");
}

export function jobRecordPath(id: string, agentDir = defaultAgentDir()): string {
  if (!isJobId(id)) throw new Error("Invalid background job ID");
  return join(jobsDir(agentDir), `${id}.json`);
}

export function jobOutputPath(id: string, agentDir = defaultAgentDir()): string {
  if (!isJobId(id)) throw new Error("Invalid background job ID");
  return join(jobsDir(agentDir), `${id}.log`);
}

const JOB_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const STATUSES: ReadonlySet<string> = new Set<BackgroundJobStatus>([
  "running", "completed", "failed", "stopped", "timedout", "interrupted",
]);

/** job id 直接来自路径参数，必须校验形状再拼路径——否则 `../` 可穿越目录。 */
export function isJobId(value: unknown): value is string {
  return typeof value === "string" && JOB_ID_PATTERN.test(value);
}

export function newJobId(): string {
  return randomUUID();
}

/** 磁盘 JSON → BackgroundJob 守卫。结构损坏抛错，不静默当作空记录。 */
export function asBackgroundJob(value: unknown, source = "job"): BackgroundJob {
  if (!isRecord(value)) throw new Error(`Invalid background job ${source}: expected an object`);
  if (value.version !== BACKGROUND_JOB_VERSION) {
    throw new Error(`Invalid background job ${source}: unsupported version ${JSON.stringify(value.version)}`);
  }
  const required = ["id", "sessionId", "toolCallId", "command", "cwd", "label", "status", "startedAt", "outputPath"] as const;
  for (const key of required) {
    if (typeof value[key] !== "string") {
      throw new Error(`Invalid background job ${source}: ${key} must be a string`);
    }
  }
  if (!STATUSES.has(value.status as string)) {
    throw new Error(`Invalid background job ${source}: unknown status ${JSON.stringify(value.status)}`);
  }
  if (typeof value.timeoutSec !== "number" || typeof value.outputTruncated !== "boolean") {
    throw new Error(`Invalid background job ${source}: timeoutSec/outputTruncated malformed`);
  }
  const optionalString = (key: string): string | undefined => {
    const raw = value[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string") throw new Error(`Invalid background job ${source}: ${key} must be a string`);
    return raw;
  };
  const exitCode = value.exitCode;
  if (exitCode !== undefined && exitCode !== null && typeof exitCode !== "number") {
    throw new Error(`Invalid background job ${source}: exitCode malformed`);
  }
  const signal = value.signal;
  if (signal !== undefined && signal !== null && typeof signal !== "string") {
    throw new Error(`Invalid background job ${source}: signal malformed`);
  }
  const pid = value.pid;
  if (pid !== undefined && typeof pid !== "number") {
    throw new Error(`Invalid background job ${source}: pid malformed`);
  }
  if (value.launchUnconfirmed !== undefined
      && (value.launchUnconfirmed !== true || value.status !== "running" || pid !== undefined)) {
    throw new Error(`Invalid background job ${source}: launch confirmation malformed`);
  }
  return {
    version: BACKGROUND_JOB_VERSION,
    id: value.id as string,
    sessionId: value.sessionId as string,
    toolCallId: value.toolCallId as string,
    command: value.command as string,
    cwd: value.cwd as string,
    label: value.label as string,
    status: value.status as BackgroundJobStatus,
    startedAt: value.startedAt as string,
    ...(optionalString("finishedAt") === undefined ? {} : { finishedAt: optionalString("finishedAt") }),
    ...(exitCode === undefined ? {} : { exitCode: exitCode as number | null }),
    ...(signal === undefined ? {} : { signal: signal as string | null }),
    outputPath: value.outputPath as string,
    outputTruncated: value.outputTruncated as boolean,
    ...(optionalString("tail") === undefined ? {} : { tail: optionalString("tail") }),
    timeoutSec: value.timeoutSec as number,
    ...(pid === undefined ? {} : { pid: pid as number }),
    ...(value.launchUnconfirmed === true ? { launchUnconfirmed: true as const } : {}),
    ...(optionalString("error") === undefined ? {} : { error: optionalString("error") }),
  };
}

/** Pin file identity and bytes without retaining the full record in a
 * retention plan. Reads are bounded even if the file grows during reading. */
interface JobRecordSnapshot {
  job: BackgroundJob;
  fingerprint?: string;
}
function sameRecordStat(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino
    && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readJobRecord(id: string, agentDir: string, fingerprint = false): JobRecordSnapshot | null {
  if (!isJobId(id)) return null;
  const filePath = jobRecordPath(id, agentDir);
  try {
    // One bounded descriptor; do not follow final links or accept FIFOs.
    const fd = openOutput(filePath, constants.O_RDONLY);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile() || before.size > BigInt(BACKGROUND_JOB_MAX_RECORD_BYTES)) throw new Error("Invalid job record size");
      const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
      let count = 0;
      while (count < buffer.length) {
        const bytes = readSync(fd, buffer, count, buffer.length - count, count);
        if (!bytes) break;
        count += bytes;
      }
      if (count !== Number(before.size)
          || !sameRecordStat(before, fstatSync(fd, { bigint: true }))
          || !sameRecordStat(before, lstatSync(filePath, { bigint: true }))) throw new Error("Job record changed while reading");
      const bytes = buffer.subarray(0, count);
      const job = asBackgroundJob(JSON.parse(bytes.toString("utf8")), filePath);
      if (job.id !== id) throw new Error("Background job record identity mismatch");
      return {
        job,
        // Include inode/metadata as well as exact raw bytes (including unknown
        // fields and whitespace) so a replacement is not the old prune target.
        ...(fingerprint ? { fingerprint: createHash("sha256")
          .update(`${before.dev}:${before.ino}:${before.size}:${before.mtimeNs}:${before.ctimeNs}:`)
          .update(bytes).digest("hex") } : {}),
      };
    } finally { closeSync(fd); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.warn(`[pi-web] 跳过损坏的后台 job 记录 ${id}`);
    return null;
  }
}

export function readJob(id: string, agentDir = defaultAgentDir()): BackgroundJob | null {
  return readJobRecord(id, agentDir)?.job ?? null;
}

export class BackgroundJobRecordTooLargeError extends Error {
  constructor() { super("Background job metadata exceeds its storage limit"); }
}

function serializeJob(job: BackgroundJob, limit = BACKGROUND_JOB_MAX_RECORD_BYTES): string {
  // All persisted bytes must be readable, including JSON escaping.
  asBackgroundJob(job);
  const text = JSON.stringify(job, null, 2);
  if (Buffer.byteLength(text, "utf8") > limit) throw new BackgroundJobRecordTooLargeError();
  return text;
}

/** Validate the exact initial candidate and reserve bounded terminal fields
 * BEFORE creating any files or handing the command to a child process. */
export function validateJobLaunchIntent(job: BackgroundJob): string {
  if (!isJobId(job.id) || job.status !== "running" || job.launchUnconfirmed !== true) {
    throw new Error("Invalid background job launch intent");
  }
  return serializeJob(job, BACKGROUND_JOB_MAX_RECORD_BYTES - BACKGROUND_JOB_TERMINAL_RESERVE_BYTES);
}

/** Exclusive first receipt; no previous UUID may be overwritten. The file
 * is flushed before spawn, so a partial failed write cannot admit a child. */
export function writeInitialJob(job: BackgroundJob, agentDir = defaultAgentDir()): void {
  const text = validateJobLaunchIntent(job);
  const path = jobRecordPath(job.id, agentDir);
  mkdirSync(jobsDir(agentDir), { recursive: true });
  const fd = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, text, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    try { unlinkSync(path); } catch { /* partial reservation, no spawn */ }
    throw error;
  }
}

export function writeJob(job: BackgroundJob, agentDir = defaultAgentDir()): void {
  const path = jobRecordPath(job.id, agentDir);
  const text = serializeJob(job);
  mkdirSync(jobsDir(agentDir), { recursive: true });
  writePrivateFileAtomicSync(path, text);
}

/** Walk names without allocating the entire directory or retaining record
 * payloads for housekeeping. Each record is independently bounded. */
function* jobIds(agentDir: string): Generator<string> {
  const dir = jobsDir(agentDir);
  if (!existsSync(dir)) return;
  const directory = opendirSync(dir);
  try {
    let entry;
    while ((entry = directory.readSync()) !== null) {
      if (!entry.name.endsWith(".json")) continue;
      const id = entry.name.slice(0, -".json".length);
      if (isJobId(id)) yield id;
    }
  } finally { directory.closeSync(); }
}

/** 列出全部 job（按 startedAt 倒序）。坏记录跳过并告警，不阻断列表。 */
export function listJobs(agentDir = defaultAgentDir()): BackgroundJob[] {
  const jobs: BackgroundJob[] = [];
  for (const id of jobIds(agentDir)) {
    const job = readJob(id, agentDir);
    if (job) jobs.push(job);
  }
  return jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * Return only IDs whose metadata was actually removed. A log is eligible for
 * removal only after that exact terminal metadata was removed. Active handles
 * are supplied by the owning runtime and never count toward terminal retention.
 * This is a pre-delete recheck, not a cross-process filesystem CAS.
 */
export function pruneJobs(agentDir = defaultAgentDir(), maxKept = BACKGROUND_JOB_MAX_KEPT, activeIds: ReadonlySet<string> = new Set()): string[] {
  if (!Number.isSafeInteger(maxKept) || maxKept < 0) throw new Error("Invalid background job retention limit");
  // Compact O(number of terminal records) plan, not O(total command/tail bytes).
  const candidates: Array<{ id: string; startedAt: string; finishedAt: string; fingerprint: string }> = [];
  for (const id of jobIds(agentDir)) {
    if (activeIds.has(id)) continue;
    const record = readJobRecord(id, agentDir, true);
    if (record?.fingerprint && isTerminalJobStatus(record.job.status)) {
      const finishedAt = record.job.finishedAt ?? record.job.startedAt;
      const startedAt = record.job.startedAt;
      // Malformed legacy timestamps must not turn the compact inventory into
      // another unbounded payload collection (or be silently truncated).
      if (finishedAt.length > 128 || startedAt.length > 128) continue;
      candidates.push({ id, fingerprint: record.fingerprint, finishedAt, startedAt });
    }
  }
  candidates.sort((a, b) => b.finishedAt.localeCompare(a.finishedAt) || b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id));
  const pruned: string[] = [];
  for (let i = maxKept; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (activeIds.has(candidate.id)) continue;
    const observed = readJobRecord(candidate.id, agentDir, true);
    if (!observed || !isTerminalJobStatus(observed.job.status) || observed.fingerprint !== candidate.fingerprint) continue;
    const recordPath = jobRecordPath(candidate.id, agentDir);
    try { unlinkSync(recordPath); } catch { continue; }
    pruned.push(candidate.id);
    // A new record under the same ID should preserve its log. The owner
    // cannot exclusively create a new log while the old one still exists.
    if (existsSync(recordPath)) continue;
    try { unlinkSync(jobOutputPath(candidate.id, agentDir)); } catch { /* metadata pruned; log may remain */ }
  }
  return pruned;
}

// ───────────────────── 输出文件 ─────────────────────

/** Process-local terminal markers, retained over hot reload. Old map
 * entries below the cap are just hints; the descriptor's actual size, not a
 * cached count, now determines the remaining output budget.
 */
declare global {
  var __piBackgroundJobOutputBytes: Map<string, number> | undefined;
}

function outputBytes(): Map<string, number> {
  return (globalThis.__piBackgroundJobOutputBytes ??= new Map());
}

function outputStorageKey(id: string, agentDir: string): string {
  return `${resolve(agentDir)}\u0000${id}`;
}
function outputIdentityKey(id: string, stat: { dev: bigint; ino: bigint }, agentDir: string): string {
  // On filesystems with an inode, directory aliases share the same terminal
  // marker. Never conflate unrelated profiles on a platform reporting zero.
  return stat.ino !== BigInt(0) ? `inode:${stat.dev}:${stat.ino}\u0000${id}` : outputStorageKey(id, realpathSync(agentDir));
}
function truncated(key: string): boolean {
  return (outputBytes().get(key) ?? 0) >= BACKGROUND_JOB_MAX_OUTPUT_BYTES;
}
function markTruncated(...keys: string[]): true {
  for (const key of keys) outputBytes().set(key, BACKGROUND_JOB_MAX_OUTPUT_BYTES);
  return true;
}

const NONBLOCK = constants.O_NONBLOCK || 0;
const NOFOLLOW = constants.O_NOFOLLOW || 0;

/** A job's own log is a regular file created with O_EXCL, never a final
 * symlink. Profile directory aliases remain usable. The nonblocking open
 * and descriptor check avoid a FIFO/device stall or following a final link.
 */
function openOutput(path: string, flags: number): number {
  if (!lstatSync(path).isFile()) throw new Error("Background job output is not a regular file");
  return openSync(path, flags | NONBLOCK | NOFOLLOW);
}

/** 建一个空输出文件（O_EXCL，0600），返回实际写入的路径。 */
export function createOutputFile(id: string, agentDir = defaultAgentDir()): string {
  const path = jobOutputPath(id, agentDir);
  mkdirSync(jobsDir(agentDir), { recursive: true });
  const fd = openSync(path, "wx", 0o600);
  try {
    const stat = fstatSync(fd, { bigint: true });
    outputBytes().delete(outputStorageKey(id, agentDir));
    outputBytes().delete(outputIdentityKey(id, stat, agentDir));
  } finally {
    closeSync(fd);
  }
  return path;
}

const utf8Encoder = new TextEncoder();

/** Append to the existing descriptor, capped by its actual size. A missing,
 * nonregular or failed log is truncated rather than recreated.
 * The data listener never throws; once truncated, subsequent callbacks stop.
 * This fences one application's sequential writes, not hostile external
 * writers racing an O_APPEND between fstat and the write.
 */
export function appendOutput(id: string, chunk: string, agentDir = defaultAgentDir()): boolean {
  if (!chunk) return false;
  if (!isJobId(id)) return true;
  const key = outputStorageKey(id, agentDir);
  if (truncated(key)) return true;
  let identityKey = key;
  try {
    const fd = openOutput(jobOutputPath(id, agentDir), constants.O_WRONLY | constants.O_APPEND);
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) return markTruncated(key);
      identityKey = outputIdentityKey(id, stat, agentDir);
      if (truncated(identityKey) || stat.size >= BigInt(BACKGROUND_JOB_MAX_OUTPUT_BYTES)) {
        return markTruncated(key, identityKey);
      }
      const remaining = BACKGROUND_JOB_MAX_OUTPUT_BYTES - Number(stat.size);
      const byteLength = Buffer.byteLength(chunk, "utf8");
      if (byteLength <= remaining) {
        appendFileSync(fd, chunk, "utf8");
        return false;
      }
      // encodeInto never writes a partial UTF-8 scalar. It only allocates
      // the remaining budget, even if the input string is enormous.
      const buffer = Buffer.allocUnsafe(remaining);
      const { written } = utf8Encoder.encodeInto(chunk, buffer);
      if (written) appendFileSync(fd, buffer.subarray(0, written));
      return markTruncated(key, identityKey);
    } finally {
      closeSync(fd);
    }
  } catch {
    console.error(`[pi-web] 后台 job ${id} 的输出写入失败（按截断处理）`);
    return markTruncated(key, identityKey);
  }
}

/** Read only a bounded window of the existing regular log. Normal logs
 * have at most 8 MiB; oversized legacy/external logs yield their latest
 * window rather than being loaded in full. A tail beginning mid-scalar
 * skips its partial leading UTF-8 character.
 */
export function readOutput(id: string, agentDir = defaultAgentDir(), tailBytes?: number): string {
  const path = jobOutputPath(id, agentDir);
  if (tailBytes !== undefined && (!Number.isSafeInteger(tailBytes) || tailBytes < 0)) {
    throw new Error("Invalid background job output window");
  }
  let fd: number;
  try {
    fd = openOutput(path, constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error("Background job output is not a regular file");
    if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Background job output is too large");
    const size = Number(stat.size);
    const count = Math.min(size, tailBytes ?? BACKGROUND_JOB_MAX_OUTPUT_BYTES, BACKGROUND_JOB_MAX_OUTPUT_BYTES);
    const start = size - count;
    const buffer = Buffer.allocUnsafe(count);
    let length = 0;
    while (length < count) {
      const bytesRead = readSync(fd, buffer, length, count - length, start + length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    let offset = 0;
    if (start > 0) {
      while (offset < Math.min(3, length) && (buffer[offset] & 0xc0) === 0x80) offset++;
    }
    return buffer.subarray(offset, length).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Forget terminal markers for this id across all profile spellings. */
export function forgetOutputBytes(id: string): void {
  const suffix = `\u0000${id}`;
  for (const key of [...outputBytes().keys()]) {
    if (key.endsWith(suffix)) outputBytes().delete(key);
  }
}

/** Signal-zero is an existence probe only, never a termination or proof of
 * process identity. Invalid PIDs and any error other than ESRCH are not
 * evidence of exit; e.g. Node's RangeError or access/host failures. */
type PidProbe = (pid: number) => void;
export function probeBackgroundJobPid(pid: number, probe: PidProbe = (value) => { process.kill(value, 0); }): "exists" | "missing" | "unknown" {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  try {
    probe(pid);
    return "exists";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ESRCH" ? "missing" : code === "EPERM" ? "exists" : "unknown";
  }
}

export function ensureJobsDir(agentDir = defaultAgentDir()): void {
  mkdirSync(jobsDir(agentDir), { recursive: true });
}

/** Read active job IDs for this profile from globalThis without importing runtime.ts or the SDK. */
function activeProfileJobIds(agentDir: string): Set<string> {
  const registry = (globalThis as { __piBackgroundJobs?: ReadonlyMap<string, { agentDir?: string }> }).__piBackgroundJobs;
  const activeIds = new Set<string>();
  if (!registry) return activeIds;
  const target = resolve(agentDir);
  for (const [id, entry] of registry) {
    if (!entry.agentDir || resolve(entry.agentDir) === target) activeIds.add(id);
  }
  return activeIds;
}

/**
 * 启动期纯存储清理：只建目录并结算已确认不存在的遗留 `running` 记录，不加载运行时或 Pi SDK。
 */
export function initOrphanedBackgroundJobs(agentDir = defaultAgentDir()): BackgroundJob[] {
  ensureJobsDir(agentDir);
  return settleOrphanedJobs(agentDir, activeProfileJobIds(agentDir));
}

/**
 * 遗留结算：把落盘仍是 `running`、且**进程确实已经不在了**的记录改成 `interrupted`。
 *
 * 不能见到 running 就一律结算：Unix 下 `detached: true` 的子进程在服务重启后仍可能
 * 存活（dev 与桌面端两个服务进程共用同一 agent dir 时也会发生）。把活着的进程标成
 * interrupted 之后，新进程的 activeJobs 是空的，stop 只能拿 409 —— 进程永久孤儿。
 */
export function settleOrphanedJobs(agentDir = defaultAgentDir(), activeIds: ReadonlySet<string> = new Set(), probe?: PidProbe): BackgroundJob[] {
  const settled: BackgroundJob[] = [];
  const now = new Date().toISOString();
  for (const id of jobIds(agentDir)) {
    if (activeIds.has(id)) continue;
    const receipt = readJobRecord(id, agentDir, true);
    if (!receipt?.fingerprint) continue;
    const job = receipt.job;
    if (job.status !== "running" || job.launchUnconfirmed) continue;
    if (job.pid !== undefined && probeBackgroundJobPid(job.pid, probe) !== "missing") {
      console.warn(`[pi-web] 后台 job ${job.id} 的进程归属或退出未确认，保留其 running 状态`);
      continue;
    }
    // Legacy pre-intent jobs lacking any PID preserve their historical
    // interrupted classification, explicitly not proof of process exit.
    const next = settleOrphanedJob(job, now);
    if (!next) continue;
    // Never overwrite a different receipt observed after the existence
    // check. This is revalidation, not an atomic cross-process CAS.
    if (activeIds.has(id) || readJobRecord(id, agentDir, true)?.fingerprint !== receipt.fingerprint) continue;
    try {
      writeJob(next, agentDir);
      settled.push(next);
    } catch {
      // A legacy record may fill the new bound or storage may be unavailable.
      // Never claim it was settled or block recovery of unrelated records.
      console.warn(`[pi-web] 后台 job ${job.id} 的终态未能落盘`);
    }
  }
  return settled;
}