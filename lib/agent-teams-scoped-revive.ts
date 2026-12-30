/** Scoped desktop revive admission. Legacy unscoped route behavior remains
 * separate; a stale/unknown scope cannot be silently retried as legacy. */
import {
  enqueueTeamMutation,
  readScopedReviveTarget,
  type TeamMemberModelIdentity,
} from "./agent-teams-swimlane-store";
import { getLifecycle, peekLifecycle, resolveTeamHost } from "./team-engine";
import {
  ScopedReviveError,
  type MemberLifecycleEntry,
} from "./team-engine/teamLifecycle";
import { parseRemoveMemberNames } from "./agent-teams-members";

export interface ScopedReviveTarget {
  name: string;
  memberId: string;
  expectedSessionId: string | null;
}
export interface ScopedReviveRequest {
  identity: TeamMemberModelIdentity;
  targets: ScopedReviveTarget[];
  resetCircuit: boolean;
}
type Code = "team_scope_changed" | "revive_outcome_uncertain" | "revive_unavailable";
type Result = ScopedReviveTarget & {
  status: "revived" | "failed" | "uncertain";
  sessionId?: string;
  circuitReset?: boolean;
  code?: Code;
  reason?: string;
};

export function parseScopedRevive(body: { names?: unknown; targets?: unknown; identity?: unknown; resetCircuit?: unknown }):
  { ok: true; value: ScopedReviveRequest } | { ok: false; error: string } {
  const identity = body.identity as Partial<TeamMemberModelIdentity> | null | undefined;
  if (!identity || typeof identity !== "object" || Array.isArray(identity) ||
      typeof identity.incarnationId !== "string" || !identity.incarnationId.trim() ||
      typeof identity.leadSessionId !== "string" || !identity.leadSessionId.trim()) {
    return { ok: false, error: "identity 必须包含 incarnationId 与 leadSessionId" };
  }
  const names = parseRemoveMemberNames(body.names);
  if (!names.ok) return names;
  if (!Array.isArray(body.names) || body.names.length !== names.value.length ||
      !Array.isArray(body.targets) || body.targets.length !== names.value.length ||
      typeof body.resetCircuit !== "boolean") {
    return { ok: false, error: "复活 targets 必须与 names 一一对应，resetCircuit 必须为布尔值" };
  }
  const targets: ScopedReviveTarget[] = [];
  const namesSet = new Set(names.value);
  const ids = new Set<string>();
  for (const target of body.targets) {
    if (!target || typeof target !== "object" || Array.isArray(target) ||
        typeof target.name !== "string" || !namesSet.delete(target.name) ||
        typeof target.memberId !== "string" || !target.memberId.trim() || ids.has(target.memberId) ||
        !(target.expectedSessionId === null || (typeof target.expectedSessionId === "string" && target.expectedSessionId.trim()))) {
      return { ok: false, error: "每个 target 必须包含唯一 name、memberId 和 expectedSessionId（字符串或 null）" };
    }
    ids.add(target.memberId);
    targets.push({ name: target.name, memberId: target.memberId, expectedSessionId: target.expectedSessionId });
  }
  return { ok: true, value: {
    identity: { incarnationId: identity.incarnationId, leadSessionId: identity.leadSessionId },
    targets, resetCircuit: body.resetCircuit,
  } };
}

const SCOPE_REASON = "团队或成员身份已变化，请刷新核对。";
const UNKNOWN_REASON = "复活回执未确认，请人工核对，未自动重试。";
const unavailable = "成员没有已登记的可复活会话。";
type Evidence = Awaited<ReturnType<typeof readScopedReviveTarget>>;

function sameTarget(a: Evidence, b: Evidence): boolean {
  return a.planId === b.planId && a.origin === b.origin && a.joinedAt === b.joinedAt;
}
function sameSnapshot(entry: MemberLifecycleEntry | undefined, evidence: Evidence): entry is MemberLifecycleEntry {
  return !!entry && evidence.lifecyclePresent && entry.sessionId === evidence.sessionId &&
    entry.generation === evidence.generation && entry.status === evidence.status;
}

