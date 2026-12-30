import { NextResponse } from "next/server";
import { lstat, realpath, mkdtemp, rm, rmdir } from "node:fs/promises";
import { lstatSync, readFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import {
  dropBus,
  dropLifecycle,
  hasLifecycle,
  markTicketListDeleted,
  peekLifecycle,
  peekBus,
} from "@/lib/team-engine";
import { enqueueTeamMutation, teamDirFor, teamsRootDir, sanitizeTeamName, readTeamConfigSnapshot,
  verifyTeamMemberOperationScope, withTeamConfigLock, type TeamMemberModelIdentity } from "@/lib/agent-teams-swimlane-store";
import { captureMailboxDirectoryScope, assertNoUnresolvedTeamMemberEffects } from "@/lib/team-engine/ordinaryMailboxScope";
import { readPlanRosterMembers, mergeRosterMembers } from "@/lib/agent-teams-roster";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  readTeamConfig,
  readLifecycleSnapshot,
  TeamLifecycleScopeError,
  type TeamLifecycleProof,
  runTeamLifecycleAction,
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

function directoryIdentity(path: string): string {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new TeamLifecycleScopeError();
  return JSON.stringify([info.dev, info.ino, info.birthtimeMs]);
}
function fileDigest(dir: string, file: string): string | null {
  const path = join(dir, file);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new TeamLifecycleScopeError();
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
const rosterKey = (members: TeamLifecycleProof["roster"]) => JSON.stringify(members.map(m =>
  [m.agentId, m.name, m.sessionId ?? ""]
).sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
const lifecycleKey = (members: TeamLifecycleProof["lifecycle"]) => JSON.stringify(Object.keys(members).sort().map(name => {
  const m = members[name];
  return [name, m.status, m.generation ?? null, m.sessionId ?? null, m.stopError ?? null];
}));

/** Bind one request to physical directory, config fingerprint, optional
 * reviewed incarnation and live registry references. Never clean up a newly
 * created registry entry merely because its display name happens to match. */
async function runBoundLifecycle(teamDirName: string, action: TeamLifecycleAction, identity?: TeamMemberModelIdentity) {
  const base = { team: teamDirName, action, removed: false, ok: false, results: [] };
  const dir = teamDirFor(teamDirName);
  if (!(await lstat(dir).catch(() => null))) return { ...base, error: "团队不存在" };
  try {
    const pathError = await validateTeamDirForRemoval(teamDirName);
    if (pathError) throw new TeamLifecycleScopeError(pathError);
    const pinnedDir = directoryIdentity(dir);
    const pinnedConfig = fileDigest(dir, "config.json");
    const config = await readTeamConfigSnapshot(teamDirName, true);
    if (!config || !pinnedConfig || !config.rawName) throw new TeamLifecycleScopeError();
    const rawName = config.rawName;
    const boundLifecycle = peekLifecycle(rawName);
    const boundBus = peekBus(rawName);
    const planId = identity ? await verifyTeamMemberOperationScope(teamDirName, identity, undefined, undefined, undefined, rawName) : undefined;
    const assertPhysical = () => {
      if (directoryIdentity(dir) !== pinnedDir || fileDigest(dir, "config.json") !== pinnedConfig ||
        peekLifecycle(rawName) !== boundLifecycle || peekBus(rawName) !== boundBus) throw new TeamLifecycleScopeError();
    };
    assertPhysical();
    const effectScope=await captureMailboxDirectoryScope(rawName,{observeRuntime:false});
    const assertEffects=async()=>{
      try { assertPhysical(); await assertNoUnresolvedTeamMemberEffects(effectScope); assertPhysical(); }
      catch(error) { throw new TeamLifecycleScopeError(error instanceof Error?error.message:undefined); }
    };
    const assertScope = async (proof: TeamLifecycleProof, lockedConfig?: Record<string, unknown>) => {
      try {
        assertPhysical();
        if (proof.rawName !== rawName) throw new TeamLifecycleScopeError();
        if (identity) await verifyTeamMemberOperationScope(teamDirName, identity, planId, lockedConfig, undefined, rawName);
        const [current, planned, live] = await Promise.all([
          readTeamConfigSnapshot(teamDirName, true),
          readPlanRosterMembers(dir, true),
          readLifecycleSnapshot(teamDirName, teamDirFor, { strict: true }),
        ]);
        if (!current || current.rawName !== rawName) throw new TeamLifecycleScopeError();
        for (const group of [current.members, planned]) {
          if (new Set(group.map(m=>m.name)).size !== group.length ||
            new Set(group.map(m=>m.agentId)).size !== group.length) throw new TeamLifecycleScopeError();
        }
        const roster = mergeRosterMembers(current.members, planned);
        const names = new Set(roster.map(m => m.name));
        for (const [name, item] of Object.entries(live)) if (!names.has(name) && name !== "team-lead") {
          roster.push({agentId: `lifecycle:${name}`, name, sessionId: item.sessionId}); names.add(name);
        }
        if (rosterKey(roster) !== rosterKey(proof.roster)) throw new TeamLifecycleScopeError();
        // New workbench callers carry reviewed identity; require exact durable
        // post-release generation/state. Legacy callers retain their old
        // receipt path but still get physical/roster/registry fences.
        if (identity && lifecycleKey(live) !== lifecycleKey(proof.lifecycle)) throw new TeamLifecycleScopeError();
        await assertEffects();
      } catch (error) {
        if (error instanceof TeamLifecycleScopeError) throw error;
        throw new TeamLifecycleScopeError();
      }
    };
    const deps: TeamActionDeps = {
      readTeamConfig: async () => {
        assertPhysical();
        const current = await readTeamConfigSnapshot(teamDirName, true);
        return current ? {rawName:current.rawName, members:current.members} : null;
      },
      readPlanMembers: () => readPlanRosterMembers(dir, true),
      readLifecycle: () => readLifecycleSnapshot(teamDirName, teamDirFor, { strict: true }),
      hasLifecycleInstance,
      assertScope,
      async release(name, memberName) {
        assertPhysical();
        if (name !== rawName || !boundLifecycle?.release) throw new TeamLifecycleScopeError();
        return await boundLifecycle.release(memberName, { tombstone: false, strictStop: true,
          stillCurrent: () => { try { assertPhysical(); return true; } catch { return false; } }, assertBeforeStop:assertEffects });
      },
      async removeTeamDir(_, proof) {
        if (!proof) throw new TeamLifecycleScopeError();
        // Allocate an isolated sibling first; if permissions/cross-device
        // rename fail, keep the original data. Never recursively rm the live
        // directory path: a same-name replacement could have won the race.
        const root = await realpath(teamsRootDir());
        const quarantine = await mkdtemp(join(dirname(root), ".pi-team-reclaim-"));
        const detached = join(quarantine, "team");
        let moved = false;
        let marked = false;
        const evidence = (path: string) => JSON.stringify([directoryIdentity(path), ...["config.json","plan.json","lifecycle.json"].map(f=>fileDigest(path,f))]);
        try {
          const approved = await withTeamConfigLock(dir, async lockedConfig => {
            await assertScope(proof, lockedConfig);
            const reason = await validateTeamDirForRemoval(teamDirName);
            if (reason) throw new TeamLifecycleScopeError(reason);
            await markTicketListDeleted(teamDirName, () => assertScope(proof, lockedConfig));
            marked = true;
            await assertScope(proof, lockedConfig);
            return { value: evidence(dir), next: null };
          }, "团队配置不可读，未删除目录");
          // No await between the final evidence check and rename. The
          // config lock was released before relocation so its cleanup cannot
          // remove a replacement's lock at the original pathname.
          assertPhysical();
          if (evidence(dir) !== approved) throw new TeamLifecycleScopeError();
          renameSync(dir, detached);
          moved = true;
          if (evidence(detached) !== approved) {
            // A non-cooperating external writer can replace the path between
            // checks. Preserve what was actually moved, never delete it.
            throw new TeamLifecycleScopeError(`目标身份变化；已隔离保留数据，未删除：${detached}`);
          }
          await rm(detached, { recursive: true, force: false });
          moved = false;
        } catch (error) {
          if (moved && !(error instanceof TeamLifecycleScopeError)) throw new TeamLifecycleScopeError(`已隔离团队，删除结果待核对：${detached}`);
          if (!moved && marked) throw new TeamLifecycleScopeError("已尝试关闭旧工单列表，但回收未确认；目录保留，请刷新核对。");
          throw error;
        } finally {
          // A failed/mismatched detached directory must survive for recovery.
          if (!moved) await rmdir(quarantine).catch(() => undefined);
        }
      },
      validateTeamDirForRemoval,
      async dropInstances(name) {
        if (name !== rawName || peekLifecycle(name) !== boundLifecycle || peekBus(name) !== boundBus ||
          await lstat(dir).catch(() => null)) {
          return { lifecycle:false, bus:false, error:"团队已重新创建或 registry 已变化；未清理新实例" };
        }
        // Recheck after lstat await; do not drop replacement objects.
        if (peekLifecycle(name) !== boundLifecycle || peekBus(name) !== boundBus) return { lifecycle:false,bus:false,error:"实例已变化" };
        return dropTeamInstances(name);
      },
      async probeRunning(sessionId) {
        assertPhysical();
        const { getRpcSession } = await import("@/lib/rpc-manager");
        assertPhysical();
        return getRpcSession(sessionId)?.isRunning() ?? false;
      },
    };
    const result = await runTeamLifecycleAction(deps, { teamDirName, action });
    return { ...result, ...(identity ? { identity } : {}) };
  } catch (error) {
    return { ...base, ...(identity ? {identity} : {}), code: "team_scope_changed",
      error: error instanceof TeamLifecycleScopeError ? error.message : "无法确认团队身份，未继续操作。" };
  }
}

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

  let body: { action?: unknown; identity?: unknown };
  try {
    body = await req.json() as { action?: unknown; identity?: unknown };
  } catch {
    return NextResponse.json({ error: "请求体不是合法 JSON" }, { status: 400 });
  }

  const action = parseAction(body?.action);
  if (!action) {
    return NextResponse.json({ error: "action 必须是 stop 或 reclaim" }, { status: 400 });
  }

  const teamDirName = decodeURIComponent(team);
  if (!teamDirName || sanitizeTeamName(teamDirName) !== teamDirName) {
    return NextResponse.json({ error: "团队目录名不合法" }, { status: 400 });
  }
  let identity: TeamMemberModelIdentity | undefined;
  if (body.identity !== undefined) {
    const raw = body.identity as Partial<TeamMemberModelIdentity> | null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)
      || typeof raw.incarnationId !== "string" || !raw.incarnationId.trim()
      || typeof raw.leadSessionId !== "string" || !raw.leadSessionId.trim()) {
      return NextResponse.json({ error: "identity 必须包含 incarnationId 与 leadSessionId" }, { status: 400 });
    }
    identity = { incarnationId: raw.incarnationId, leadSessionId: raw.leadSessionId };
  }
  // Capture generation inside the queue, never before waiting.
  const result = await enqueueTeamMutation(`team:${teamDirFor(teamDirName)}`, () =>
    runBoundLifecycle(teamDirName, action, identity),
  );

  // 团队不存在 → 404；其余失败（实例不在、成员停止失败）→ 409，逐条 results 如实带出。
  const status = result.error === "团队不存在" ? 404 : result.ok ? 200 : 409;
  return NextResponse.json(result, { status, headers: { "Cache-Control": "no-store" } });
}