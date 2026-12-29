/**
 * B3 计划卡——**磁盘写入（服务端专用）**。
 *
 * 用户在计划卡里改成员模型 / agent 预设 / 任务负责人后，这里把改动写回
 * `~/.pi/agent/teams/<dir>/plan.json`。与 `lib/agent-teams-plan-store.ts`（只读）分开：
 * 读路径被 GET 路由与无人值守扫描广泛使用，不该把写锁拖进来。
 *
 * 为什么必须由桌面写、而不是投递给 lead：编辑是幂等的表单保存，让 lead 转述会引入
 * 一个模型回合的延迟与不确定性（它可能顺手改别的字段）。pi-team 自己的 `team_plan
 * update` 是给模型用的，语义等价（`replaceTeamPlan(..., { preserveReview: true })`），
 * 这里复刻同一口径。
 *
 * 并发与校验（对齐 pi-team teamPlanStore 的 `mutateTeamPlan`）：
 * - `plan.json.lock` 文件锁串行同一团队的写者；
 * - `expectedRevision` 乐观并发：不匹配即 409（用户看到的提示是「计划已变更」）；
 * - 图校验（成员名合法、id/名字唯一、owner 必须存在、依赖无环）在写前做，
 *   校验失败**不落盘**；
 * - 「尚无计划」的 404 只对**文件不存在**成立：plan.json 存在但损坏（JSON 解析失败/
 *   内容不是对象）报明确错误（400），不谎报「无计划」；
 * - 只允许编辑 `draft` / `review_pending`；保存后**保持原状态**（评审中保存不该把
 *   计划打回草稿，否则用户又要重新提交一次）。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as lockfile from "proper-lockfile";
import { teamDirFor } from "./agent-teams-swimlane-store";
import { isValidTeamMemberName, type TeamPlanView } from "./agent-teams-plan";

/** Windows rename 瞬时错误的退避上限（与 swimlane-store 的 config 写同口径）。 */
const RENAME_RETRY_MAX_ATTEMPTS = 23;
const PLAN_LOCK_RETRIES = { retries: 10, minTimeout: 5, maxTimeout: 100 } as const;

export class TeamPlanWriteError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = "TeamPlanWriteError";
  }
}
/** 409：计划已被别人改过，调用方应重新读取。 */
export const planChangedError = (): TeamPlanWriteError =>
  new TeamPlanWriteError("plan changed; refresh before continuing", 409);
/** 400：请求体本身不合法。 */
export const planInvalidError = (message: string): TeamPlanWriteError =>
  new TeamPlanWriteError(message, 400);

export interface PlanMemberEdit {
  id: string;
  /** 只换 agent 预设时省略。 */
  agentType?: string;
  /** 只换模型时省略；给了就必须两个字段齐全。 */
  runtime?: { providerId: string; modelId: string; effortLevel?: string };
  /** 隔离模式：`"worktree"` 开启，null/空串 关闭；省略不改。 */
  isolation?: "worktree" | null;
}

export interface PlanTaskEdit {
  id: string;
  /** 空串表示「取消分配」（与界面下拉的「未分配」一致）。 */
  ownerId?: string;
}

export interface PlanPatch {
  planId: string;
  sessionId: string;
  incarnationId: string;
  expectedRevision: number;
  members?: PlanMemberEdit[];
  tasks?: PlanTaskEdit[];
}

/**
 * 写回计划。返回**新的** `TeamPlanView`（revision 已 +1，状态保持）。
 *
 * 没有实质改动时**不写盘**，原样返回磁盘上的计划（revision 不变）：空保存不该作废别人的
 * 编辑基线，调用方拿到的 revision 继续可用于后续 PATCH / approve。
 *
 * 改动只落在请求列出的字段上：`members[]` 只覆盖 `agentType` / `runtime`，其余（prompt、
 * reason、difficulty、agentSnapshot…）逐字保留；`tasks[]` 只覆盖 `ownerId`。这样并发
 * 编辑（另一个窗口、lead 自己）不会因为界面传来的残片丢掉字段。
 */
