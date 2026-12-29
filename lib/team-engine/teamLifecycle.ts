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
import { randomUUID } from "node:crypto";
import { getTeamDir } from "./teamHelpers";
import { getCircuitBreakerThreshold, getIdleTtlMs, isLifecyclePersisted } from "./constants";
import type { MemberRunHandle, TeamHost } from "./teamHost";

export type MemberLifecycleStatus = "idle" | "running" | "parked" | "aborted";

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

async function writeAtomic(path: string, content: string): Promise<void> {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    for (let attempt = 0; ; attempt += 1) {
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
  #loaded = false;

  constructor(teamName: string, host: TeamHost) {
    this.#teamName = teamName;
    this.#host = host;
  }

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!isLifecyclePersisted()) return;
    try {
      const raw = await readFile(lifecyclePath(this.#teamName), "utf-8");
      const parsed = JSON.parse(raw) as Partial<LifecycleFile>;
      if (parsed && parsed.members && typeof parsed.members === "object") {
        for (const [name, entry] of Object.entries(parsed.members)) {
          if (entry && typeof entry === "object") {
            const partial = entry as Partial<MemberLifecycleEntry>;
            this.#members.set(name, {
              name: partial.name ?? name,
              status: partial.status ?? "idle",
              generation: partial.generation ?? 0,
              updatedAt: partial.updatedAt ?? 0,
              ...(partial.sessionId ? { sessionId: partial.sessionId } : {}),
              ...(partial.sessionFile ? { sessionFile: partial.sessionFile } : {}),
              ...(partial.parkedAt ? { parkedAt: partial.parkedAt } : {}),
              ...(partial.lastError ? { lastError: partial.lastError } : {}),
              ...(typeof partial.consecutiveFailures === "number"
                ? { consecutiveFailures: partial.consecutiveFailures }
                : {}),
              ...(partial.circuitBroken === true ? { circuitBroken: true } : {}),
            });
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        if (process.env.PI_TEAM_DEBUG) console.error(`[team-engine:lifecycle] 读取失败: ${error}`);
      }
    }
  }

  async #persist(): Promise<void> {
    if (!isLifecyclePersisted()) return;
    const file: LifecycleFile = { version: 1, members: Object.fromEntries(this.#members) };
    await mkdir(getTeamDir(this.#teamName), { recursive: true });
    await writeAtomic(lifecyclePath(this.#teamName), JSON.stringify(file, null, 2));
  }

  async get(name: string): Promise<MemberLifecycleEntry | undefined> {
    await this.#ensureLoaded();
    return this.#members.get(name);
  }

  async list(): Promise<MemberLifecycleEntry[]> {
    await this.#ensureLoaded();
    return [...this.#members.values()];
  }

  async #apply(
    name: string,
    expected: number | undefined,
    mutate: (entry: MemberLifecycleEntry) => MemberLifecycleEntry,
    shouldApply?: (entry: MemberLifecycleEntry) => boolean,
  ): Promise<MemberLifecycleEntry> {
    await this.#ensureLoaded();
    const current: MemberLifecycleEntry =
      this.#members.get(name) ?? { name, status: "idle", generation: 0, updatedAt: 0 };
    if (expected !== undefined && current.generation !== expected) return current;
    if (shouldApply && !shouldApply(current)) return current;
    const next = mutate(current);
    next.generation = current.generation + 1;
    next.updatedAt = Date.now();
    this.#members.set(name, next);
    await this.#persist();
    return next;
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
        if (entry.status === "idle") this.#armIdleTimer(name, entry.generation);
      });
    }, ttl);
    timer.unref?.();
    this.#timers.set(name, timer);
  }

  async adopt(name: string, info: { sessionId?: string; sessionFile?: string }): Promise<MemberLifecycleEntry> {
    const entry = await this.#apply(name, undefined, (current) => ({
      ...current,
      sessionId: info.sessionId ?? current.sessionId,
      sessionFile: info.sessionFile ?? current.sessionFile,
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
    options: { tombstone?: boolean; strictStop?: boolean } = {},
  ): Promise<ReleaseResult> {
    this.#clearTimer(name);
    await this.#ensureLoaded();
    const current = this.#members.get(name);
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
    const entry = await this.#apply(name, undefined, (prev) => ({
      ...prev,
      status: options.tombstone ? "aborted" : "parked",
      parkedAt: Date.now(),
      ...(stopError ? { lastError: stopError } : {}),
    }));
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
    options: { resetCircuit?: boolean } = {},
  ): Promise<MemberLifecycleEntry> {
    await this.#ensureLoaded();
    let current = this.#members.get(name);
    if (!current) throw new Error(`成员 "${name}" 未登记到生命周期中。`);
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

  async #revive(name: string, snapshot: MemberLifecycleEntry): Promise<MemberLifecycleEntry> {
    if (!snapshot.sessionId) {
      throw new Error(
        `成员 "${name}" 处于 ${snapshot.status} 但没有可复活的会话（sessionId 缺失）；请在邮箱里留言，等它的会话恢复后自行 drain。`,
      );
    }
    let handle: MemberRunHandle;
    try {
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
      if (expectedGeneration !== undefined) this.#seenFinishHandles.add(handle);
      this.#clearTimer(name);
      const identity = {
        sessionId: handle.sessionId || current.sessionId,
        sessionFile: handle.sessionFile ?? current.sessionFile,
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
    }, expectedGeneration === undefined ? undefined : (current) =>
      !this.#disposed && !this.#seenFinishHandles.has(handle) &&
      current.sessionId === handle.sessionId &&
      current.status !== "aborted" &&
      !(current.sessionFile && handle.sessionFile && current.sessionFile !== handle.sessionFile) &&
      ["completed", "failed", "aborted"].includes(handle.status),
    );
    if (!applied) return undefined;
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
