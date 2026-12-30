/**
 * 成员生命周期：idle → parked → revived 建模。
 *
 * 已修复：
 * - A1: 拆开读/建（peekLifecycle/hasLifecycle 零副作用，getLifecycle 取或建）；
 *       release() 不再静默吞掉 host.stop 的真实失败：记录 lastError 与返回 stopError，
 *       strictStop=true 时直接抛错。
 * - A5: 导出 dropLifecycle(teamName): boolean。
 * - 熔断器（Orca）：连续失败 >= 阈值（默认 3）触发 circuitBroken，拒绝自动复活，
 *   需人类显式 resetCircuit 后才可再次复活。
 */
import { lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getTeamDir } from "./teamHelpers";
import { assertTeamExecutionAllowed } from "./teamExecutionGate";
import { getCircuitBreakerThreshold, getIdleTtlMs, isLifecyclePersisted } from "./constants";
import type { MemberRunHandle, TeamHost } from "./teamHost";

export type MemberLifecycleStatus = "idle" | "running" | "parked" | "aborted";

export interface MemberCompletionReceipt {
  executionId: string;
  status: "completed" | "failed" | "aborted";
  /** Lifecycle generation committed together with this receipt. */
  generation: number;
  observedAt: number;
  resultSha256?: string;
  errorSha256?: string;
}

export function completionDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

const EXECUTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
function validExecutionId(value: unknown): value is string {
  return typeof value === "string" && EXECUTION_ID.test(value);
}
function validCompletionReceipt(value: unknown, executionId: unknown, generation: unknown): value is MemberCompletionReceipt {
  if (!value || typeof value !== "object" || !validExecutionId(executionId)) return false;
  const receipt = value as Partial<MemberCompletionReceipt>;
  return receipt.executionId === executionId &&
    ["completed", "failed", "aborted"].includes(receipt.status ?? "") &&
    Number.isSafeInteger(receipt.generation) && receipt.generation! > 0 &&
    typeof generation === "number" && receipt.generation! <= generation &&
    typeof receipt.observedAt === "number" && Number.isSafeInteger(receipt.observedAt) && receipt.observedAt > 0 &&
    (receipt.resultSha256 === undefined || (typeof receipt.resultSha256 === "string" && HASH.test(receipt.resultSha256))) &&
    (receipt.errorSha256 === undefined || (typeof receipt.errorSha256 === "string" && HASH.test(receipt.errorSha256)));
}

export interface ScopedReviveIntent {
  id: string;
  sessionId: string;
  admittedGeneration: number;
}

export class ScopedReviveError extends Error {
  constructor(readonly code: "team_scope_changed" | "revive_outcome_uncertain" | "revive_unavailable", message: string) {
    super(message);
    this.name = "ScopedReviveError";
  }
}

export interface ScopedReviveGuard {
  expectedSessionId: string;
  expectedGeneration: number;
  expectedStatus: MemberLifecycleStatus;
  assertCurrent(entry: MemberLifecycleEntry): Promise<void>;
}

export interface MemberLifecycleEntry {
  name: string;
  sessionId?: string;
  sessionFile?: string;
  status: MemberLifecycleStatus;
  generation: number;
  parkedAt?: number;
  updatedAt: number;
  lastError?: string;
  consecutiveFailures?: number;
  circuitBroken?: boolean;
  /** Local host execution identity and its observed completion, not acceptance. */
  executionId?: string;
  completionReceipt?: MemberCompletionReceipt;
  completionEvidenceInvalid?: true;
  /** Pending effect admission survives a reconnect; no scoped automatic replay. */
  scopedReviveIntent?: ScopedReviveIntent;
  scopedReviveIntentInvalid?: true;
}

export class MemberReleaseScopeChanged extends Error {
  constructor() { super("成员会话或代际已变化，停止结果待确认。"); this.name = "MemberReleaseScopeChanged"; }
}
export interface ReleaseResult extends MemberLifecycleEntry {
  /** 非空表示 host.stop 发生了非预期失败（已记入 lastError，调用方不得误判为真停）。 */
  stopError?: string;
}

interface LifecycleFile {
  version: 1;
  members: Record<string, MemberLifecycleEntry>;
}

const BENIGN_STOP_ERROR_RE = /not running|already (?:stopped|aborted|ended|idle)|not found|not active/i;

function lifecyclePath(teamName: string): string {
  return join(getTeamDir(teamName), "lifecycle.json");
}

async function writeAtomic(path: string, content: string, beforeRename?: () => Promise<void>): Promise<void> {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
      // Temp-file IO and Windows retries also create scope-change windows.
      // A guarded writer revalidates immediately before every rename.
      if (beforeRename) await beforeRename();
      try {
        await rename(temp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (
          process.platform !== "win32"
          || attempt >= 10
          || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")
        ) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(25 * 2 ** attempt, 500)));
      }
    }
  } finally {
    await rm(temp, { force: true });
  }
}