export async function applyTeamPlanEdits(teamName: string, patch: PlanPatch): Promise<TeamPlanView> {
  const dir = teamDirFor(teamName);
  const target = join(dir, "plan.json");
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(target, {
      lockfilePath: `${target}.lock`,
      realpath: false,
      retries: { ...PLAN_LOCK_RETRIES },
    });
  } catch (error) {
    // 锁等不到（别的窗口/lead 正在写，或 Windows 上锁文件被占）**不是**服务端故障：
    // 报 500 只会让界面显示一条看不懂的错误，也没有「重试」的动作。这里翻成 409
    // 「计划正在被改，刷新后再保存」，与 revision 冲突同一档语义。
    throw new TeamPlanWriteError(
      `团队「${teamName}」的计划正在被另一个写入者编辑（计划锁超时）：请稍后重试。${
        error instanceof Error ? `（${error.message}）` : ""
      }`,
      409,
    );
  }
  try {
    const plan = readPlanSync(dir, teamName);
    if (!plan) throw new TeamPlanWriteError(`团队「${teamName}」尚无计划`, 404);
    // 身份四字段必须与磁盘一致（对齐 pi-team requireCurrent）。
    if (
      plan.planId !== patch.planId
      || plan.sessionId !== patch.sessionId
      || plan.incarnationId !== patch.incarnationId
    ) {
      throw planChangedError();
    }
    if (plan.revision !== patch.expectedRevision) throw planChangedError();
    if (plan.state !== "draft" && plan.state !== "review_pending") {
      throw new TeamPlanWriteError("只有草稿或待确认的计划可以编辑", 409);
    }

    const next = applyEdits(structuredClone(plan), patch);
    validatePlanGraph(next);
    // 校验通过但**字段一个都没变**（用户把值改回原样；或编辑指向已被删掉的成员/任务）：
    // 不写盘、不 bump revision。空保存也 bump 会平白作废另一个窗口的编辑基线——它下一次
    // 保存/批准必然 409，而用户根本没改过东西。返回磁盘原值，调用方的 revision 继续有效。
    if (!planContentChanged(plan, next)) return plan as unknown as TeamPlanView;
    next.revision = plan.revision + 1;
    next.updatedAt = Date.now();
    await writePlanWithRetry(dir, next);
    return next as unknown as TeamPlanView;
  } finally {
    await release().catch(() => undefined);
  }
}

/**
 * 这次 PATCH 是否真的改了东西：只有 `members` / `tasks` 可能被 `applyEdits` 改动，
 * 逐字比较这两组的序列化结果即可（键顺序由磁盘内容决定，两侧同源，不会误判）。
 */
function planContentChanged(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return JSON.stringify(before.members ?? null) !== JSON.stringify(after.members ?? null)
    || JSON.stringify(before.tasks ?? null) !== JSON.stringify(after.tasks ?? null);
}

/** 纯改动：只覆盖允许的字段，其余原样保留。导出以便单测。 */
export function applyEdits<T extends Record<string, unknown>>(plan: T, patch: PlanPatch): T {
  const next = plan;
  if (patch.members?.length) {
    const members = Array.isArray(next.members) ? (next.members as Record<string, unknown>[]) : [];
    const byId = new Map(members.map((member) => [member.id, member]));
    for (const edit of patch.members) {
      const member = byId.get(edit.id);
      if (!member) continue; // 成员已被删掉：忽略这条编辑，不让整次保存失败
      if (typeof edit.agentType === "string" && edit.agentType.trim()) {
        member.agentType = edit.agentType.trim();
      }
      if (edit.runtime) {
        member.runtime = {
          ...(typeof member.runtime === "object" && member.runtime ? member.runtime : {}),
          providerId: edit.runtime.providerId,
          modelId: edit.runtime.modelId,
          ...(edit.runtime.effortLevel ? { effortLevel: edit.runtime.effortLevel } : {}),
        };
        if (!edit.runtime.effortLevel) delete (member.runtime as Record<string, unknown>).effortLevel;
        // 用户亲自改的模型：与 cc-haha 的 runtimeSource 同口径，防止后续建议覆盖。
        member.runtimeSource = "human";
      }
      if (edit.isolation === "worktree") {
        member.isolation = "worktree";
      } else if (edit.isolation === null) {
        delete member.isolation;
      }
    }
  }
  if (patch.tasks?.length) {
    const tasks = Array.isArray(next.tasks) ? (next.tasks as Record<string, unknown>[]) : [];
    const byId = new Map(tasks.map((task) => [task.id, task]));
    for (const edit of patch.tasks) {
      const task = byId.get(edit.id);
      if (!task) continue;
      if (edit.ownerId === "") delete task.ownerId;
      else if (typeof edit.ownerId === "string" && edit.ownerId) task.ownerId = edit.ownerId;
    }
  }
  return next;
}

/**
 * 图校验（对齐 pi-team `validateTeamPlanGraph` 的非 runnable 档）：
 * 成员名合法、id / 名字 / 任务 id 唯一、owner 存在、依赖无环。**不会**要求每个任务都有
 * owner——那是提交审批（submit）时的要求，编辑中途允许留空。
 */