export async function runScopedRevive(options: {
  teamDirName: string;
  teamDir: string;
  rawName: string;
  request: ScopedReviveRequest;
}): Promise<{ team: string; action: "revive"; identity: TeamMemberModelIdentity; ok: boolean; results: Result[]; code?: Code; error?: string }> {
  const { teamDirName, teamDir, rawName, request } = options;
  const response = (results: Result[], code?: Code) => ({
    team: teamDirName, action: "revive" as const, identity: request.identity,
    ok: results.every(result => result.status === "revived"), results,
    ...(code ? { code, error: code === "team_scope_changed" ? SCOPE_REASON : code === "revive_outcome_uncertain" ? UNKNOWN_REASON : unavailable } : {}),
  });
  const echo = ({ name, memberId, expectedSessionId }: ScopedReviveTarget) => ({ name, memberId, expectedSessionId });
  const failed = (target: ScopedReviveTarget, code: Code, reason: string): Result => ({ ...echo(target), status: "failed", code, reason });
  const unknown = (target: ScopedReviveTarget): Result => ({ ...echo(target), status: "uncertain", code: "revive_outcome_uncertain", reason: UNKNOWN_REASON });

  let planId: string | undefined;
  const read = (target: ScopedReviveTarget) => readScopedReviveTarget({
    teamName: teamDirName, identity: request.identity, expectedPlanId: planId,
    expectedRawName: rawName, target,
  });
  const initial: Evidence[] = [];
  let registry: ReturnType<typeof getLifecycle>;
  try {
    // Admit the entire scope and pin each target before joining the queue.
    for (const target of request.targets) {
      const evidence = await read(target);
      planId ??= evidence.planId;
      if (evidence.sessionId !== target.expectedSessionId) throw Error(SCOPE_REASON);
      initial.push(evidence);
    }
    registry = getLifecycle(rawName, resolveTeamHost());
    // Explicit scoped POST may reconcile a newer same-roster snapshot before
    // any host effect. Pin the exact readback; never retry a failed effect.
    await registry.refreshScopedSnapshot(async()=>{
      if(peekLifecycle(rawName)!==registry)throw Error(SCOPE_REASON);
      for(const [index,target] of request.targets.entries()){
        const before=initial[index],current=await read(target);
        if(!sameTarget(before,current)||before.sessionId!==current.sessionId||
          before.generation!==current.generation||before.status!==current.status||
          before.lifecyclePresent!==current.lifecyclePresent)throw Error(SCOPE_REASON);
      }
      if(peekLifecycle(rawName)!==registry)throw Error(SCOPE_REASON);
    });
    if (await registry.hasReadFailure()) throw Error(SCOPE_REASON);
    for (const [index, target] of request.targets.entries()) {
      const evidence = initial[index];
      if (evidence.lifecyclePresent && evidence.sessionId && !sameSnapshot(await registry.get(target.name), evidence)) throw Error(SCOPE_REASON);
    }
  } catch {
    return response(request.targets.map(target => failed(target, "team_scope_changed", SCOPE_REASON)), "team_scope_changed");
  }

  return enqueueTeamMutation(`team:${teamDir}`, async () => {
    const results: Result[] = [];
    let stopped = false;
    for (const [index, target] of request.targets.entries()) {
      const original = initial[index];
      if (stopped) {
        results.push(failed(target, "team_scope_changed", SCOPE_REASON));
        continue;
      }
      const assertCurrent = async (entry: MemberLifecycleEntry) => {
        const evidence = await read(target);
        if (peekLifecycle(rawName) !== registry || !sameTarget(original, evidence) ||
            !sameSnapshot(entry, evidence) || (await registry.get(target.name)) !== entry ||
            peekLifecycle(rawName) !== registry) throw Error(SCOPE_REASON);
      };
      let entry: MemberLifecycleEntry | undefined;
      try {
        const current = await read(target);
        if (peekLifecycle(rawName) !== registry || !sameTarget(original, current) ||
            original.sessionId !== current.sessionId || original.generation !== current.generation ||
            original.status !== current.status || original.lifecyclePresent !== current.lifecyclePresent) throw Error(SCOPE_REASON);
        if (!current.lifecyclePresent || !current.sessionId) {
          results.push(failed(target, "revive_unavailable", unavailable));
          continue;
        }
        entry = await registry.get(target.name);
        if (!sameSnapshot(entry, current)) throw Error(SCOPE_REASON);
        await assertCurrent(entry);
      } catch {
        results.push(failed(target, "team_scope_changed", SCOPE_REASON));
        stopped = true;
        continue;
      }
      try {
        // All scope and generation checks run again inside lifecycle's
        // serialized admission/commit, immediately before the host effect
        // and after its receipt; no fallback start.
        const revived = await registry.ensureLive(target.name, { resetCircuit: request.resetCircuit, scope: {
          expectedSessionId: entry.sessionId!,
          expectedGeneration: entry.generation,
          expectedStatus: entry.status,
          assertCurrent,
        } });
        try {
          if (!revived.sessionId || revived.sessionId !== target.expectedSessionId) throw Error(UNKNOWN_REASON);
          await assertCurrent(revived);
        } catch {
          results.push(unknown(target));
          stopped = true;
          continue;
        }
        results.push({ ...target, status: "revived", sessionId: revived.sessionId,
          ...(request.resetCircuit && !revived.circuitBroken ? { circuitReset: true } : {}) });
      } catch (error) {
        if (error instanceof ScopedReviveError && error.code === "team_scope_changed") {
          results.push(failed(target, "team_scope_changed", SCOPE_REASON));
          stopped = true;
        } else if (error instanceof ScopedReviveError && error.code === "revive_unavailable") {
          results.push(failed(target, "revive_unavailable", error.message));
        } else {
          results.push(unknown(target));
          // Other names are independent, but a changed team scope will fail
          // the next preflight before issuing any host effect.
        }
      }
    }
    const conflict = results.some(result => result.code === "team_scope_changed");
    if (conflict) {
      // A batch that lost its team scope must not advertise earlier receipts
      // as current; they may have been applied under a retired incarnation.
      return response(results.map(result => result.status === "revived" ? unknown(result) : result), "team_scope_changed");
    }
    return response(results, results.some(result => result.status === "uncertain") ? "revive_outcome_uncertain" :
      results.some(result => result.status === "failed") ? "revive_unavailable" : undefined);
  });
}
