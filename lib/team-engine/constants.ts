import { join } from "node:path";
import { getPiWebSettingsPath, readStored } from "../artifact-settings";
import { userHome } from "../user-home";

export const TEAM_LEAD_NAME = "team-lead";

/**
 * Base directory for all team data: ~/.pi/agent/teams/
 * 可用 PI_TEAM_DIR 覆盖（测试或多环境隔离时使用）。
 * 必须经由 userHome() 解析，避开 Next NFT 构建期折叠 os.homedir()。
 */
export function getTeamsDir(): string {
  return process.env.PI_TEAM_DIR || join(userHome(), ".pi", "agent", "teams");
}

export const TEAMMATE_COMMAND_ENV_VAR = "PI_TEAMMATE_COMMAND";
export const TEAMMATE_COLOR_ENV_VAR = "PI_AGENT_COLOR";
export const PLAN_MODE_REQUIRED_ENV_VAR = "PI_PLAN_MODE_REQUIRED";
export const TEAM_NAME_ENV_VAR = "PI_TEAM_NAME";
export const AGENT_NAME_ENV_VAR = "PI_AGENT_NAME";
export const AGENT_ID_ENV_VAR = "PI_AGENT_ID";

/** 宿主桥的进程级注册键。 */
export const TEAM_HOST_GLOBAL_KEY = "__piTeamHost";

/** 同一 recipient 的静默窗口（毫秒），窗口内消息合并成一次 dispatch。 */
export const DISPATCH_QUIET_WINDOW_MS = 2_000;
/** 防抖兜底上限（毫秒）。 */
export const DISPATCH_MAX_WAIT_MS = 10_000;

export function getDispatchQuietWindowMs(): number {
  const raw = process.env.PI_TEAM_DISPATCH_QUIET_MS;
  const parsed = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : DISPATCH_QUIET_WINDOW_MS;
}

export function getDispatchMaxWaitMs(): number {
  const raw = process.env.PI_TEAM_DISPATCH_MAX_MS;
  const parsed = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(parsed) ? parsed : DISPATCH_MAX_WAIT_MS;
}

export const MAILBOX_CAP = 200;

/** 单个收件人允许堆积的未读消息数（PI_TEAM_MAX_UNREAD=0 关闭）。 */
export const DEFAULT_MAX_UNREAD = 8;

export function getMaxUnread(): number {
  const raw = process.env.PI_TEAM_MAX_UNREAD;
  if (raw === undefined) return DEFAULT_MAX_UNREAD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.floor(parsed);
}

/** 连续失败熔断阈值（默认 3，<=0 关闭熔断）。 */
export const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3;

export function getCircuitBreakerThreshold(): number {
  const raw = process.env.PI_TEAM_CIRCUIT_BREAKER_THRESHOLD;
  if (raw === undefined) return DEFAULT_CIRCUIT_BREAKER_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_CIRCUIT_BREAKER_THRESHOLD;
  if (parsed <= 0) return 0;
  return Math.floor(parsed);
}

/**
 * 并发上限（与桌面设置单一真相源对齐：16 / 64，0 或负数表示不限）。
 * 优先级：env > pi-web/settings.json 的 teamQuota > 默认值。
 */
export const DEFAULT_MAX_MEMBERS_PER_TEAM = 16;
export const DEFAULT_MAX_GLOBAL_WORKERS = 64;

function limitFromEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return undefined;
  if (parsed <= 0) return 0;
  return Math.floor(parsed);
}

function readDesktopQuotaSection(): { perTeamLimit?: number; globalLimit?: number } {
  try {
    const stored = readStored(getPiWebSettingsPath());
    const raw = stored.teamQuota;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const out: { perTeamLimit?: number; globalLimit?: number } = {};
    if (typeof record.perTeamLimit === "number" && Number.isInteger(record.perTeamLimit) && record.perTeamLimit >= 0) {
      out.perTeamLimit = record.perTeamLimit;
    }
    if (typeof record.globalLimit === "number" && Number.isInteger(record.globalLimit) && record.globalLimit >= 0) {
      out.globalLimit = record.globalLimit;
    }
    return out;
  } catch {
    return {};
  }
}

/** 每团队活跃 worker 上限（0 表示不限）。 */
export function getMaxMembersPerTeam(): number {
  const fromEnv = limitFromEnv(process.env.PI_TEAM_MAX_MEMBERS);
  if (fromEnv !== undefined) return fromEnv;
  const fromSettings = readDesktopQuotaSection().perTeamLimit;
  if (fromSettings !== undefined) return fromSettings;
  return DEFAULT_MAX_MEMBERS_PER_TEAM;
}

/** 全局活跃 worker 上限（0 表示不限）。 */
export function getMaxGlobalWorkers(): number {
  const fromEnv =
    limitFromEnv(process.env.PI_TEAM_MAX_GLOBAL_WORKERS)
    ?? limitFromEnv(process.env.PI_TEAM_MAX_WORKERS);
  if (fromEnv !== undefined) return fromEnv;
  const fromSettings = readDesktopQuotaSection().globalLimit;
  if (fromSettings !== undefined) return fromSettings;
  return DEFAULT_MAX_GLOBAL_WORKERS;
}

export type TeamLimitKind = "per-team" | "global";
export const TEAM_LIMIT_PREFIX = "LIMIT_EXCEEDED";

/** 人类优先槽：人的直发消息跳过静默合并窗口立即派发。 */
export function isHumanPriorityEnabled(): boolean {
  const raw = process.env.PI_TEAM_HUMAN_PRIORITY;
  return raw !== "0" && raw !== "false";
}

export const HUMAN_SENDER_NAME = "human";

/** 成员空闲多久后进入 parked（挂起）。<= 0 关闭自动挂起。默认 2 分钟。 */
export const DEFAULT_IDLE_TTL_MS = 120_000;

export function getIdleTtlMs(): number {
  const raw = process.env.PI_TEAM_IDLE_TTL_MS;
  if (raw === undefined) return DEFAULT_IDLE_TTL_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : DEFAULT_IDLE_TTL_MS;
}

export function getAgentToolName(): string {
  return process.env.PI_TEAM_AGENT_TOOL || "Agent";
}

export function isLifecyclePersisted(): boolean {
  return process.env.PI_TEAM_PERSIST_LIFECYCLE !== "0";
}
