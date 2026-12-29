/**
 * config.json ∪ plan.json 的合并名册（服务端专用，纯 node:fs/promises）。
 *
 * 为什么存在：config.json 只在 `team_create` 时写一次；`team_plan launch` 派发成员只做
 * lifecycle.adopt、**从不写 config.json**（pi-team 上游行为，见
 * docs/agents/agent-teams-upstream-defects.md B2）——于是「只在 plan 里」的成员在
 * stop/reclaim（agent-teams-team-actions）、ended 判定（agent-teams-team-usage）、
 * 全局配额（agent-teams-swimlane-store）三处按 config 遍历时会整层漏掉。工作台投影
 * buildRoster（agent-teams-swimlane.ts:482-487）早已做 config+plan 合并，本模块把同一
 * 口径下沉到磁盘读取层，保证三处与泳道名册一致。
 *
 * 合并裁决（与 buildRoster 逐条对齐）：
 * - 同名成员以 **config 为准**（config 是身份权威）；plan 只补「config 里没有的同名成员」；
 * - plan 独有成员追加在后，agentId 取 plan 成员 id（plan 与 config 是两套 id 命名空间，
 *   无 id 时回退成员名，同 buildRoster）；
 * - config.json 缺失/不可解析 ⇒ null（调用方按「团队不存在/不可读」处理，不静默当空名册）；
 * - plan.json 缺失/损坏 ⇒ 按「无 plan」处理（团队可能在计划功能出现前就存在；pi-team
 *   原子替换期间的短暂解析失败不应让只读历史和旧恢复流程整体失败）。配额必须使用严格读取。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** 合并名册的一名成员（与 team-actions / team-usage / swimlane-store 的名册字段同形）。 */
export interface RosterMember {
  agentId: string;
  name: string;
  sessionId?: string;
  /** 该成员当前生效的运行时（config.json 顶层 providerId / model / effortLevel）。 */
  runtime?: { providerId?: string; modelId?: string; effortLevel?: string };
}

/** plan.json 成员（只取合并需要的字段）。 */
export interface PlanRosterMember {
  /** plan 成员 id（plan 的 id 命名空间）；无 id 时回退成员名。 */
  agentId: string;
  name: string;
  /** plan.runtime（providerId / modelId / effortLevel）。 */
  runtime?: { providerId?: string; modelId?: string; effortLevel?: string };
}

/**
 * 纯合并：config 名册在前（以 config 为准），plan 独有成员按序追加（按 name 去重，
 * 与 buildRoster 的裁决一致）。导出以便单测与三处调用点复用同一口径。
 *
 * 规模口径（团队几十个成员时不能变形）：
 * - **O(n)**：去重靠一个 Set 查表 + 一次 push，不做 `some/includes` 的嵌套扫描；
 * - **不截断**：没有 slice/limit/break，成员表多长就合多长（历史上「派出去的成员
 *   名册里看不见」就是漏合并，而不是数量多——这里宁可长也不能吞）。
 */