export function validatePlanGraph(plan: Record<string, unknown>): void {
  const members = Array.isArray(plan.members) ? (plan.members as Record<string, unknown>[]) : [];
  const tasks = Array.isArray(plan.tasks) ? (plan.tasks as Record<string, unknown>[]) : [];
  for (const member of members) {
    const name = typeof member.name === "string" ? member.name : "";
    if (!isValidTeamMemberName(name)) {
      throw planInvalidError(
        `成员名不合法：${name || "(空)"}。只能使用字母、数字、下划线或连字符，且不能是 team-lead`,
      );
    }
  }
  const ids = new Set(members.map((member) => member.id));
  const names = new Set(members.map((member) => member.name));
  if (ids.size !== members.length || names.size !== members.length) {
    throw planInvalidError("成员名与成员 ID 必须唯一");
  }
  const taskIds = new Set(tasks.map((task) => task.id));
  if (taskIds.size !== tasks.length) throw planInvalidError("任务 ID 必须唯一");
  for (const task of tasks) {
    const ownerId = task.ownerId;
    if (typeof ownerId === "string" && ownerId && !ids.has(ownerId)) {
      throw planInvalidError(`任务「${String(task.id)}」的负责人不存在：${ownerId}`);
    }
  }
  // 环检测：与 pi-team 同一条 DFS。
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<unknown>();
  const visited = new Set<unknown>();
  const visit = (id: unknown): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw planInvalidError("任务依赖存在环");
    const task = taskById.get(id);
    if (!task) throw planInvalidError(`未知依赖：${String(id)}`);
    visiting.add(id);
    const dependencies = Array.isArray(task.dependencies) ? task.dependencies : [];
    for (const dependency of dependencies) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const task of tasks) visit(task.id);
}

function readPlanSync(dir: string, teamName: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(join(dir, "plan.json"), "utf8");
  } catch (error) {
    // 文件不存在 = 团队尚无计划（404 语义成立）；其它读错（EACCES/EISDIR…）如实上抛，
    // 不吞成「无计划」。
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // 文件存在但解析失败 = 损坏：明确报错，绝不谎报「尚无计划」。
    throw new TeamPlanWriteError(
      `团队「${teamName}」的 plan.json 已损坏（无法解析 JSON）：${
        error instanceof Error ? error.message : String(error)
      }。请修复该文件或删除后重新提交计划。`,
      400,
    );
  }
  if (!(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))) {
    // 合法 JSON 但不是对象（数组/标量）同样是损坏形态，同上处理。
    throw new TeamPlanWriteError(
      `团队「${teamName}」的 plan.json 已损坏（内容不是计划对象）。请修复该文件或删除后重新提交计划。`,
      400,
    );
  }
  return parsed as Record<string, unknown>;
}

