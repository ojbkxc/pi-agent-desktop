import { NextResponse } from "next/server";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  dropBus,
  dropLifecycle,
  hasLifecycle,
  markTicketListDeleted,
  peekLifecycle,
} from "@/lib/team-engine";
import { enqueueTeamMutation, teamDirFor, teamsRootDir } from "@/lib/agent-teams-swimlane-store";
import { readPlanRosterMembers } from "@/lib/agent-teams-roster";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  readTeamConfig,
  readLifecycleSnapshot,
  removeTeamDirectory,
  runTeamLifecycleAction,
  type LifecycleSnapshotEntry,
  type TeamActionDeps,
  type TeamInstanceCleanup,
  type TeamLifecycleAction,
} from "@/lib/agent-teams-team-actions";

export const dynamic = "force-dynamic";

/**
 * POST /api/teams/[team]/lifecycle —— 停止 / 回收团队。
 *
 * body: { action: "stop" | "reclaim" }
 * - stop：逐成员 release(tombstone:false)，保留 sessionFile，之后可复活；
 * - reclaim：先逐成员停止并校验回执，全部成功才删团队目录（不可逆）。
 *
 * [team] 是**目录名**（sanitize 后）；生命周期 registry 的 key 是 config.json 的
 * **原始团队名**——两者不同，混用会「停止成功但什么都没停」。
 */

/**
 * 本进程是否已有该团队的生命周期实例（只读探测，绝不副作用创建）。
 */
function hasLifecycleInstance(rawTeamName: string): boolean {
  return hasLifecycle(rawTeamName);
}

/**
 * 调用内建引擎导出的 `dropLifecycle` / `dropBus` 清理进程级实例，
 * 避免回收目录后同名团队再建时复用陈旧状态。两个错误都保留。
 */
function dropTeamInstances(rawTeamName: string): TeamInstanceCleanup {
  const result: TeamInstanceCleanup = { lifecycle: false, bus: false };
  try {
    result.lifecycle = dropLifecycle(rawTeamName);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    result.error = [result.error, `lifecycle: ${detail}`].filter(Boolean).join("; ");
  }
  try {
    result.bus = dropBus(rawTeamName);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    result.error = [result.error, `bus: ${detail}`].filter(Boolean).join("; ");
  }
  return result;
}

/**
 * reclaim 删除前的路径边界验证（v4 §3，最后防线）。四道守卫：
 * 1. lstat 本体存在且为目录（不跟链接，symlink 在此暴露）；
 * 2. realpath 双向比对（junction/重解析点解析后逃出 root 或改名都会被拦）；
 * 3. config 重读成功且 rawName 非空（损坏的 config 不能导向「清别的目录」）；
 * 4. 只 rm join(root, dirName) 唯一路径（removeTeamDirectory 的调用形态即此）。
 * 任一失败 ⇒ 返回原因，绝不 rm。
 */
async function validateTeamDirForRemoval(teamDirName: string): Promise<string | null> {
  const root = teamsRootDir();
  const target = join(root, teamDirName);

  const info = await lstat(target).catch(() => null);
  if (!info) return "目标目录不存在";
  if (info.isSymbolicLink()) return "团队目录是符号链接，拒绝删除";
  if (!info.isDirectory()) return "团队目录不是目录本体";

  const [realTarget, realRoot] = await Promise.all([realpath(target), realpath(root)]);
  if (dirname(realTarget) !== realRoot) return "realpath 后不在团队根目录直下";
  if (basename(realTarget).toLowerCase() !== teamDirName.toLowerCase()) {
    return "realpath 与目录名不一致（疑似链接或重解析点）";
  }

  const config = await readTeamConfig(teamDirName, teamDirFor);
  if (!config) return "config.json 重读失败（团队不存在或已损坏）";
  if (!config.rawName) return "config.json 缺少 name，无法确认团队身份";
  return null;
}

const deps: TeamActionDeps = {
  readTeamConfig: (teamDirName) => readTeamConfig(teamDirName, teamDirFor),
  readPlanMembers: (teamDirName) => readPlanRosterMembers(teamDirFor(teamDirName)),
  readLifecycle: (teamDirName) => readLifecycleSnapshot(teamDirName, teamDirFor, { strict: true }),
  hasLifecycleInstance,
  async release(rawTeamName, memberName): Promise<LifecycleSnapshotEntry> {
    // 实例可能在初始探测后消失；绝不使用 get-or-create，只用零副作用的 peekLifecycle。
    const lifecycle = peekLifecycle(rawTeamName);
    if (!lifecycle?.release) throw new Error("团队生命周期实例已变化，无法确认停止");
    return await lifecycle.release(memberName, { tombstone: false, strictStop: true });
  },
  async removeTeamDir(teamDirName) {
    // 先写墓碑阻断并发工单延迟写入重建空目录（U4），再删除团队目录。
    try {
      await markTicketListDeleted(teamDirName);
    } catch {
      // tickets 目录可能尚不存在或已被删除，不阻断团队目录回收。
    }
    return await removeTeamDirectory(teamDirName, teamDirFor);
  },
  validateTeamDirForRemoval,
  dropInstances: (rawTeamName) => Promise.resolve(dropTeamInstances(rawTeamName)),
  async probeRunning(sessionId: string): Promise<boolean> {
    // 惰性 import：lib/rpc-manager 会拖进 pi SDK，不能在纯模块里静态引入。
    // 会话不存在 / 从未派发 → getRpcSession 返回 undefined → 视为已停（false）。
    const { getRpcSession } = await import("@/lib/rpc-manager");
    return getRpcSession(sessionId)?.isRunning() ?? false;
  },
};

function parseAction(value: unknown): TeamLifecycleAction | null {
  return value === "stop" || value === "reclaim" ? value : null;
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ team: string }> },
) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const { team } = await params;

  let body: { action?: unknown };
  try {
    body = await req.json() as { action?: unknown };
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const action = parseAction(body?.action);
  if (!action) {
    return NextResponse.json({ error: "action 必须是 stop 或 reclaim" }, { status: 400 });
  }

  const teamDirName = decodeURIComponent(team);
  // 共享 per-team mutation queue（v4 §5）：stop/reclaim 与 #54 的成员增删/改派
  // 同 key 严格串行——reclaim 的 rm 目录不能与「加人写 config.json」竞态。
  // 队列 key 用目录名；runTeamLifecycleAction 内部绝不再调同 key helper（防重入）。
  const result = await enqueueTeamMutation(`team:${teamDirFor(teamDirName)}`, () =>
    runTeamLifecycleAction(deps, { teamDirName, action }),
  );

  // 团队不存在 → 404；其余失败（实例不在、成员停止失败）→ 409，逐条 results 如实带出。
  const status = result.error === "团队不存在" ? 404 : result.ok ? 200 : 409;
  return NextResponse.json(result, { status, headers: { "Cache-Control": "no-store" } });
}