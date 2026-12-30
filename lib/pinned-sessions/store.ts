/**
 * 常驻会话（pin）的**读写**与**liveness 注册**。
 *
 * 两件事在这里合并：
 * 1. `pinned-sessions.json` 的读写（原子写，0600）；
 * 2. 让被 pin 的会话真正「常驻」—— 给它注册一个恒真的
 *    `registerSessionLivenessProvider`。两条驱逐路径
 *    （`resetIdleTimer` / `idleCapCandidate`）都看它。
 *
 * 关键纪律：**每次会话启动/重启恢复都要重新注册**。provider 只活在本进程的
 * globalThis registry 里（`lib/session-liveness.ts`），进程重启后旧 provider 就没了；
 * 若不在会话重建时补注册，pin 会在重启后静默失效。调用点在 rpc-manager 的会话启动处。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultAgentDir } from "../agent-dir";
import { writePrivateFileAtomicSync } from "../atomic-file";
import { registerSessionLivenessProvider } from "../session-liveness";
import {
  PINNED_SESSIONS_FILE_NAME,
  asPinnedSessionsFile,
  emptyPinnedSessions,
  findPin,
  removePin,
  upsertPin,
  type PinnedSession,
  type PinnedSessionsFile,
  type SessionRole,
} from "./types";

export function pinnedSessionsFilePath(agentDir = defaultAgentDir()): string {
  return join(agentDir, "pi-web", PINNED_SESSIONS_FILE_NAME);
}

export function readPinnedSessions(agentDir = defaultAgentDir()): PinnedSessionsFile {
  const filePath = pinnedSessionsFilePath(agentDir);
  if (!existsSync(filePath)) return emptyPinnedSessions();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(`Invalid ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return asPinnedSessionsFile(parsed, filePath);
}

export function writePinnedSessions(file: PinnedSessionsFile, agentDir = defaultAgentDir()): void {
  const filePath = pinnedSessionsFilePath(agentDir);
  mkdirSync(dirname(filePath), { recursive: true });
  writePrivateFileAtomicSync(filePath, JSON.stringify(file, null, 2));
}

export function pinSession(sessionId: string, role: SessionRole, note?: string, agentDir = defaultAgentDir()): PinnedSession {
  const now = new Date().toISOString();
  const next = upsertPin(readPinnedSessions(agentDir), sessionId, role, note, now);
  writePinnedSessions(next, agentDir);
  ensurePinnedRegistrations(agentDir);
  return findPin(next, sessionId)!;
}

export function unpinSession(sessionId: string, agentDir = defaultAgentDir()): void {
  const file = readPinnedSessions(agentDir);
  // An absent pin is already removed. Preserve the original bytes (and don't
  // manufacture an empty settings file), but still reconcile stale providers.
  if (findPin(file, sessionId)) writePinnedSessions(removePin(file, sessionId), agentDir);
  ensurePinnedRegistrations(agentDir);
}

/**
 * 已注册的 provider 释放句柄（按 sessionId）。放在 globalThis 上：
 * 热重载会重建模块作用域，模块级 Map 会丢句柄，导致「取消 pin 后仍被钉住」。
 */
declare global {
  var __piPinnedSessionReleases: Map<string, () => void> | undefined;
}

function releases(): Map<string, () => void> {
  if (!globalThis.__piPinnedSessionReleases) globalThis.__piPinnedSessionReleases = new Map();
  return globalThis.__piPinnedSessionReleases;
}

/**
 * 名单读取失败的原因（null = 健康）。放 globalThis：instrumentation 与扩展可能
 * 落在不同的模块实例上，模块级变量会让两边看到不同的状态。
 */
declare global {
  var __piPinnedRegistryError: string | null | undefined;
}

function noteRegistryError(message: string | null): void {
  globalThis.__piPinnedRegistryError = message;
}

/** 本进程最近一次对齐 pin 注册表的结果；`error` 非空表示名单读不出来、pin 未生效。 */
export function getPinnedRegistryHealth(): { error: string | null } {
  return { error: globalThis.__piPinnedRegistryError ?? null };
}

/**
 * 按磁盘上的名单，把本进程的 provider 注册表对齐到一致状态：
 * 名单里有的注册（已注册则跳过），名单里没有的释放。
 *
 * 幂等，可在每次会话启动时调用；开销是一次文件读 + 几次 Map 查找。
 */
export function ensurePinnedRegistrations(agentDir = defaultAgentDir()): { pinned: string[]; released: string[] } {
  let file: PinnedSessionsFile;
  try {
    file = readPinnedSessions(agentDir);
  } catch (error) {
    // 读不出来就不动注册表：宁可留着已注册的（会话多活一会儿），也不要误释放。
    //
    // 但**不能只是静默**：名单坏掉 + 进程重启 = 一个 provider 都注册不上，
    // pin 会完全失效（不是「少个提示」，是常驻真的没了）。这里记一条健康状态，
    // 让 `GET /api/pinned-sessions` 与设置页能把它显示出来，而不是让用户
    // 发现「明明 pin 了却还是被卸载」时无从排查。
    const message = error instanceof Error ? error.message : String(error);
    noteRegistryError(message);
    console.error("[pi-web] 读取常驻会话名单失败（pin 可能未生效）:", message);
    return { pinned: [], released: [] };
  }
  noteRegistryError(null);
  const wanted = new Set(file.sessions.map((session) => session.sessionId));
  const released: string[] = [];
  for (const [sessionId, release] of [...releases()]) {
    if (wanted.has(sessionId)) continue;
    release();
    releases().delete(sessionId);
    released.push(sessionId);
  }
  const pinned: string[] = [];
  for (const sessionId of wanted) {
    if (releases().has(sessionId)) {
      pinned.push(sessionId);
      continue;
    }
    const release = registerSessionLivenessProvider({
      name: `pi-web-pinned:${sessionId}`,
      sessionId,
      isActive: () => true,
    });
    releases().set(sessionId, release);
    pinned.push(sessionId);
  }
  return { pinned, released };
}

/** 本进程里该会话是否已被 pin 注册（UI 与路由判定用）。 */
export function isPinnedSessionRegistered(sessionId: string): boolean {
  return releases().has(sessionId);
}

/** 注销全部 pin 注册（测试/关闭用）。 */
export function releaseAllPinnedRegistrations(): void {
  for (const release of releases().values()) release();
  releases().clear();
}

/** 该会话是否被 pin（读盘；供路由与扩展判定）。读失败按「否」处理。 */
export function isSessionPinned(sessionId: string, agentDir = defaultAgentDir()): boolean {
  try {
    return Boolean(findPin(readPinnedSessions(agentDir), sessionId));
  } catch {
    return false;
  }
}