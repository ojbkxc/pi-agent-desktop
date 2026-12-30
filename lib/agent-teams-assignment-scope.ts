/** Server-side assignment admission identity. Scoped clients bind the actual
 * workbench identity/target; legacy callers still pin a current directory
 * incarnation so a queued/late receipt cannot write a replacement team. */
import { lstat, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { getInboxPath } from "./team-engine/teammateMailbox";
import { readScopedReviveTarget, resolveTeamLeadSession, verifyTeamMemberOperationScope, type TeamMemberModelIdentity } from "./agent-teams-swimlane-store";
import { isRuntimeRecord } from "./agent-teams-runtime-control";
import { AssignmentRuntimeBlocked, AssignmentScopeConflict, type AssignmentScopeRecord } from "./agent-teams-assignments";

export interface AssignmentTarget {
  name: string;
  memberId: string;
  expectedSessionId: string | null;
}
export interface AssignmentClientScope {
  identity: TeamMemberModelIdentity;
  target: AssignmentTarget;
}

export function parseAssignmentScope(identity: unknown, target: unknown, toMember: string):
  AssignmentClientScope | null {
  if (!identity || typeof identity !== "object" || Array.isArray(identity) ||
      !target || typeof target !== "object" || Array.isArray(target)) return null;
  const i = identity as Partial<TeamMemberModelIdentity>;
  const t = target as Partial<AssignmentTarget>;
  if (typeof i.incarnationId !== "string" || !i.incarnationId.trim() ||
      typeof i.leadSessionId !== "string" || !i.leadSessionId.trim() ||
      t.name !== toMember || typeof t.memberId !== "string" || !t.memberId.trim() ||
      !(t.expectedSessionId === null || (typeof t.expectedSessionId === "string" && t.expectedSessionId.trim()))) return null;
  return { identity: { incarnationId: i.incarnationId, leadSessionId: i.leadSessionId },
    target: { name: t.name, memberId: t.memberId, expectedSessionId: t.expectedSessionId } };
}

async function readDirectoryStamp(teamDir: string, rawName: string) {
  try {
    const dir = await stat(teamDir);
    const config = JSON.parse(await readFile(join(teamDir, "config.json"), "utf8")) as Record<string, unknown>;
    if (!dir.isDirectory() || config.name !== rawName || !Array.isArray(config.members)) throw Error();
    const stamp = JSON.stringify([dir.dev, dir.ino, config.name, config.createdAt ?? null, config.leadSessionId ?? null]);
    return { stamp, config, members: config.members as Array<Record<string, unknown>> };
  } catch { throw new AssignmentScopeConflict(); }
}

/** Observe genuine absence only: a dangling link, unreadable record or
 * in-progress runtime-control writer is not an uninitialized team. */
async function readDispatchRuntime(teamDir: string, rawName: string, identity: TeamMemberModelIdentity) {
  const path = join(teamDir, "runtime-control.json");
  const fileStamp = async (file: string) => {
    try { return await lstat(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  };
  try {
    if (await fileStamp(path + ".lock")) throw Error();
    const before = await fileStamp(path);
    let snapshot: string | null = null;
    if (before) {
      if (!before.isFile()) throw Error();
      const record: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!isRuntimeRecord(record) || record.teamName !== rawName ||
          record.incarnationId !== identity.incarnationId || record.leadSessionId !== identity.leadSessionId ||
          record.status !== "running") throw Error();
      snapshot = JSON.stringify(record);
    }
    const after = await fileStamp(path);
    if (await fileStamp(path + ".lock") || !!before !== !!after ||
        (before && after && (before.dev !== after.dev || before.ino !== after.ino ||
          before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs))) throw Error();
    return { snapshot };
  } catch { throw new AssignmentRuntimeBlocked(); }
}

/** Scope guard is based on the admitted directory incarnation, not its name.
 * A scoped target pins workbench member ID, session, plan and lifecycle
 * generation for writes/effects; only receipt phase permits legitimate
 * same-session activity generation changes caused by delivery itself. */
export async function createAssignmentScope(options: {
  teamDirName: string;
  teamDir: string;
  rawName: string;
  toMember: string;
  client?: AssignmentClientScope;
}) {
  const { teamDirName, teamDir, rawName, toMember, client } = options;
  // A raw team name whose mailbox slug differs from its ticket directory
  // cannot be safely used for guarded delivery into this team.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(toMember) ||
      resolve(dirname(dirname(getInboxPath(toMember,rawName)))) !== resolve(teamDir)) throw new AssignmentScopeConflict();
  const first = await readDirectoryStamp(teamDir, rawName);
  let scoped: Awaited<ReturnType<typeof readScopedReviveTarget>> | undefined;
  const legacyTarget = (members: Array<Record<string, unknown>>) => {
    // Match the older config projection's single-sided identity fallback.
    const nameOf = (member: Record<string, unknown>) =>
      (typeof member.name === "string" && member.name) || (typeof member.agentId === "string" && member.agentId) || "";
    const matches = members.filter(member => member && nameOf(member) === toMember);
    if (matches.length !== 1) throw new AssignmentScopeConflict();
    const member = matches[0];
    return JSON.stringify([nameOf(member), (typeof member.agentId === "string" && member.agentId) || nameOf(member), member.joinedAt ?? null]);
  };
  let legacy: string | undefined;
  let runtimeIdentity: TeamMemberModelIdentity;
  const legacyIdentity = async (config: Record<string, unknown>): Promise<TeamMemberModelIdentity> => {
    if (typeof config.createdAt !== "number" || !Number.isFinite(config.createdAt) ||
        (config.leadSessionId !== undefined && typeof config.leadSessionId !== "string")) throw Error();
    const leadSessionId = await resolveTeamLeadSession(teamDirName);
    if (!leadSessionId || leadSessionId === "unknown-session") throw Error();
    const incarnationId = createHash("sha256").update(JSON.stringify([
      rawName, config.leadSessionId ?? "", config.createdAt,
    ])).digest("hex");
    const identity = {leadSessionId, incarnationId};
    // Legacy configs may contain the real lead. Inferred leads must satisfy
    // the strict plan/current-lifecycle identity proof, not a permissive
    // best-effort session lookup on corrupt evidence.
    if (config.leadSessionId !== leadSessionId) {
      await verifyTeamMemberOperationScope(teamDirName, identity, undefined, config, undefined, rawName);
    }
    return identity;
  };
  try {
    if (client) {
      scoped = await readScopedReviveTarget({ teamName: teamDirName, identity: client.identity,
        expectedRawName: rawName, target: client.target });
      if (scoped.sessionId !== client.target.expectedSessionId) throw Error();
      runtimeIdentity = client.identity;
    } else {
      legacy = legacyTarget(first.members);
      runtimeIdentity = await legacyIdentity(first.config);
    }
  } catch { throw new AssignmentScopeConflict(); }
  const record: AssignmentScopeRecord | undefined = client && scoped ? {
    incarnationId: client.identity.incarnationId, leadSessionId: client.identity.leadSessionId,
    planId: scoped.planId, memberId: client.target.memberId, expectedSessionId: client.target.expectedSessionId,
    generation: scoped.generation, origin: scoped.origin, joinedAt: scoped.joinedAt,
  } : undefined;
  // Snapshot at admission, including a blocked state. Only an exact prior
  // receipt may be read in that state; no queued operation becomes a new
  // effect merely because a pause/resume happened while it waited.
  const admissionRuntime = await readDispatchRuntime(teamDir, rawName, runtimeIdentity).catch(() => null);
  // The originating operation's running epoch remains pinned even if a
  // legitimate stop/wake changes lifecycle generation and the target must
  // be re-observed. Receipt-only readers do not need execution admission.
  const verifyRuntime=async(checkDirectoryFirst=true)=>{
    if (checkDirectoryFirst&&(await readDirectoryStamp(teamDir,rawName)).stamp !== first.stamp) throw new AssignmentScopeConflict();
    if (!admissionRuntime) throw new AssignmentRuntimeBlocked();
    const currentRuntime=await readDispatchRuntime(teamDir,rawName,runtimeIdentity);
    if(currentRuntime.snapshot!==admissionRuntime.snapshot)throw new AssignmentRuntimeBlocked();
    if ((await readDirectoryStamp(teamDir,rawName)).stamp !== first.stamp) throw new AssignmentScopeConflict();
  };
  const assertRuntimeCurrent=()=>verifyRuntime();
  const assertCurrent = async (phase: "effect" | "receipt" = "effect") => {
    try {
      const current = await readDirectoryStamp(teamDir, rawName);
      if (current.stamp !== first.stamp) throw Error();
      if (client && scoped) {
        const next = await readScopedReviveTarget({ teamName: teamDirName, identity: client.identity,
          expectedPlanId: scoped.planId, expectedRawName: rawName, target: client.target });
        if (next.origin !== scoped.origin || next.joinedAt !== scoped.joinedAt ||
            next.sessionId !== scoped.sessionId || next.lifecyclePresent !== scoped.lifecyclePresent ||
            (phase === "effect" && (next.generation !== scoped.generation || next.status !== scoped.status))) throw Error();
      } else {
        if (legacyTarget(current.members) !== legacy) throw Error();
        const currentIdentity = await legacyIdentity(current.config);
        if (currentIdentity.leadSessionId !== runtimeIdentity.leadSessionId ||
            currentIdentity.incarnationId !== runtimeIdentity.incarnationId) throw Error();
      }
      if ((await readDirectoryStamp(teamDir,rawName)).stamp !== first.stamp) throw Error();
    } catch { throw new AssignmentScopeConflict(); }
    if(phase==="effect")await verifyRuntime(false);
  };
  await assertCurrent("receipt");
  return { record, assertCurrent, assertRuntimeCurrent, strictTarget: !!client, expectedSessionId: record?.expectedSessionId,
    expectedGeneration: scoped?.generation, expectedStatus: scoped?.status };
}