// A lifecycle instance owns the *observed* directory and complete durable
// snapshot, not a reusable team name. Every write replaces all member rows.
const MAX_LIFECYCLE_BYTES = 16 * 1024 * 1024;
const fingerprint = (s: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }) =>
  [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
async function directoryIdentity(directory: string): Promise<string | null> {
  let stat;
  try { stat = await lstat(directory, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("团队生命周期目录不可用。");
  return `${stat.dev}:${stat.ino}`;
}
async function readLifecycleBytes(path: string): Promise<Buffer | null> {
  let before;
  try { before = await lstat(path, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== BigInt(1) ||
      before.size > BigInt(MAX_LIFECYCLE_BYTES)) throw new Error("团队生命周期快照不可用。");
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== BigInt(1) || fingerprint(opened) !== fingerprint(before)) throw new Error("团队生命周期快照已变化。");
    const bytes = Buffer.alloc(Number(opened.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("团队生命周期快照已变化。");
      offset += bytesRead;
    }
    if (fingerprint(await handle.stat({ bigint: true })) !== fingerprint(opened) ||
        fingerprint(await lstat(path, { bigint: true })) !== fingerprint(before)) throw new Error("团队生命周期快照已变化。");
    return bytes;
  } finally { await handle.close(); }
}
function snapshotDigest(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

// Refresh is intentionally narrower than destructive/replacement recovery.
// Bind the original team and roster identity, including plan-only targets,
// without binding unrelated mutable configuration text.
async function refreshRosterIdentity(directory: string, team: string): Promise<string | null> {
  try {
    const raw = await readLifecycleBytes(join(directory, "config.json"));
    if (!raw) return null;
    const config = JSON.parse(raw.toString("utf8"));
    if (config?.name !== team || typeof config.createdAt !== "number" || !Number.isFinite(config.createdAt) ||
        typeof config.leadSessionId !== "string" || !Array.isArray(config.members)) return null;
    const members = config.members.map((row: Record<string, unknown>) => {
      if (!row || typeof row.name !== "string" || !row.name || typeof row.agentId !== "string" || !row.agentId) throw Error();
      return [row.name,row.agentId,row.joinedAt??null,row.sessionId??null];
    }).sort((a: unknown[],b: unknown[]) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const planRaw = await readLifecycleBytes(join(directory,"plan.json"));
    let planIdentity:unknown = null;
    if (planRaw) {
      const plan = JSON.parse(planRaw.toString("utf8"));
      if (typeof plan?.planId !== "string" || typeof plan.incarnationId !== "string" || !Array.isArray(plan.members)) return null;
      const ids = plan.members.map((row: Record<string,unknown>) => {
        if (!row || typeof row.name !== "string" || typeof row.id !== "string") throw Error();
        return [row.name,row.id,plan.launch?.memberIds?.[row.name]??null];
      }).sort((a:unknown[],b:unknown[])=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      const approved = plan.approvedSnapshot?.members;
      if (approved!==undefined && !Array.isArray(approved)) return null;
      const approvedIds = (approved??[]).map((row:Record<string,unknown>)=>{
        if(!row||typeof row.name!=="string"||typeof row.id!=="string")throw Error();
        return [row.name,row.id];
      }).sort((a:unknown[],b:unknown[])=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
      planIdentity=[plan.planId,plan.incarnationId,ids,approvedIds];
    }
    let lead=config.leadSessionId;
    if(!lead||lead==="unknown-session"){
      const markerRaw=await readLifecycleBytes(join(directory,"desktop-lead.json"));
      if(!markerRaw)return null;
      const marker=JSON.parse(markerRaw.toString("utf8"));
      if(typeof marker?.leadSessionId!=="string"||!marker.leadSessionId||marker.leadSessionId==="unknown-session")return null;
      lead=marker.leadSessionId;
    }
    return JSON.stringify([team,config.createdAt,config.leadSessionId,lead,members,planIdentity]);
  } catch { return null; }
}
function refreshableEntry(name:string,entry:MemberLifecycleEntry):boolean {
  return entry.name===name && Number.isSafeInteger(entry.generation) && entry.generation>=1 &&
    Number.isSafeInteger(entry.updatedAt) && entry.updatedAt>=0 &&
    ["idle","running","parked","aborted"].includes(entry.status) &&
    (entry.sessionId===undefined||(typeof entry.sessionId==="string"&&!!entry.sessionId)) &&
    (entry.sessionFile===undefined||(typeof entry.sessionFile==="string"&&!!entry.sessionFile)) &&
    !entry.completionEvidenceInvalid && !entry.scopedReviveIntentInvalid;
}
function comparableEntry(entry: MemberLifecycleEntry): unknown {
  // A normalized loaded row omits an explicit false circuitBroken flag.
  return JSON.parse(JSON.stringify({...entry,circuitBroken:entry.circuitBroken||undefined}));
}

interface ReviveInFlight {
  promise: Promise<MemberLifecycleEntry>;
}

export class TeamLifecycle {
  readonly #teamName: string;
  readonly #host: TeamHost;
  readonly #members = new Map<string, MemberLifecycleEntry>();
  readonly #timers = new Map<string, NodeJS.Timeout>();
  readonly #revives = new Map<string, ReviveInFlight>();
  readonly #disposeListeners = new Set<() => void>();
  readonly #seenFinishHandles = new WeakSet<MemberRunHandle>();
  #disposed = false;
  #loading?: Promise<void>;
  #loadFailed = false;
  #staleSnapshot = false;
  #refreshRosterIdentity: string | null = null;
  #hostEffects = 0;
  #directoryIdentity: string | null = null;
  #snapshotDigest: string | null = null;
  #mutations: Promise<unknown> = Promise.resolve();

  constructor(teamName: string, host: TeamHost) {
    this.#teamName = teamName;
    this.#host = host;
  }

  #ensureLoaded(): Promise<void> {
    return this.#loading ??= this.#load();
  }

  async #load(): Promise<void> {
    if (!isLifecyclePersisted()) return;
    try {
      const directory = getTeamDir(this.#teamName);
      const identity = await directoryIdentity(directory);
      const raw = identity === null ? null : await readLifecycleBytes(lifecyclePath(this.#teamName));
      const roster = identity === null ? null : await refreshRosterIdentity(directory,this.#teamName);
      if (await directoryIdentity(directory) !== identity) throw new Error("团队生命周期目录已变化。");
      this.#directoryIdentity = identity;
      this.#refreshRosterIdentity = roster;
      this.#snapshotDigest = raw === null ? null : snapshotDigest(raw);
      if (raw === null) return;
      const parsed = JSON.parse(raw.toString("utf8")) as Partial<LifecycleFile>;
      if (!parsed || (parsed.version !== undefined && parsed.version !== 1) || !parsed.members || typeof parsed.members !== "object" || Array.isArray(parsed.members)) {
        throw new Error("Invalid lifecycle file");
      }
      for (const [name, entry] of Object.entries(parsed.members)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid lifecycle member");
        const partial = entry as Partial<MemberLifecycleEntry>;
        const evidenceInvalid = partial.completionEvidenceInvalid !== undefined ||
          (partial.executionId !== undefined && (!validExecutionId(partial.executionId) ||
            !Number.isSafeInteger(partial.generation) || partial.generation! < 1 ||
            (partial.name !== undefined && partial.name !== name) ||
            typeof partial.sessionId !== "string" || !partial.sessionId)) ||
          (partial.completionReceipt !== undefined && !validCompletionReceipt(partial.completionReceipt, partial.executionId, partial.generation));
        const intent = partial.scopedReviveIntent;
        const intentValid = !!intent && typeof intent === "object" && validExecutionId(intent.id) &&
          typeof intent.sessionId === "string" && intent.sessionId === partial.sessionId &&
          Number.isSafeInteger(intent.admittedGeneration) && intent.admittedGeneration > 0 &&
          typeof partial.generation === "number" && intent.admittedGeneration <= partial.generation;
        const intentInvalid = partial.scopedReviveIntentInvalid !== undefined ||
          (intent !== undefined && !intentValid);
        this.#members.set(name, {
          name: partial.name ?? name,
          status: partial.status ?? "idle",
          generation: partial.generation ?? 0,
          updatedAt: partial.updatedAt ?? 0,
          ...(partial.sessionId ? { sessionId: partial.sessionId } : {}),
          ...(partial.sessionFile ? { sessionFile: partial.sessionFile } : {}),
          ...(partial.parkedAt ? { parkedAt: partial.parkedAt } : {}),
          ...(partial.lastError ? { lastError: partial.lastError } : {}),
          ...(typeof partial.consecutiveFailures === "number" ? { consecutiveFailures: partial.consecutiveFailures } : {}),
          ...(partial.circuitBroken === true ? { circuitBroken: true } : {}),
          ...(validExecutionId(partial.executionId) ? { executionId: partial.executionId } : {}),
          ...(!evidenceInvalid && partial.completionReceipt ? { completionReceipt: partial.completionReceipt } : {}),
          ...(evidenceInvalid ? { completionEvidenceInvalid: true as const } : {}),
          ...(!intentInvalid && intentValid ? { scopedReviveIntent: intent } : {}),
          ...(intentInvalid ? { scopedReviveIntentInvalid: true as const } : {}),
        });
      }
    } catch {
      // ENOENT while reading an observed snapshot is a changed observation,
      // not permission to initialize over missing/corrupt evidence.
      this.#members.clear();
      this.#loadFailed = true;
      if (process.env.PI_TEAM_DEBUG) console.error("[team-engine:lifecycle] 读取失败");
    }
  }

  async hasReadFailure(): Promise<boolean> {
    await this.#ensureLoaded();
    return this.#loadFailed;
  }

  async #assertDurableCurrent(): Promise<void> {
    if (!isLifecyclePersisted()) return;
    try {
      if (this.#loadFailed || this.#disposed) throw new Error("团队生命周期状态不可用。");
      const directory = getTeamDir(this.#teamName);
      const identity = await directoryIdentity(directory);
      if (identity !== this.#directoryIdentity)
        throw new Error("团队生命周期目录已变化，请重新核对。");
      const raw = identity === null ? null : await readLifecycleBytes(lifecyclePath(this.#teamName));
      if ((raw === null ? null : snapshotDigest(raw)) !== this.#snapshotDigest ||
          await directoryIdentity(directory) !== identity || this.#disposed)
        throw new Error("团队生命周期快照已变化，请重新核对。");
    } catch (error) {
      // Do not revive this registry just because an external writer later
      // restores matching bytes. Explicitly reopen the current evidence.
      if (!this.#loadFailed && this.#directoryIdentity!==null) this.#staleSnapshot=true;
      this.#loadFailed = true;
      throw error;
    }
  }

  /**
   * Explicitly scoped, pre-effect admission refresh, not a retry of a
   * rejected or unknown host effect. Keep the live registry/listeners and
   * only adopt independently persisted monotonic evidence for the exact
   * original roster. Never silently clear a known pending intent/receipt.
   */
  refreshScopedSnapshot(assertScope: () => Promise<void>): Promise<void> {
    const unavailable=()=>new ScopedReviveError("team_scope_changed","团队生命周期快照不可安全刷新，请人工核对。");
    const operation=this.#mutations.then(async()=>{
      await this.#ensureLoaded();
      await assertScope();
      if (this.#disposed) throw unavailable();
      try {
        await this.#assertDurableCurrent();
        await assertScope();
        return;
      } catch (error) {
        if (!this.#staleSnapshot) throw error;
      }
      if (this.#hostEffects || this.#revives.size || !this.#directoryIdentity ||
          !this.#refreshRosterIdentity || !isLifecyclePersisted()) throw unavailable();
      const observed = new TeamLifecycle(this.#teamName,this.#host);
      await observed.#ensureLoaded();
      if (observed.#loadFailed || observed.#directoryIdentity!==this.#directoryIdentity ||
          observed.#refreshRosterIdentity!==this.#refreshRosterIdentity ||
          !observed.#snapshotDigest || observed.#snapshotDigest===this.#snapshotDigest) throw unavailable();
      let advanced=false;
      for (const [name,next] of observed.#members) {
        const previous=this.#members.get(name);
        if(!previous || !refreshableEntry(name,previous) || !refreshableEntry(name,next))throw unavailable();
        if(next.sessionId!==previous.sessionId || next.sessionFile!==previous.sessionFile ||
           next.executionId!==previous.executionId || next.generation<previous.generation ||
           previous.completionEvidenceInvalid || previous.scopedReviveIntentInvalid ||
           (previous.scopedReviveIntent && !isDeepStrictEqual(next.scopedReviveIntent,previous.scopedReviveIntent)) ||
           (previous.completionReceipt && !isDeepStrictEqual(next.completionReceipt,previous.completionReceipt))) throw unavailable();
        if(next.generation===previous.generation) {
          if(!isDeepStrictEqual(comparableEntry(next),comparableEntry(previous)))throw unavailable();
        } else advanced=true;
      }
      if(!advanced || [...this.#members.keys()].some(name=>!observed.#members.has(name)))throw unavailable();
      await assertScope();
      await observed.#assertDurableCurrent();
      if(await refreshRosterIdentity(getTeamDir(this.#teamName),this.#teamName)!==this.#refreshRosterIdentity ||
          this.#disposed || this.#hostEffects || this.#revives.size)throw unavailable();
      // No writes and no auto-revival; invalidate old timer/object captures.
      for(const timer of this.#timers.values())clearTimeout(timer);
      this.#timers.clear();
      this.#members.clear();
      for(const [name,entry] of observed.#members)this.#members.set(name,entry);
      this.#snapshotDigest=observed.#snapshotDigest;
      this.#loadFailed=false;
      this.#staleSnapshot=false;
    });
    this.#mutations=operation.catch(()=>{});
    return operation;
  }

  async #persist(name: string, next: MemberLifecycleEntry, beforeRename?: () => Promise<void>): Promise<void> {
    if (!isLifecyclePersisted()) return;
    const file: LifecycleFile = { version: 1, members: { ...Object.fromEntries(this.#members), [name]: next } };
    const content = JSON.stringify(file, null, 2);
    if (Buffer.byteLength(content) > MAX_LIFECYCLE_BYTES) throw new Error("团队生命周期快照过大。");
    const directory = getTeamDir(this.#teamName);
    await this.#assertDurableCurrent();
    if (this.#directoryIdentity === null) {
      // Only a never-bound, unscoped initial writer may create a directory.
      // The exclusive leaf mkdir refuses a concurrent same-name creation.
      if (beforeRename) throw new Error("团队生命周期目录不可用。");
      await mkdir(dirname(directory), { recursive: true });
      await mkdir(directory);
      this.#directoryIdentity = await directoryIdentity(directory);
      if (this.#directoryIdentity === null) throw new Error("团队生命周期目录不可用。");
    }
    await writeAtomic(lifecyclePath(this.#teamName), content, async () => {
      await this.#assertDurableCurrent();
      // Keep caller-specific execution/scope checks closest to the rename,
      // especially the existing synchronous release guard.
      if (beforeRename) await beforeRename();
    });
    this.#snapshotDigest = snapshotDigest(content);
  }

  async get(name: string): Promise<MemberLifecycleEntry | undefined> {
    await this.#ensureLoaded();
    return this.#members.get(name);
  }

  async list(): Promise<MemberLifecycleEntry[]> {
    await this.#ensureLoaded();
    return [...this.#members.values()];
  }

  #apply(
    name: string,
    expected: number | undefined,
    mutate: (entry: MemberLifecycleEntry) => MemberLifecycleEntry,
    shouldApply?: (entry: MemberLifecycleEntry) => boolean,
    beforeCommit?: () => Promise<void>,
  ): Promise<MemberLifecycleEntry> {
    const operation = this.#mutations.then(async () => {
      await this.#ensureLoaded();
      if (this.#loadFailed || this.#disposed) throw new Error("团队生命周期状态不可用。");
      if (beforeCommit) await beforeCommit();
      if (this.#disposed) throw new Error("团队生命周期状态不可用。");
      const current = this.#members.get(name) ?? { name, status: "idle", generation: 0, updatedAt: 0 };
      if (expected !== undefined && current.generation !== expected) return current;
      if (shouldApply && !shouldApply(current)) return current;
      const next = { ...mutate(current), generation: current.generation + 1, updatedAt: Date.now() };
      // Serialize writes to the shared snapshot, and publish to readers only
      // after the atomic rename succeeds. No in-memory confirmed receipt on
      // a failed write, and no old concurrent snapshot overwriting a newer one.
      await this.#persist(name, next, beforeCommit);
      if (beforeCommit && this.#disposed) throw new Error("团队生命周期状态不可用。");
      this.#members.set(name, next);
      return next;
    });
    this.#mutations = operation.catch(() => {});
    return operation;
  }

  #newExecution(current: MemberLifecycleEntry, executionId: string | undefined): Partial<MemberLifecycleEntry> {
    if (validExecutionId(executionId)) {
      if (executionId === current.executionId && !current.completionEvidenceInvalid) return {};
      return { executionId, completionReceipt: undefined, completionEvidenceInvalid: undefined };
    }
    // A replacement using an older, unscoped host must not inherit a
    // previous confirmed run or allow an old receipt to settle it.
    return {
      executionId: undefined,
      completionReceipt: undefined,
      completionEvidenceInvalid: current.executionId || current.completionEvidenceInvalid || executionId !== undefined ? true : undefined,
    };
  }

  #clearTimer(name: string): void {
    const timer = this.#timers.get(name);
    if (timer) {
      clearTimeout(timer);
      this.#timers.delete(name);
    }
  }

  #armIdleTimer(name: string, generation: number): void {
    this.#clearTimer(name);
    const ttl = getIdleTtlMs();
    if (ttl <= 0) return;
    const timer = setTimeout(() => {
      this.#timers.delete(name);
      void this.#apply(name, generation, (entry) =>
        entry.status === "idle" ? { ...entry, status: "parked", parkedAt: Date.now() } : entry,
      ).then((entry) => {
        if (entry.status === "idle" && !this.#disposed) this.#armIdleTimer(name, entry.generation);
      }).catch(() => {});
    }, ttl);
    timer.unref?.();
    this.#timers.set(name, timer);
  }

  async adopt(name: string, info: { sessionId?: string; sessionFile?: string; executionId?: string; initialStatus?: "idle" | "running" },assertCurrent?:()=>Promise<void>): Promise<MemberLifecycleEntry> {
    const entry = await this.#apply(name, undefined, (current) => {
      if (current.scopedReviveIntent || current.scopedReviveIntentInvalid) {
        // Reusing this roster slot for another session would erase unresolved
        // capacity/evidence too. No replacement until explicit reconciliation.
        throw new ScopedReviveError("revive_outcome_uncertain", "该成员存在未确认的复活，请人工核对原会话；重新登记或更换会话均不能清除旧回执。");
      }
      return {
      ...current,
      sessionId: info.sessionId ?? current.sessionId,
      sessionFile: info.sessionFile ?? current.sessionFile,
      ...this.#newExecution(current, info.executionId),
      scopedReviveIntent: undefined,
      scopedReviveIntentInvalid: undefined,
      status: info.initialStatus ?? "idle",
      parkedAt: undefined,
      lastError: undefined,
      consecutiveFailures: 0,
      circuitBroken: false,
      };
    },undefined,assertCurrent);
    if(entry.status==="idle")this.#armIdleTimer(name, entry.generation);
    else this.#clearTimer(name);
    return entry;
  }

  /** Do not enter the host start boundary with an already stale registry or
   * an unresolved revival. A first start needs durable registration enabled. */
  verifyStartAdmission(name:string):Promise<void>{
    const operation=this.#mutations.then(async()=>{
      await this.#ensureLoaded();
      if(!isLifecyclePersisted()||this.#loadFailed||this.#disposed)throw Error("成员启动登记不可用。");
      await this.#assertDurableCurrent();
      const row=this.#members.get(name);
      if(row&&(row.status==="running"||row.status==="idle"||
        row.scopedReviveIntent||row.scopedReviveIntentInvalid||row.completionEvidenceInvalid))
        throw Error("成员仍有活动或未确认的执行，未启动另一会话。");
    });
    this.#mutations=operation.catch(()=>{});
    return operation;
  }

  /** Read-only confirmation of the exact scoped start adoption before releasing
   * its durable roster hold. Serialize with the shared lifecycle writer. */
  verifyRegistration(name:string,info:{sessionId:string;sessionFile?:string;executionId?:string}):Promise<void>{
    const operation=this.#mutations.then(async()=>{
      await this.#ensureLoaded();
      if(!isLifecyclePersisted()||this.#loadFailed||this.#disposed)throw Error("成员启动登记不可确认。");
      await this.#assertDurableCurrent();
      const row=this.#members.get(name);
      if(!row||row.sessionId!==info.sessionId||row.sessionFile!==info.sessionFile||
         row.executionId!==info.executionId||row.completionEvidenceInvalid||
         row.scopedReviveIntent||row.scopedReviveIntentInvalid)throw Error("成员启动登记身份不匹配。");
    });
    this.#mutations=operation.catch(()=>{});
    return operation;
  }

  async markRunning(name: string): Promise<MemberLifecycleEntry> {
    this.#clearTimer(name);
    return this.#apply(name, undefined, (current) => ({ ...current, status: "running" }));
  }

  async markIdle(name: string): Promise<MemberLifecycleEntry> {
    const entry = await this.#apply(name, undefined, (current) => ({ ...current, status: "idle" }));
    this.#armIdleTimer(name, entry.generation);
    return entry;
  }

  async park(name: string): Promise<MemberLifecycleEntry> {
    this.#hostEffects++;
    try { return await this.#park(name); }
    finally { this.#hostEffects--; }
  }
  async #park(name:string): Promise<MemberLifecycleEntry> {
    this.#clearTimer(name);
    const entry = await this.#apply(name, undefined, (current) =>
      current.status === "parked" ? current : { ...current, status: "parked", parkedAt: Date.now() },
    );
    if (process.env.PI_TEAM_PARK_DISPOSE === "1" && entry.sessionId) {
      try {
        await this.#host.stop(entry.sessionId);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!BENIGN_STOP_ERROR_RE.test(msg)) {
          // A late stop error belongs to the parked entry, never a replacement.
          await this.#apply(name, entry.generation, (current) => ({ ...current, lastError: msg }),
            current => current === entry);
        }
      }
    }
    return entry;
  }

  /**
   * A1 修复：stop 真实失败时不再静默吞错。
   * - 先调 host.stop(sessionId)；良性「已停/不存在」错误视作已停；
   * - 真实错误记录到 lastError 并通过返回值 stopError 暴露给调用方；
   * - options.strictStop=true 时直接抛出错误。
   */
  async release(
    name: string,
    options: { tombstone?: boolean; strictStop?: boolean;
      expected?: { generation: number; sessionId?: string; executionId?: string };
      stillCurrent?: () => boolean;
      assertBeforeStop?:()=>Promise<void>;
    } = {},
  ): Promise<ReleaseResult> {
    this.#hostEffects++;
    try { return await this.#release(name,options); }
    finally { this.#hostEffects--; }
  }

  async #release(
    name:string,
    options:{tombstone?:boolean;strictStop?:boolean;
      expected?:{generation:number;sessionId?:string;executionId?:string};stillCurrent?:()=>boolean;assertBeforeStop?:()=>Promise<void>},
  ):Promise<ReleaseResult> {
    await this.#ensureLoaded();
    const current = this.#members.get(name);
    const generation = current?.generation ?? 0;
    const stillCurrent = () => !this.#disposed && !this.#loadFailed &&
      (!options.stillCurrent || options.stillCurrent()) &&
      this.#members.get(name) === current;
    if (!stillCurrent() || (options.expected && (
      options.expected.generation !== generation || options.expected.sessionId !== current?.sessionId ||
      (options.expected.executionId !== undefined && options.expected.executionId !== current?.executionId)
    ))) throw new MemberReleaseScopeChanged();
    try {
      await this.#assertDurableCurrent();
      if(options.assertBeforeStop){await options.assertBeforeStop();await this.#assertDurableCurrent();}
    }catch { throw new MemberReleaseScopeChanged(); }
    if (!stillCurrent()) throw new MemberReleaseScopeChanged();
    this.#clearTimer(name);
    let stopError: string | undefined;
    if (current?.sessionId) {
      try {
        await this.#host.stop(current.sessionId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!BENIGN_STOP_ERROR_RE.test(message)) {
          stopError = message;
          if (process.env.PI_TEAM_DEBUG) {
            console.error(`[team-engine:lifecycle] release 停止会话失败: ${message}`);
          }
        }
      }
    }
    // A stop result is evidence for this exact captured member only. In
    // particular, an adopt/restore racing the host await must not be parked by
    // an old request. The queued mutation rechecks the captured object as well
    // as its generation; returning the untouched replacement is not success.
    let applied = false;
    const entry = await this.#apply(name, generation, (prev) => {
      applied = true;
      return { ...prev, status: options.tombstone ? "aborted" : "parked",
        parkedAt: Date.now(), ...(stopError ? { lastError: stopError } : {}) };
    }, () => stillCurrent(), async () => {
      if (!stillCurrent()) throw new MemberReleaseScopeChanged();
    });
    if (!applied) throw new MemberReleaseScopeChanged();
    if (stopError && options.strictStop) {
      throw new Error(`停止成员 "${name}" 失败：${stopError}`);
    }
    return stopError ? { ...entry, stopError } : entry;
  }

  async resetCircuitBreaker(name: string): Promise<MemberLifecycleEntry> {
    return this.#apply(name, undefined, (current) => ({
      ...current,
      consecutiveFailures: 0,
      circuitBroken: false,
      lastError: undefined,
    }));
  }

  async ensureLive(
    name: string,
    options: { resetCircuit?: boolean; scope?: ScopedReviveGuard } = {},
  ): Promise<MemberLifecycleEntry> {
    if (options.scope) return this.#ensureScopedRevive(name, options.resetCircuit === true, options.scope);
    await this.#ensureLoaded();
    const current = this.#members.get(name);
    if (!current || this.#loadFailed || this.#disposed) throw new Error(`成员 "${name}" 未登记到生命周期中。`);
    await assertTeamExecutionAllowed(this.#teamName,"revive",{name,sessionId:current.sessionId});
    if(this.#members.get(name)!==current)throw new Error("成员生命周期发生变化，请重新核对。");
    if (current.scopedReviveIntent || current.scopedReviveIntentInvalid) {
      // Older callers (including mailbox wake) must not bypass a known
      // ambiguous scoped admission. Legacy behavior is unchanged otherwise.
      const pending = this.#revives.get(name);
      if (pending) return pending.promise;
      throw new ScopedReviveError("revive_outcome_uncertain", "已有未确认的复活回执，请人工核对，未自动重试。");
    }
    if (current.circuitBroken) {
      if (!options.resetCircuit) {
        throw new Error(
          `成员 "${name}" 已触发连续失败熔断（连续失败 ${current.consecutiveFailures ?? 0} 次）。请排查错误后显式重置熔断再复活。`,
        );
      }
    }
    if (current.status === "running" || current.status === "idle") {
      if (current.circuitBroken && options.resetCircuit) {
        const reset = await this.#apply(name, current.generation, previous => ({
          ...previous, consecutiveFailures:0, circuitBroken:false, lastError:undefined,
        }), previous => previous===current);
        if (reset.generation!==current.generation+1 || reset.sessionId!==current.sessionId)
          throw new ScopedReviveError("team_scope_changed", "成员身份已变化，请刷新核对。");
        this.#armIdleTimer(name,reset.generation);
        return reset;
      }
      this.#armIdleTimer(name, current.generation);
      return current;
    }
    const inflight = this.#revives.get(name);
    if (inflight) return inflight.promise;
    const promise = this.#revive(name, current, options.resetCircuit === true);
    this.#revives.set(name, { promise });
    try {
      return await promise;
    } finally {
      if (this.#revives.get(name)?.promise === promise) this.#revives.delete(name);
    }
  }

  async #ensureScopedRevive(name: string, resetCircuit: boolean, scope: ScopedReviveGuard): Promise<MemberLifecycleEntry> {
    const conflict = () => new ScopedReviveError("team_scope_changed", "团队或成员身份已变化，请刷新核对。");
    const uncertain = () => new ScopedReviveError("revive_outcome_uncertain", "复活回执未确认，请人工核对，未自动重试。");
    const unavailable = (message: string) => new ScopedReviveError("revive_unavailable", message);
    await this.#ensureLoaded();
    const current = this.#members.get(name);
    if (!current || this.#loadFailed || this.#disposed ||
        current.sessionId !== scope.expectedSessionId || current.generation !== scope.expectedGeneration ||
        current.status !== scope.expectedStatus) throw conflict();
    const ensureScope = async (entry: MemberLifecycleEntry) => {
      try { await scope.assertCurrent(entry); } catch { throw conflict(); }
      if (this.#disposed || this.#members.get(name) !== entry) throw conflict();
    };
    await ensureScope(current);
    await assertTeamExecutionAllowed(this.#teamName,"revive",{name,sessionId:current.sessionId});
    await ensureScope(current);
    if (current.scopedReviveIntent || current.scopedReviveIntentInvalid || this.#revives.has(name)) throw uncertain();
    if (!current.sessionId) throw unavailable("成员没有已登记的可复活会话。");
    if (!isLifecyclePersisted()) throw unavailable("生命周期持久化未启用，无法安全复活。");
    if (current.circuitBroken && !resetCircuit) throw unavailable("成员已触发熔断，请明确重置熔断后复活。");

    if (current.status === "running" || current.status === "idle") {
      // A persisted idle/running row alone is not proof of a live host. Do
      // not launch another worker on missing/terminal/unknown lookup.
      let handle: MemberRunHandle | null;
      try { handle = await this.#host.get(current.sessionId); } catch { throw uncertain(); }
      await ensureScope(current);
      if (!handle || handle.sessionId !== current.sessionId || handle.settlementUnconfirmed ||
          (current.executionId && (current.executionId !== handle.executionId ||
            handle.teamName!==this.#teamName || handle.agentName!==name)) ||
          (handle.teamName !== undefined && handle.teamName !== this.#teamName) ||
          (handle.agentName !== undefined && handle.agentName !== name) ||
          (current.sessionFile && handle.sessionFile && current.sessionFile !== handle.sessionFile) ||
          !["queued", "running", "idle", "revived"].includes(handle.status)) throw uncertain();
      if (current.circuitBroken && resetCircuit) {
        const entry = await this.#apply(name, current.generation,
          previous => ({ ...previous, consecutiveFailures: 0, circuitBroken: false, lastError: undefined }),
          undefined, () => ensureScope(current));
        if (entry.generation !== current.generation + 1 || entry.sessionId !== current.sessionId) throw conflict();
        return entry;
      }
      return current;
    }

    // Pin the actual in-flight operation before any awaited mutation. Legacy
    // ensureLive still coalesces real in-flight revivals; a scoped caller
    // never joins an unchecked operation or restarts an ambiguous one.
    const promise = this.#performAdmittedRevive(name,current,resetCircuit,ensureScope);
    this.#revives.set(name, { promise });
    try { return await promise; }
    finally {
      if (this.#revives.get(name)?.promise === promise) this.#revives.delete(name);
    }
  }

  /** The legacy path has no client-supplied token, so pin the current
   * directory/roster identity and exact durable member row at admission.
   * A reusable name or an in-memory snapshot alone cannot authorize revive.
   */
  async #legacyReviveIdentity(name:string, entry:MemberLifecycleEntry):Promise<string> {
    const directory=getTeamDir(this.#teamName);
    const before=await lstat(directory);
    if(!before.isDirectory()||before.isSymbolicLink())throw Error();
    const config=JSON.parse(await readFile(join(directory,"config.json"),"utf8")) as Record<string,unknown>;
    if(!config||config.name!==this.#teamName||typeof config.createdAt!=="number"||
       !Number.isFinite(config.createdAt)||!Array.isArray(config.members)||
       (config.leadSessionId!==undefined&&typeof config.leadSessionId!=="string"))throw Error();
    const matches=config.members.filter(member=>member&&typeof member==="object"&&member.name===name);
    if(matches.length>1)throw Error();
    let memberIdentity:unknown;
    if(matches.length===1){
      const member=matches[0];
      if(typeof member.agentId!=="string"||!member.agentId||
         (member.sessionId!==undefined&&member.sessionId!==entry.sessionId))throw Error();
      memberIdentity=["config",member.agentId,member.joinedAt??null];
    }else{
      // Plan-only members still have exact plan/member IDs. No best-effort
      // fallback to a removed member merely because its lifecycle remains.
      const plan=JSON.parse(await readFile(join(directory,"plan.json"),"utf8")) as Record<string,unknown>;
      if(!plan||typeof plan.planId!=="string"||!plan.planId||typeof plan.incarnationId!=="string"||
         !Array.isArray(plan.members)||plan.state!=="running")throw Error();
      const launch=plan.launch as {memberIds?:Record<string,unknown>}|undefined;
      if(!launch?.memberIds||launch.memberIds[name]!==entry.sessionId)throw Error();
      const approved=plan.approvedSnapshot as {members?:unknown}|undefined;
      if(approved?.members!==undefined&&!Array.isArray(approved.members))throw Error();
      const ids=new Set<string>();
      for(const rows of [plan.members,Array.isArray(approved?.members)?approved.members:[]]){
        const candidates=rows.filter(member=>member&&typeof member==="object"&&member.name===name);
        if(candidates.length>1)throw Error();
        if(candidates.length===1){
          const id=candidates[0].id;
          if(typeof id!=="string"||!id)throw Error();
          ids.add(id);
        }
      }
      if(ids.size!==1)throw Error();
      memberIdentity=["plan",plan.planId,plan.incarnationId,[...ids][0]];
    }
    if(!Number.isSafeInteger(entry.generation)||entry.generation<1)throw Error();
    const durable=JSON.parse(await readFile(lifecyclePath(this.#teamName),"utf8")) as LifecycleFile;
    if((durable.version!==1&&durable.version!==undefined)||!durable.members||typeof durable.members!=="object"||
        Array.isArray(durable.members))throw Error();
    const row=durable.members[name];
    if(!row||row.name!==name||row.sessionId!==entry.sessionId||row.sessionFile!==entry.sessionFile||
      row.generation!==entry.generation||row.status!==entry.status||row.executionId!==entry.executionId||
      row.scopedReviveIntentInvalid!==entry.scopedReviveIntentInvalid||
      JSON.stringify(row.scopedReviveIntent??null)!==JSON.stringify(entry.scopedReviveIntent??null))throw Error();
    const after=await lstat(directory);
    if(!after.isDirectory()||after.isSymbolicLink()||after.dev!==before.dev||after.ino!==before.ino)throw Error();
    return JSON.stringify([before.dev,before.ino,config.name,config.createdAt,config.leadSessionId??null,memberIdentity]);
  }

  async #revive(name: string, snapshot: MemberLifecycleEntry, resetCircuit:boolean): Promise<MemberLifecycleEntry> {
    const conflict=()=>new ScopedReviveError("team_scope_changed", "团队或成员身份已变化，请刷新核对。");
    if(!snapshot.sessionId)throw new ScopedReviveError("revive_unavailable", `成员 "${name}" 没有可复活会话。`);
    if(!isLifecyclePersisted())throw new ScopedReviveError("revive_unavailable", "生命周期持久化未启用，无法安全复活。");
    if(snapshot.status!=="parked"&&snapshot.status!=="aborted")throw conflict();
    let identity:string;
    try{identity=await this.#legacyReviveIdentity(name,snapshot);}catch{throw conflict();}
    const ensureScope=async(entry:MemberLifecycleEntry)=>{
      try{
        if(this.#disposed||this.#loadFailed||this.#members.get(name)!==entry||
          await this.#legacyReviveIdentity(name,entry)!==identity||
          this.#members.get(name)!==entry||this.#disposed)throw Error();
      }catch{throw conflict();}
    };
    await ensureScope(snapshot);
    await assertTeamExecutionAllowed(this.#teamName,"revive",{name,sessionId:snapshot.sessionId});
    await ensureScope(snapshot);
    return this.#performAdmittedRevive(name,snapshot,resetCircuit,ensureScope);
  }

  /** Every actual revival shares the write-ahead intent and exact receipt
   * transition. A failed/foreign/unknown host response cannot return a
   * replacement member or erase the pending marker to allow automatic retry.
   */
  async #performAdmittedRevive(
    name:string,current:MemberLifecycleEntry,resetCircuit:boolean,ensureScope:(entry:MemberLifecycleEntry)=>Promise<void>,
  ):Promise<MemberLifecycleEntry>{
    const conflict=()=>new ScopedReviveError("team_scope_changed", "团队或成员身份已变化，请刷新核对。");
    const uncertain=()=>new ScopedReviveError("revive_outcome_uncertain", "复活回执未确认，请人工核对，未自动重试。");
    let admitted:MemberLifecycleEntry|undefined;
    try{
      if(!Number.isSafeInteger(current.generation+1)||current.generation<1)throw conflict();
      const intent:ScopedReviveIntent={id:randomUUID(),sessionId:current.sessionId!,admittedGeneration:current.generation+1};
      const staged=await this.#apply(name,current.generation,
        previous=>({...previous,scopedReviveIntent:intent}),
        previous=>previous===current,()=>ensureScope(current));
      if(staged.scopedReviveIntent?.id!==intent.id)throw conflict();
      admitted=staged;
      await ensureScope(staged);
      await assertTeamExecutionAllowed(this.#teamName,"revive",{name,sessionId:staged.sessionId});
      await ensureScope(staged);
      const handle=await this.#host.revive({
        sessionId:intent.sessionId,sessionFile:staged.sessionFile,teamName:this.#teamName,
        agentName:name,name,description:`复活成员 ${name}`,
      });
      if(!handle||handle.sessionId!==intent.sessionId||handle.settlementUnconfirmed||
        (handle.executionId!==undefined&&!validExecutionId(handle.executionId))||
        (staged.executionId&&(!handle.executionId||staged.executionId===handle.executionId))||
        (handle.teamName!==undefined&&handle.teamName!==this.#teamName)||
        (handle.agentName!==undefined&&handle.agentName!==name)||
        (staged.sessionFile&&handle.sessionFile&&staged.sessionFile!==handle.sessionFile)||
        !["queued","running","idle","revived"].includes(handle.status))throw uncertain();
      const entry=await this.#apply(name,staged.generation,previous=>({
        ...previous,sessionId:handle.sessionId,sessionFile:handle.sessionFile??previous.sessionFile,
        ...this.#newExecution(previous,handle.executionId),
        scopedReviveIntent:undefined,scopedReviveIntentInvalid:undefined,
        status:"idle",parkedAt:undefined,lastError:undefined,
        ...(resetCircuit?{consecutiveFailures:0,circuitBroken:false}:{}),
      }),previous=>previous===staged&&previous.scopedReviveIntent?.id===intent.id,()=>ensureScope(staged));
      if(entry.generation!==staged.generation+1||entry.sessionId!==handle.sessionId||
        entry.scopedReviveIntent||entry.status!=="idle")throw uncertain();
      this.#armIdleTimer(name,entry.generation);
      return entry;
    }catch(error){
      if(admitted)throw uncertain(); // durable admission: never clear/replay
      throw error;
    }
  }

  async onRunFinished(name: string, handle: MemberRunHandle, expectedGeneration?: number, assertCurrent?: () => Promise<void>): Promise<MemberLifecycleEntry | undefined> {
    if(handle.settlementUnconfirmed)return undefined;
    // The caller resolved a session in this lifecycle, but it can be replaced
    // while an async read is in flight. Apply only at the observed generation.
    let applied = false;
    const threshold = getCircuitBreakerThreshold();
    const entry = await this.#apply(name, expectedGeneration, (current) => {
      applied = true;
      this.#clearTimer(name);
      const identity = {
        sessionId: handle.sessionId || current.sessionId,
        sessionFile: handle.sessionFile ?? current.sessionFile,
        ...(current.executionId && current.executionId === handle.executionId &&
            ["completed", "failed", "aborted"].includes(handle.status) ? {
          completionReceipt: {
            executionId: current.executionId,
            status: handle.status as MemberCompletionReceipt["status"],
            generation: current.generation + 1,
            observedAt: Date.now(),
            ...(handle.result !== undefined ? { resultSha256: completionDigest(handle.result) } : {}),
            ...(handle.error !== undefined ? { errorSha256: completionDigest(handle.error) } : {}),
          },
        } : {}),
      };
      if (handle.status === "completed") return {
        ...current, ...identity, status: "idle", lastError: undefined,
        consecutiveFailures: 0, circuitBroken: false,
      };
      if (handle.status === "failed") {
        const failures = (current.consecutiveFailures ?? 0) + 1;
        const tripped = threshold > 0 && failures >= threshold;
        return {
          ...current, ...identity, status: tripped ? "parked" : "idle",
          ...(tripped ? { parkedAt: Date.now(), circuitBroken: true } : {}),
          consecutiveFailures: failures,
          ...(handle.error ? { lastError: handle.error } : {}),
        };
      }
      return {
        ...current, ...(handle.status === "aborted" ? identity : {}),
        status: "idle", ...(handle.status === "aborted" && handle.error ? { lastError: handle.error } : {}),
      };
    }, (current) => {
      if (current.completionEvidenceInvalid) return false;
      if (expectedGeneration === undefined && !current.executionId) return true; // legacy direct caller
      return !this.#disposed && !this.#seenFinishHandles.has(handle) &&
        (!current.executionId || (current.executionId === handle.executionId && !current.completionReceipt)) &&
        current.sessionId === handle.sessionId &&
        current.status !== "aborted" &&
        !(current.sessionFile && handle.sessionFile && current.sessionFile !== handle.sessionFile) &&
        ["completed", "failed", "aborted"].includes(handle.status);
    },assertCurrent);
    if (!applied) return undefined;
    if (expectedGeneration !== undefined) this.#seenFinishHandles.add(handle);
    if (handle.status === "completed" || !["failed","aborted"].includes(handle.status)) {
      this.#armIdleTimer(name, entry.generation);
    }
    return entry;
  }

  onDispose(listener: () => void): () => void {
    if (this.#disposed) {
      listener();
      return () => {};
    }
    this.#disposeListeners.add(listener);
    return () => this.#disposeListeners.delete(listener);
  }

  dispose(): void {
    this.#disposed = true;
    for (const listener of this.#disposeListeners) {
      try { listener(); } catch { /* One failed host unsubscribe cannot prevent teardown. */ }
    }
    this.#disposeListeners.clear();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#revives.clear();
  }
}

// ---------------------------------------------------------------------------
// 进程级实例管理（A1 读写分离 + A5 导出 dropLifecycle）
// ---------------------------------------------------------------------------

const LIFECYCLE_GLOBAL_KEY = "__piTeamLifecycles";

function lifecycleRegistry(): Map<string, TeamLifecycle> {
  const store = globalThis as Record<string, unknown>;
  if (!(store[LIFECYCLE_GLOBAL_KEY] instanceof Map)) {
    store[LIFECYCLE_GLOBAL_KEY] = new Map<string, TeamLifecycle>();
  }
  return store[LIFECYCLE_GLOBAL_KEY] as Map<string, TeamLifecycle>;
}

/** A1: 只读探测，绝不创建实例。 */
export function hasLifecycle(teamName: string): boolean {
  const registry = (globalThis as Record<string, unknown>)[LIFECYCLE_GLOBAL_KEY];
  return registry instanceof Map && registry.has(teamName);
}

/** A1: 只读获取已有实例，绝不创建实例。 */
export function peekLifecycle(teamName: string): TeamLifecycle | undefined {
  const registry = (globalThis as Record<string, unknown>)[LIFECYCLE_GLOBAL_KEY];
  if (!(registry instanceof Map)) return undefined;
  return registry.get(teamName) as TeamLifecycle | undefined;
}

export function getLifecycle(teamName: string, host: TeamHost): TeamLifecycle {
  const registry = lifecycleRegistry();
  const existing = registry.get(teamName);
  if (existing) return existing;
  const created = new TeamLifecycle(teamName, host);
  registry.set(teamName, created);
  return created;
}

/** A5: 导出清理函数，返回是否命中并移除。 */
export function dropLifecycle(teamName: string): boolean {
  const registry = lifecycleRegistry();
  const existing = registry.get(teamName);
  if (!existing) return false;
  try {
    existing.dispose();
  } catch {
    // dispose 失败不阻止删键
  }
  return registry.delete(teamName);
}