export function mergeRosterMembers(
  configMembers: readonly RosterMember[],
  planMembers: readonly PlanRosterMember[],
): RosterMember[] {
  const seen = new Set<string>();
  const merged: RosterMember[] = [];
  for (const member of configMembers) {
    // config 里同名的重复条目（手工改过 config）只留第一条：身份以 config 为准。
    if (member.name && seen.has(member.name)) continue;
    if (member.name) seen.add(member.name);
    merged.push(member);
  }
  for (const planMember of planMembers) {
    if (!planMember.name || seen.has(planMember.name)) continue;
    seen.add(planMember.name);
    merged.push({
      agentId: planMember.agentId,
      name: planMember.name,
      ...(planMember.runtime ? { runtime: planMember.runtime } : {}),
    });
  }
  return merged;
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * plan.json 里**确定还没派发**的状态：这些成员不占全局名额。
 *
 * 为什么要有这条（团队计数审计 P0-2）：`readPlanRosterMembers` 原本不看 `state`，于是一份
 * 还没批准、甚至已经取消的计划里的成员照样被算成「活跃」，再叠加「停掉的名册条目永久
 * 保留」（`release(tombstone:false)` 刻意如此），全局数字只涨不降——用户看到的
 * 「活跃成员 34 / 上限 32」就是这么来的。
 *
 * 只排除**明确列举**的三种，其余一律照旧计入：字段缺失、老格式、上游新增状态都不猜——
 * 少算一个真在跑的成员会让配额超卖（这正是要防的），多算一个未派发的只是回到旧行为。
 */
const UNDISPATCHED_PLAN_STATES: ReadonlySet<string> = new Set([
  "draft",
  "review_pending",
  "cancelled",
]);

/** Unknown evidence must not be presented as available capacity. */
export class RosterEvidenceError extends Error {
  constructor() {
    super("Team roster evidence is unavailable; check config/plan records before adding members.");
    this.name = "RosterEvidenceError";
  }
}

/** Strict read is required for capacity decisions; legacy display/recovery callers
 * may still use the best-effort projection. Missing plan alone is valid. */
export async function readPlanRosterMembers(teamDir: string, strict = false): Promise<PlanRosterMember[]> {
  let plan: { members?: unknown; state?: unknown; approvedSnapshot?: unknown } | null;
  if (strict) {
    try {
      plan = JSON.parse(await readFile(join(teamDir, "plan.json"), "utf8"));
      if (!plan || !Array.isArray(plan.members)) throw new RosterEvidenceError();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new RosterEvidenceError();
    }
  } else {
    plan = await readJson(join(teamDir, "plan.json"));
  }
  const raw = plan?.members;
  if (!Array.isArray(raw)) return [];
  // 已批准的计划即使 state 还没流转（`approvedSnapshot` 已落盘）也要算：
  // lead 随时会开始 spawn，把它们排除就是在给超卖开门。
  const state = typeof plan?.state === "string" ? plan.state : "";
  if (!plan?.approvedSnapshot && UNDISPATCHED_PLAN_STATES.has(state)) return [];
  const members: PlanRosterMember[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      if (strict) throw new RosterEvidenceError();
      continue;
    }
    const record = item as Record<string, unknown>;
    const rawName = typeof record.name === "string" ? record.name : "";
    const rawId = typeof record.id === "string" && record.id ? record.id : "";
    // 缺 name 用 id 兜底、缺 id 用 name 兜底：只有两者都空才丢——单边缺失的成员
    // 若直接跳过，会在配额/停止/ended 三处整层隐身（「派出去的成员不见」类故障）。
    const name = rawName || rawId;
    if (!name) {
      if (strict) throw new RosterEvidenceError();
      continue;
    }
    const id = rawId || rawName;
    const runtimeRaw = record.runtime;
    const runtime = runtimeRaw && typeof runtimeRaw === "object" ? runtimeRaw as Record<string, unknown> : null;
    const runtimeMember: PlanRosterMember = { agentId: id, name };
    if (runtime) {
      if (typeof runtime.providerId === "string" && runtime.providerId) runtimeMember.runtime = { providerId: runtime.providerId };
      if (typeof runtime.modelId === "string" && runtime.modelId) {
        runtimeMember.runtime = { ...(runtimeMember.runtime ?? {}), modelId: runtime.modelId };
      }
      if (typeof runtime.effortLevel === "string" && runtime.effortLevel) {
        runtimeMember.runtime = { ...(runtimeMember.runtime ?? {}), effortLevel: runtime.effortLevel };
      }
    }
    members.push(runtimeMember);
  }
  return members;
}

/** 读合并名册（config 名册 + plan 独有成员）。config.json 缺失/损坏 ⇒ null。 */
export async function readMergedRoster(teamDir: string): Promise<RosterMember[] | null> {
  const config = await readJson<{ members?: unknown }>(join(teamDir, "config.json"));
  const raw = config?.members;
  if (!Array.isArray(raw)) return null;
  const members: RosterMember[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const rawId = typeof record.agentId === "string" ? record.agentId : "";
    const rawName = typeof record.name === "string" ? record.name : "";
    // 单边缺失（老版本/手工改过的 config）用另一边兜底，只有两者都空才丢。
    // 丢一条 = 该成员在全局配额与停止/ended 判定里隐身，宁可保留。
    const agentId = rawId || rawName;
    const name = rawName || rawId;
    if (!agentId || !name) continue;
    const sessionId = typeof record.sessionId === "string" && record.sessionId ? record.sessionId : undefined;
    const runtimeRaw = record;
    const runtime: RosterMember["runtime"] = {};
    if (typeof runtimeRaw.providerId === "string" && runtimeRaw.providerId) runtime.providerId = runtimeRaw.providerId;
    if (typeof runtimeRaw.model === "string" && runtimeRaw.model) runtime.modelId = runtimeRaw.model;
    if (typeof runtimeRaw.effortLevel === "string" && runtimeRaw.effortLevel) runtime.effortLevel = runtimeRaw.effortLevel;
    const member: RosterMember = sessionId ? { agentId, name, sessionId } : { agentId, name };
    if (Object.keys(runtime).length > 0) member.runtime = runtime;
    members.push(member);
  }
  const planMembers = await readPlanRosterMembers(teamDir);
  return mergeRosterMembers(members, planMembers);
}
