import { NextResponse } from "next/server";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  deriveTeamWorkload,
  type TeamWorkloadQuota,
  type WorkloadTicket,
} from "@/lib/agent-teams-workload";
import {
  readGlobalRosterWorkers,
  readTeamConfigSnapshot,
  readTeamQuotaLimits,
  resolveLeadNames,
  teamDirFor,
} from "@/lib/agent-teams-swimlane-store";
import { readPlanRosterMembers } from "@/lib/agent-teams-roster";

export const dynamic = "force-dynamic";

/**
 * GET /api/teams/[team]/workload —— 团队忙闲/积压/一键调度建议（#54，只读）。
 *
 * 返回 `{ members:[{ name, state, runningCount, pendingCount }], orphans:[...],
 * suggestions:[...], quota:{ perTeamLimit, globalLimit, rosterWorkers, globalWorkers } }`
 * ——字段即 #55 前端稳定契约。纯派生不写文件；建议只展示，执行走
 * POST /api/teams/[team]/assignments 与 members。
 */

// The ticket store is assignment evidence, not a runtime liveness probe. Never
// turn a partial read into "idle". The adjacent dispatch sidecars are not tickets.
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readProjection(value: unknown, filename: string, teamName: string): WorkloadTicket {
  if (!record(value) || typeof value.id !== "string" || !value.id.trim()
    || filename !== value.id + ".json" || value.teamName !== teamName
    || (value.status !== "open" && value.status !== "ended") || !Array.isArray(value.assignments)) {
    throw new Error("Invalid workload ticket");
  }
  if (value.dependsOn !== undefined && (!Array.isArray(value.dependsOn)
    || value.dependsOn.some(id => typeof id !== "string" || !id.trim()))) throw new Error("Invalid workload dependency");
  const dependsOn = value.dependsOn === undefined ? [] : [...new Set(value.dependsOn as string[])];
  const ids = new Set<string>();
  const assignments = value.assignments.map((item: unknown) => {
    if (!record(item) || typeof item.id !== "string" || !item.id.trim() || ids.has(item.id)
      || typeof item.assignee !== "string" || !item.assignee.trim()
      || (item.status !== "pending" && item.status !== "running" && item.status !== "ended")
      || typeof item.updatedAt !== "number" || !Number.isFinite(item.updatedAt)) {
      throw new Error("Invalid workload assignment");
    }
    ids.add(item.id);
    return { id: item.id, assignee: item.assignee, status: item.status, updatedAt: item.updatedAt };
  });
  return { id: value.id, subject: typeof value.subject === "string" ? value.subject : value.id,
    status: value.status, assignments, dependsOn };
}

async function readTickets(teamDir: string, teamName: string): Promise<WorkloadTicket[]> {
  const dir = join(teamDir, "tickets");
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    // Teams without tickets do not have a tickets directory yet.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (names.includes(".lifecycle.json")) {
    const marker: unknown = JSON.parse(await readFile(join(dir, ".lifecycle.json"), "utf8"));
    if (!record(marker) || typeof marker.generation !== "number" || !Number.isFinite(marker.generation)
      || marker.generation < 1 || marker.deleted !== false) {
      throw new Error("Ticket list closed or lifecycle evidence unavailable");
    }
  }
  const tickets: WorkloadTicket[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".json") || name.startsWith(".") || name.endsWith(".dispatch.json")) continue;
    tickets.push(readProjection(JSON.parse(await readFile(join(dir, name), "utf8")), name, teamName));
  }
  return tickets;
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ team: string }> },
) {
  const { team } = await params;
  const teamDirName = decodeURIComponent(team);


  const teamDir = teamDirFor(teamDirName);
  // lead 排除走可靠判定链（readTeamConfigSnapshot+resolveLeadNames：leadSessionId 优先、
  // 无证据才回退首位；改名 lead 不再漏，已知 lead 身份时不误伤首位普通 worker）。
  const blocked = () => NextResponse.json(
    { code: "workload_snapshot_unavailable", error: "团队快照不完整，已暂停调度建议。请检查名册及工单后刷新。" },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
  const snapshot = await readTeamConfigSnapshot(teamDirName, true).catch(() => null);
  if (!snapshot) {
    return blocked();
  }
  const leadNames = resolveLeadNames(snapshot);
  const memberNames = snapshot.members.map((member) => member.name).filter((name) => !leadNames.has(name));

  // 配额快照：只读路径**不进 withQuotaLock**（它会落占位文件——GET 必须零写盘）。
  // 无锁重读的短暂竞态对建议端点无害（建议本就只展示）；写者侧已由 quota.lock 串行。
  const limits = readTeamQuotaLimits();
  const global = await readGlobalRosterWorkers().catch(() => null);
  if (!global) return blocked();
  const globalWorkers = global.total;
  // `rosterWorkers` 必须与 `globalWorkers` 同源（都在 config ∪ plan，排 lead）：只数 config
  // 会让本队 plan 独有成员在两处一隐一现，用户看到「本队 4/16、全局 12/64」这种自相矛盾的
  // 组合（团队计数审计 P2-5）。plan 侧的过滤口径也在 readPlanRosterMembers 里（未派发不计）。
  const planMembers = await readPlanRosterMembers(teamDir, true).catch(() => null);
  if (!planMembers) return blocked();
  const rosterNames = new Set([
    ...memberNames,
    ...planMembers.map((member) => member.name).filter((name) => !leadNames.has(name)),
  ]);
  const quota: TeamWorkloadQuota = {
    perTeamLimit: limits.perTeamLimit,
    globalLimit: limits.globalLimit,
    rosterWorkers: rosterNames.size,
    globalWorkers,
  };

  let tickets: WorkloadTicket[];
  try {
    tickets = await readTickets(teamDir, snapshot.rawName);
  } catch {
    return NextResponse.json(
      { code: "workload_snapshot_unavailable", error: "工单快照不完整，已暂停调度建议。请检查工单记录后刷新。" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  // 两段式（lead 复核）：先派生负载，再**只把 state==='idle' 的成员**作接收候选——
  // pending/running 成员再被推荐等于同一成员重复派活。
  const workload = deriveTeamWorkload({ memberNames, idleNames: memberNames, tickets, quota });
  const idleNames = workload.members.filter((member) => member.state === "idle").map((member) => member.name);
  const suggestions = deriveTeamWorkload({ memberNames, idleNames, tickets, quota }).suggestions;

  return NextResponse.json(
    { team: teamDirName, displayName: snapshot.rawName, ...workload, suggestions },
    { headers: { "Cache-Control": "no-store" } },
  );
}