/** 原子写：临时文件 + rename（Windows 瞬时错误有界退避），失败清临时。 */
async function writePlanWithRetry(dir: string, plan: Record<string, unknown>, beforeCommit?: () => Promise<void>): Promise<void> {
  const target = join(dir, "plan.json");
  const temp = join(dir, `plan.json.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    for (let attempt = 0; ; attempt += 1) {
      try {
        await beforeCommit?.();
        await rename(temp, target);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = code === "EPERM" || code === "EACCES" || code === "EBUSY";
        if (attempt >= RENAME_RETRY_MAX_ATTEMPTS || !transient) throw error;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.min(25 * 2 ** attempt, 500));
        });
      }
    }
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** 读原始 plan.json（测试与诊断用；路由走 readTeamPlanView 的投影版）。 */
export async function readRawPlan(teamName: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(join(teamDirFor(teamName), "plan.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 从 plan.json 的名册里摘掉一个成员（移除成员时用；团队计数审计 P0-1）。
 *
 * 为什么需要它：配额的合并口径是 `config.members ∪ plan.members`，而删除成员的写路径
 * 只 splice 了 `config`。于是「删了成员 → 全局数字一点没降」，对 launch 派发出来的
 * 成员更是直接 `成员不在团队名册中`（它本来就不在 config 里）。删了不降，用户就只能
 * 靠「重启进程」腾名额。
 *
 * 三条纪律：
 * - 复用同一把 `plan.json.lock` 与同一个原子写：与 lead 的 team_plan、编辑器的 PATCH
 *   串行，不覆盖别人的改动。
 * - **同步摘 `approvedSnapshot.members`**：漏了它，launch 认领时会把已删成员又派出去。
 * - 名字不在计划里（或没有 plan.json）算成功：这个函数的目标是「这个名字不该再占名额」。
 */
/** Capture exact plan lineage and both member identities before stopping a
 * worker. A same-name row with a new ID or a newly-created plan is not the
 * row the original removal authorized. Missing plans are explicit evidence. */
export interface PlanPruneEvidence {
  fingerprint: string;
  memberId: string | null;
  approvedMemberId: string | null;
}
export function capturePlanPruneEvidence(teamName: string, name: string, dir: string): PlanPruneEvidence {
  const plan = readPlanSync(dir, teamName);
  if (!plan) return { fingerprint: "absent", memberId: null, approvedMemberId: null };
  const matching = (list: unknown, required: boolean): Record<string, unknown> | null => {
    if (!Array.isArray(list)) {
      if (!required && list === undefined) return null;
      throw planChangedError();
    }
    const ids=new Set<string>(), names=new Set<string>();
    for(const row of list){
      if(!row||typeof row!=="object"||Array.isArray(row)||typeof row.id!=="string"||!row.id||typeof row.name!=="string"||!row.name||ids.has(row.id)||names.has(row.name))throw planChangedError();
      ids.add(row.id);names.add(row.name);
    }
    const rows = list.filter(row => row.name === name) as Record<string,unknown>[];
    return rows[0] ?? null;
  };
  const member = matching(plan.members, true);
  const snapshot = plan.approvedSnapshot;
  if (snapshot !== undefined && snapshot !== null && (typeof snapshot !== "object" || Array.isArray(snapshot))) throw planChangedError();
  const approved = matching((snapshot as Record<string,unknown> | null | undefined)?.members, false);
  if (approved && (!member || approved.id !== member.id)) throw planChangedError();
  return {
    fingerprint: JSON.stringify([plan.planId ?? null, plan.incarnationId ?? null, plan.sessionId ?? null, member, approved]),
    memberId: member ? member.id as string : null,
    approvedMemberId: approved ? approved.id as string : null,
  };
}

export async function prunePlanRosterMember(
  teamName: string,
  name: string,
  teamDir: string = teamDirFor(teamName),
  expected?: PlanPruneEvidence,
  assertCurrent?: () => Promise<void>,
): Promise<{ ok: boolean; error?: string; removed: boolean }> {
  const dir = teamDir;
  const target = join(dir, "plan.json");
  // 目录/计划文件都不存在 ⇒ 没有条目可摘，算成功：调用方要的是「这个名字不再占名额」，
  // 而不是「必须删掉一行」。也让 remove 在「团队从未提交计划」时照常工作。
  let evidence: PlanPruneEvidence;
  try {
    evidence = expected ?? capturePlanPruneEvidence(teamName, name, dir);
    await assertCurrent?.();
    if (capturePlanPruneEvidence(teamName, name, dir).fingerprint !== evidence.fingerprint) throw planChangedError();
  } catch (error) { return { ok: false, removed: false, error: error instanceof Error ? error.message : String(error) }; }
  if (!existsSync(target)) return evidence.fingerprint === "absent" ? { ok: true, removed: false } : { ok: false, removed: false, error: "plan changed; refresh before continuing" };
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(target, {
      lockfilePath: `${target}.lock`,
      realpath: false,
      retries: { ...PLAN_LOCK_RETRIES },
    });
  } catch (error) {
    return {
      ok: false,
      removed: false,
      error: `计划文件正被另一个写入者占用：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    let plan: Record<string, unknown> | null;
    try {
      plan = readPlanSync(dir, teamName);
    } catch (error) {
      return { ok: false, removed: false, error: error instanceof Error ? error.message : String(error) };
    }
    const verify = async () => {
      await assertCurrent?.();
      if (capturePlanPruneEvidence(teamName, name, dir).fingerprint !== evidence.fingerprint) throw planChangedError();
    };
    await verify();
    if (!plan) return { ok: true, removed: false };

    const drop = (list: unknown, id: string | null): { next: unknown[]; changed: boolean } => {
      if (!Array.isArray(list)) return { next: [], changed: false };
      const kept = list.filter((item) => !(id && item && typeof item === "object" && (item as { name?: unknown; id?: unknown }).name === name && (item as {id?:unknown}).id === id));
      return { next: kept, changed: kept.length !== list.length };
    };

    const members = drop(plan.members, evidence.memberId);
    const snapshot = plan.approvedSnapshot && typeof plan.approvedSnapshot === "object"
      ? plan.approvedSnapshot as Record<string, unknown>
      : null;
    const snapshotMembers = drop(snapshot?.members, evidence.approvedMemberId);
    if (!members.changed && !snapshotMembers.changed) return { ok: true, removed: false };

    const next: Record<string, unknown> = { ...plan };
    if (members.changed) next.members = members.next;
    if (snapshot && snapshotMembers.changed) {
      next.approvedSnapshot = { ...snapshot, members: snapshotMembers.next };
    }
    // bump revision：任何写入都要让界面/轮询知道计划变了（与 applyEdits 同一口径）。
    next.revision = typeof plan.revision === "number" ? plan.revision + 1 : 1;
    next.updatedAt = Date.now();
    await writePlanWithRetry(dir, next, verify);
    return { ok: true, removed: true };
  } catch (error) {
    return { ok: false, removed: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await release().catch(() => undefined);
  }
}