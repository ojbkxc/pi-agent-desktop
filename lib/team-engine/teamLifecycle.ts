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
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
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
      const raw = await readFile(lifecyclePath(this.#teamName), "utf-8");
      const parsed = JSON.parse(raw) as Partial<LifecycleFile>;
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
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        this.#members.clear();
        this.#loadFailed = true;
        if (process.env.PI_TEAM_DEBUG) console.error("[team-engine:lifecycle] 读取失败");
      }
    }
  }

  async hasReadFailure(): Promise<boolean> {
    await this.#ensureLoaded();
    return this.#loadFailed;
  }

  async #persist(name: string, next: MemberLifecycleEntry, beforeRename?: () => Promise<void>): Promise<void> {
    if (!isLifecyclePersisted()) return;
    const file: LifecycleFile = { version: 1, members: { ...Object.fromEntries(this.#members), [name]: next } };
    // Scoped callers require the already-existing directory. Never recreate
    // a team that disappeared while we were preparing its snapshot.
    if (!beforeRename) await mkdir(getTeamDir(this.#teamName), { recursive: true });
    await writeAtomic(lifecyclePath(this.#teamName), JSON.stringify(file, null, 2), beforeRename);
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

  async adopt(name: string, info: { sessionId?: string; sessionFile?: string; executionId?: string }): Promise<MemberLifecycleEntry> {
    const entry = await this.#apply(name, undefined, (current) => ({
      ...current,
      sessionId: info.sessionId ?? current.sessionId,
      sessionFile: info.sessionFile ?? current.sessionFile,
      ...this.#newExecution(current, info.executionId),
      scopedReviveIntent: undefined,
      scopedReviveIntentInvalid: undefined,
      status: "idle",
      parkedAt: undefined,
      lastError: undefined,
      consecutiveFailures: 0,
      circuitBroken: false,
    }));
    this.#armIdleTimer(name, entry.generation);
    return entry;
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
          await this.#apply(name, undefined, (current) => ({ ...current, lastError: msg }));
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
    } = {},
  ): Promise<ReleaseResult> {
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
    let current = this.#members.get(name);
    if (!current) throw new Error(`成员 "${name}" 未登记到生命周期中。`);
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
      current = await this.resetCircuitBreaker(name);
    }
    if (current.status === "running" || current.status === "idle") {
      this.#armIdleTimer(name, current.generation);
      return current;
    }
    const inflight = this.#revives.get(name);
    if (inflight) return inflight.promise;
    const promise = this.#revive(name, current);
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
          (current.executionId && handle.executionId && current.executionId !== handle.executionId) ||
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
    const promise = (async () => {
      let admitted: MemberLifecycleEntry | undefined;
      try {
        const intent: ScopedReviveIntent = {
          id: randomUUID(), sessionId: current.sessionId!, admittedGeneration: current.generation + 1,
        };
        const staged = await this.#apply(name, current.generation,
          previous => ({ ...previous, scopedReviveIntent: intent }),
          previous => previous === current, () => ensureScope(current));
        if (staged.scopedReviveIntent?.id !== intent.id) throw conflict();
        admitted = staged;
        await ensureScope(staged);
        await assertTeamExecutionAllowed(this.#teamName,"revive",{name,sessionId:staged.sessionId});
        await ensureScope(staged);
        const handle = await this.#host.revive({
          sessionId: scope.expectedSessionId, sessionFile: staged.sessionFile,
          teamName: this.#teamName, agentName: name, name, description: `复活成员 ${name}`,
        });
        // A scoped resume must demonstrably address the original session.
        // Missing/foreign IDs, ambiguous result and terminal projections are
        // not successful revival receipts.
        if (!handle || !handle.sessionId || handle.sessionId !== scope.expectedSessionId ||
            handle.settlementUnconfirmed ||
            (staged.executionId && handle.executionId && staged.executionId === handle.executionId) ||
            (handle.teamName !== undefined && handle.teamName !== this.#teamName) ||
            (handle.agentName !== undefined && handle.agentName !== name) ||
            (staged.sessionFile && handle.sessionFile && staged.sessionFile !== handle.sessionFile) ||
            !["queued", "running", "idle", "revived"].includes(handle.status)) throw uncertain();
        const entry = await this.#apply(name, staged.generation, previous => ({
          ...previous,
          sessionId: handle.sessionId,
          sessionFile: handle.sessionFile ?? previous.sessionFile,
          ...this.#newExecution(previous, handle.executionId),
          scopedReviveIntent: undefined,
          scopedReviveIntentInvalid: undefined,
          status: "idle", parkedAt: undefined, lastError: undefined,
          ...(resetCircuit ? { consecutiveFailures: 0, circuitBroken: false } : {}),
        }), previous => previous === staged && previous.scopedReviveIntent?.id === intent.id,
        () => ensureScope(staged));
        if (entry.generation !== staged.generation + 1 || entry.sessionId !== handle.sessionId ||
            entry.scopedReviveIntent || entry.status !== "idle") throw uncertain();
        this.#armIdleTimer(name, entry.generation);
        return entry;
      } catch (error) {
        if (admitted) throw uncertain(); // durable intent: never silently clear/replay
        throw error;
      }
    })();
    this.#revives.set(name, { promise });
    try { return await promise; }
    finally {
      if (this.#revives.get(name)?.promise === promise) this.#revives.delete(name);
    }
  }

  async #revive(name: string, snapshot: MemberLifecycleEntry): Promise<MemberLifecycleEntry> {
    if (!snapshot.sessionId) {
      throw new Error(
        `成员 "${name}" 处于 ${snapshot.status} 但没有可复活的会话（sessionId 缺失）；请在邮箱里留言，等它的会话恢复后自行 drain。`,
      );
    }
    let handle: MemberRunHandle;
    try {
      await assertTeamExecutionAllowed(this.#teamName,"revive",{name,sessionId:snapshot.sessionId});
      if(this.#members.get(name)!==snapshot)throw new Error("成员生命周期发生变化，未发出复活。");
      handle = await this.#host.revive({
        sessionId: snapshot.sessionId,
        teamName: this.#teamName,
        agentName: name,
        sessionFile: snapshot.sessionFile,
        name,
        description: `复活成员 ${name}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.#apply(name, undefined, (current) => ({ ...current, lastError: message }));
      throw new Error(`复活成员 "${name}" 失败：${message}`);
    }
    const entry = await this.#apply(name, snapshot.generation, (current) => ({
      ...current,
      sessionId: handle.sessionId || current.sessionId,
      sessionFile: handle.sessionFile ?? current.sessionFile,
      ...this.#newExecution(current, handle.executionId),
      scopedReviveIntent: undefined,
      scopedReviveIntentInvalid: undefined,
      status: "idle",
      parkedAt: undefined,
      lastError: undefined,
    }));
    this.#armIdleTimer(name, entry.generation);
    return entry;
  }

  async onRunFinished(name: string, handle: MemberRunHandle, expectedGeneration?: number): Promise<MemberLifecycleEntry | undefined> {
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
    });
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
