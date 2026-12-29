/**
 * Team plan store — zero-dependency replacement for pi-team's zod-backed store.
 * Preserves full compatibility with existing plan.json files (including legacy unknown-session teams).
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import * as lockfile from "proper-lockfile";
import {
  isValidTeamMemberName,
  parseTeamPlanRecord,
  safeParseTeamPlanRecord,
  type TeamPlanIdentity,
  type TeamPlanMember,
  type TeamPlanPatch,
  type TeamPlanRecord,
  type TeamPlanRuntime,
} from "./teamPlan";
import { getTeamsDir } from "./constants";
import { getTeamDir, readTeamFileAsync } from "./teamHelpers";

export class TeamPlanError extends Error {
  status: number;
  constructor(message: string, status = 409) {
    super(message);
    this.status = status;
  }
}

const planPath = (name: string) => join(getTeamDir(name), "plan.json");

async function locked<T>(teamName: string, run: () => Promise<T>): Promise<T> {
  const path = planPath(teamName);
  await mkdir(getTeamDir(teamName), { recursive: true });
  const release = await lockfile.lock(path, {
    lockfilePath: `${path}.lock`,
    realpath: false,
    retries: { retries: 10, minTimeout: 5, maxTimeout: 100 },
  });
  try {
    return await run();
  } finally {
    await release().catch(() => {});
  }
}

async function incarnation(teamName: string, sessionId: string): Promise<string> {
  const team = await readTeamFileAsync(teamName);
  if (!team) throw new TeamPlanError("Team does not belong to this session", 404);
  const storedLead = team.leadSessionId;
  // B1: 真实 sessionId 必须严格匹配；遗留 'unknown-session' 占位团队仅在同会话上下文/兼容读时放行。
  if (storedLead && storedLead !== "unknown-session" && storedLead !== sessionId) {
    throw new TeamPlanError("Team does not belong to this session", 404);
  }
  return createHash("sha256")
    .update(JSON.stringify([team.name, storedLead ?? "", team.createdAt]))
    .digest("hex");
}

export async function readTeamPlan(teamName: string): Promise<TeamPlanRecord | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(planPath(teamName), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = safeParseTeamPlanRecord(raw);
  if (!parsed.success) throw new TeamPlanError("Unsupported or invalid persisted team plan", 409);
  return parsed.data;
}

async function writePlan(plan: TeamPlanRecord, path = planPath(plan.teamName)): Promise<void> {
  await mkdir(getTeamDir(plan.teamName), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(parseTeamPlanRecord(plan), null, 2));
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
        ) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(25 * 2 ** attempt, 500)));
      }
    }
  } finally {
    await unlink(temp).catch(() => {});
  }
}

export function validateTeamPlanGraph(
  plan: Pick<TeamPlanRecord, "members" | "tasks">,
  runnable = false,
): void {
  for (const member of plan.members) {
    if (!isValidTeamMemberName(member.name)) {
      throw new TeamPlanError(
        `Invalid teammate name: ${member.name}. Use letters, numbers, underscores or hyphens; "team-lead" is reserved.`,
        400,
      );
    }
  }
  const memberIds = new Set(plan.members.map((member) => member.id));
  const names = new Set(plan.members.map((member) => member.name));
  const tasks = new Map(plan.tasks.map((task) => [task.id, task]));
  if (memberIds.size !== plan.members.length || names.size !== plan.members.length || tasks.size !== plan.tasks.length) {
    throw new TeamPlanError("Member names and IDs and task IDs must be unique", 400);
  }
  if (runnable && (plan.members.length === 0 || plan.tasks.length === 0)) {
    throw new TeamPlanError("Plan needs members and assigned tasks", 400);
  }
  if (runnable && plan.members.some((member) => !plan.tasks.some((task) => task.ownerId === member.id))) {
    throw new TeamPlanError("Every member needs an assigned task", 400);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new TeamPlanError("Task dependency cycle", 400);
    const task = tasks.get(id);
    if (!task) throw new TeamPlanError(`Unknown dependency: ${id}`, 400);
    if (runnable && !task.ownerId) throw new TeamPlanError("Every task needs an assigned member", 400);
    if (task.ownerId && !memberIds.has(task.ownerId)) throw new TeamPlanError(`Unknown task owner: ${task.ownerId}`, 400);
    visiting.add(id);
    task.dependencies.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  };
  plan.tasks.forEach((task) => visit(task.id));
}

export async function ensureTeamDraft(
  teamName: string,
  sessionId: string,
  leaderRuntime: TeamPlanRuntime,
  initial: TeamPlanPatch & { workDir?: string } = {},
): Promise<TeamPlanRecord> {
  return locked(teamName, async () => {
    const incarnationId = await incarnation(teamName, sessionId);
    const existing = await readTeamPlan(teamName);
    if (existing && existing.incarnationId === incarnationId) return existing;
    const now = Date.now();
    const plan = parseTeamPlanRecord({
      schemaVersion: 1,
      planId: randomUUID(),
      sessionId,
      teamName,
      incarnationId,
      revision: 1,
      state: "draft",
      workDir: initial.workDir ?? process.cwd(),
      leaderRuntime,
      ...(initial.agentCatalog ? { agentCatalog: initial.agentCatalog } : {}),
      members: initial.members ?? [],
      tasks: initial.tasks ?? [],
      createdAt: now,
      updatedAt: now,
    });
    validateTeamPlanGraph(plan);
    await writePlan(plan);
    return plan;
  });
}

async function requireCurrent(teamName: string, identity: TeamPlanIdentity): Promise<TeamPlanRecord> {
  const plan = await readTeamPlan(teamName);
  if (
    !plan
    || plan.planId !== identity.planId
    || plan.sessionId !== identity.sessionId
    || plan.incarnationId !== identity.incarnationId
    || await incarnation(teamName, identity.sessionId) !== identity.incarnationId
  ) {
    throw new TeamPlanError("Plan identity changed; refresh before continuing");
  }
  return plan;
}

export async function mutateTeamPlan(
  teamName: string,
  identity: TeamPlanIdentity,
  update: (plan: TeamPlanRecord) => Promise<TeamPlanRecord> | TeamPlanRecord,
): Promise<TeamPlanRecord> {
  return locked(teamName, async () => {
    const plan = await requireCurrent(teamName, identity);
    if (plan.revision !== identity.expectedRevision) {
      throw new TeamPlanError("Plan changed; refresh before continuing");
    }
    const next = await update(structuredClone(plan));
    next.revision = plan.revision + 1;
    next.updatedAt = Date.now();
    validateTeamPlanGraph(next);
    await writePlan(next);
    return next;
  });
}

function preserveRuntimeExtensions(
  previous: TeamPlanRuntime | undefined,
  next: TeamPlanRuntime,
): TeamPlanRuntime {
  if (!previous) return next;
  const extensions: Record<string, unknown> = { ...previous };
  delete extensions.providerId;
  delete extensions.modelId;
  delete extensions.effortLevel;
  return { ...extensions, ...next };
}

function applyDraftPatch(
  plan: TeamPlanRecord,
  patch: TeamPlanPatch,
  preserveHumanRuntime: boolean,
): TeamPlanRecord {
  return {
    ...plan,
    ...patch,
    ...(patch.members
      ? {
          members: patch.members.map((member) => {
            const previous = plan.members.find((item) => item.id === member.id);
            return {
              ...previous,
              ...member,
              runtime: preserveRuntimeExtensions(previous?.runtime, member.runtime),
              ...(preserveHumanRuntime && previous?.runtimeSource === "human"
                ? {
                    runtime: previous.runtime,
                    runtimeSource: "human",
                    suggestedRuntime: member.suggestedRuntime ?? member.runtime,
                  }
                : {}),
            };
          }),
        }
      : {}),
    ...(patch.tasks
      ? {
          tasks: patch.tasks.map((task) => ({
            ...plan.tasks.find((previous) => previous.id === task.id),
            ...task,
          })),
        }
      : {}),
  };
}

export function replaceTeamPlan(
  teamName: string,
  identity: TeamPlanIdentity,
  patch: TeamPlanPatch,
  options: { preserveReview?: boolean } = {},
): Promise<TeamPlanRecord> {
  return mutateTeamPlan(teamName, identity, (plan) => {
    if (plan.state !== "draft" && plan.state !== "review_pending") {
      throw new TeamPlanError("Only a draft or pending review can be edited");
    }
    return {
      ...applyDraftPatch(plan, patch, !options.preserveReview),
      state: options.preserveReview ? plan.state : "draft",
    };
  });
}

export function submitTeamPlan(
  teamName: string,
  identity: TeamPlanIdentity,
  patch?: TeamPlanPatch,
): Promise<TeamPlanRecord> {
  return mutateTeamPlan(teamName, identity, (plan) => {
    if (plan.state !== "draft" && plan.state !== "review_pending") {
      throw new TeamPlanError("Plan cannot be submitted");
    }
    const next = patch ? applyDraftPatch(plan, patch, true) : plan;
    validateTeamPlanGraph(next, true);
    return { ...next, state: "review_pending" };
  });
}

export async function stageMember(teamName: string, member: TeamPlanMember): Promise<TeamPlanRecord> {
  return locked(teamName, async () => {
    let plan = await readTeamPlan(teamName);
    if (!plan) throw new TeamPlanError("Create the team draft first");
    await requireCurrent(teamName, { ...plan, expectedRevision: plan.revision });
    if (await isTeamExecutionApproved(teamName, member.name)) {
      throw new TeamPlanError(
        `A running team already has member ${member.name}. Give it more work with team_message instead; a stopped member restarts from its saved conversation when messaged.`,
      );
    }
    if (plan.state === "running") {
      await writeFile(join(getTeamDir(teamName), `plan-${plan.planId}.json`), JSON.stringify(plan, null, 2));
      plan = {
        ...plan,
        parentPlanId: plan.planId,
        planId: randomUUID(),
        revision: 0,
        state: "draft",
        members: [],
        tasks: [],
        approvedSnapshot: undefined,
        launch: undefined,
      };
    }
    if (plan.state !== "draft" && plan.state !== "review_pending") {
      throw new TeamPlanError("Plan is not editable");
    }
    const previous = plan.members.find((item) => item.id === member.id || item.name === member.name);
    const value: TeamPlanMember = {
      ...previous,
      ...member,
      runtime: preserveRuntimeExtensions(previous?.runtime, member.runtime),
      id: previous?.id ?? member.id,
      ...(previous?.runtimeSource === "human"
        ? {
            runtime: previous.runtime,
            runtimeSource: "human",
            suggestedRuntime: member.suggestedRuntime ?? member.runtime,
          }
        : {}),
    };
    plan.members = [...plan.members.filter((item) => item !== previous), value];
    plan.state = "draft";
    plan.revision += 1;
    plan.updatedAt = Date.now();
    validateTeamPlanGraph(plan);
    await writePlan(plan);
    return plan;
  });
}

/**
 * B5: 运行中团队成员换模型时，同时更新 members 与 approvedSnapshot.members，
 * 避免重启后按旧快照回退。
 */
export async function setRunningMemberRuntime(
  teamName: string,
  planId: string,
  memberIdOrName: string,
  runtime: TeamPlanRuntime,
  providerName?: string,
  scope?: { incarnationId: string; sessionId: string; memberName: string; verify: () => Promise<void> },
): Promise<TeamPlanRecord> {
  return locked(teamName, async () => {
    const current = await readTeamPlan(teamName);
    // Scoped model edits may never fall back to an archive or a replacement plan.
    if (scope && (!current || current.planId !== planId || current.incarnationId !== scope.incarnationId
      || current.sessionId !== scope.sessionId || await incarnation(teamName, scope.sessionId) !== scope.incarnationId)) {
      throw new TeamPlanError("Plan identity changed; refresh before continuing");
    }
    let plan = current?.planId === planId ? current : null;
    let path = planPath(teamName);
    if (!plan) {
      if (!/^[a-f0-9-]{36}$/i.test(planId)) throw new TeamPlanError("Team plan not found", 404);
      path = join(getTeamDir(teamName), `plan-${planId}.json`);
      try {
        plan = parseTeamPlanRecord(JSON.parse(await readFile(path, "utf8")));
      } catch {
        throw new TeamPlanError("Team plan not found", 404);
      }
    }
    if (plan.state !== "running" || !plan.approvedSnapshot) {
      throw new TeamPlanError("Only a member of a running team can change its model");
    }
    const matches = (member: TeamPlanMember) =>
      scope ? member.id === memberIdOrName && member.name === scope.memberName
        : member.id === memberIdOrName || member.name === memberIdOrName;
    if (!plan.approvedSnapshot.members.some(matches)
      || (scope && (plan.members.filter(matches).length !== 1 || plan.approvedSnapshot.members.filter(matches).length !== 1))) {
      throw new TeamPlanError("Member not found in this team", 404);
    }
    const apply = (member: TeamPlanMember): TeamPlanMember =>
      matches(member)
        ? {
            ...member,
            runtime: preserveRuntimeExtensions(member.runtime, runtime),
            ...(providerName ? { providerName } : {}),
            runtimeSource: "human",
          }
        : member;
    const next: TeamPlanRecord = {
      ...plan,
      members: plan.members.map(apply),
      approvedSnapshot: {
        ...plan.approvedSnapshot,
        members: plan.approvedSnapshot.members.map(apply),
      },
      revision: plan.revision + 1,
      updatedAt: Date.now(),
    };
    // Verify trusted lead and the live roster under the plan lock immediately
    // before the write. This does not claim an atomic cross-file transaction.
    if (scope) await scope.verify();
    await writePlan(next, path);
    return next;
  });
}

export async function findTeamPlanForSession(sessionId: string): Promise<TeamPlanRecord | null> {
  let names: string[];
  try {
    names = await readdir(getTeamsDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const plans = await Promise.all(
    names.map(async (name) => {
      let plan: TeamPlanRecord | null;
      try {
        plan = await readTeamPlan(name);
      } catch {
        return null;
      }
      if (!plan || plan.sessionId !== sessionId) return null;
      try {
        return (await incarnation(name, sessionId)) === plan.incarnationId ? plan : null;
      } catch {
        return null;
      }
    }),
  );
  return (
    plans
      .filter((plan): plan is TeamPlanRecord => plan !== null)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null
  );
}

export async function listTeamPlansAwaitingReview(): Promise<TeamPlanRecord[]> {
  let names: string[];
  try {
    names = await readdir(getTeamsDir());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const plans = await Promise.all(
    names.map(async (name) => {
      let plan: TeamPlanRecord | null;
      try {
        plan = await readTeamPlan(name);
      } catch {
        return null;
      }
      if (!plan || plan.state !== "review_pending") return null;
      try {
        return (await incarnation(name, plan.sessionId)) === plan.incarnationId ? plan : null;
      } catch {
        return null;
      }
    }),
  );
  const latest = new Map<string, TeamPlanRecord>();
  for (const plan of plans) {
    if (!plan) continue;
    const known = latest.get(plan.sessionId);
    if (!known || plan.updatedAt > known.updatedAt) latest.set(plan.sessionId, plan);
  }
  return [...latest.values()];
}

export async function isTeamExecutionApproved(teamName: string, memberName?: string): Promise<boolean> {
  const plan = await readTeamPlan(teamName);
  if (!plan) return false;
  if ((await incarnation(teamName, plan.sessionId)) !== plan.incarnationId) return false;
  if (
    (plan.state === "launching" || plan.state === "running")
    && plan.approvedSnapshot
    && (!memberName || plan.approvedSnapshot.members.some((m) => m.name === memberName || m.id === memberName))
  ) {
    return true;
  }
  let parentPlanId = memberName ? plan.parentPlanId : undefined;
  const visited = new Set<string>();
  while (parentPlanId && !visited.has(parentPlanId)) {
    visited.add(parentPlanId);
    if (!/^[a-f0-9-]{36}$/i.test(parentPlanId)) return false;
    let archived: TeamPlanRecord;
    try {
      archived = parseTeamPlanRecord(
        JSON.parse(await readFile(join(getTeamDir(teamName), `plan-${parentPlanId}.json`), "utf8")),
      );
    } catch {
      return false;
    }
    if (archived.incarnationId !== plan.incarnationId) return false;
    if (
      archived.state === "running"
      && archived.approvedSnapshot?.members.some((m) => m.name === memberName || m.id === memberName)
    ) {
      return true;
    }
    parentPlanId = archived.parentPlanId;
  }
  return false;
}

export async function approveTeamPlan(
  teamName: string,
  identity: TeamPlanIdentity,
  requestId: string,
  validated: TeamPlanRecord,
): Promise<{ plan: TeamPlanRecord; committed: boolean }> {
  if (!requestId.trim()) throw new TeamPlanError("requestId is required", 400);
  return locked(teamName, async () => {
    const plan = await requireCurrent(teamName, identity);
    if (plan.approvedSnapshot?.requestId === requestId) return { plan, committed: false };
    if (plan.revision !== identity.expectedRevision || validated.revision !== plan.revision) {
      throw new TeamPlanError("Plan changed; review it again");
    }
    if (plan.state !== "review_pending") throw new TeamPlanError("Plan is not awaiting review");
    validateTeamPlanGraph(validated, true);
    const now = Date.now();
    const next: TeamPlanRecord = {
      ...plan,
      members: validated.members,
      state: "launching",
      revision: plan.revision + 1,
      updatedAt: now,
      approvedSnapshot: {
        revision: plan.revision,
        members: structuredClone(validated.members),
        tasks: structuredClone(plan.tasks),
        leaderRuntime: structuredClone(plan.leaderRuntime),
        approvedAt: now,
        requestId,
      },
      launch: { ...plan.launch, status: "pending" },
    };
    await writePlan(next);
    return { plan: next, committed: true };
  });
}

export async function claimPlanLaunch(
  teamName: string,
): Promise<{ plan: TeamPlanRecord; members: TeamPlanMember[] } | null> {
  return locked(teamName, async () => {
    let plan: TeamPlanRecord;
    try {
      plan = parseTeamPlanRecord(JSON.parse(await readFile(planPath(teamName), "utf8")));
    } catch {
      return null;
    }
    if (plan.state !== "launching" || plan.launch?.status !== "pending") return null;
    const members = plan.approvedSnapshot?.members ?? plan.members;
    const next: TeamPlanRecord = {
      ...plan,
      revision: plan.revision + 1,
      updatedAt: Date.now(),
      launch: { ...plan.launch, status: "running" },
    };
    await writePlan(next);
    return { plan: next, members: structuredClone(members) };
  });
}

export async function completePlanLaunch(
  teamName: string,
  memberIds: Record<string, string>,
): Promise<TeamPlanRecord | null> {
  return locked(teamName, async () => {
    let plan: TeamPlanRecord;
    try {
      plan = parseTeamPlanRecord(JSON.parse(await readFile(planPath(teamName), "utf8")));
    } catch {
      return null;
    }
    if (plan.launch?.status !== "running") return null;
    const next: TeamPlanRecord = {
      ...plan,
      state: "running",
      revision: plan.revision + 1,
      updatedAt: Date.now(),
      launch: { ...plan.launch, status: "running", memberIds: { ...plan.launch.memberIds, ...memberIds } },
    };
    await writePlan(next);
    return next;
  });
}

export async function failPlanLaunch(teamName: string, error: string): Promise<TeamPlanRecord | null> {
  return locked(teamName, async () => {
    let plan: TeamPlanRecord;
    try {
      plan = parseTeamPlanRecord(JSON.parse(await readFile(planPath(teamName), "utf8")));
    } catch {
      return null;
    }
    const next: TeamPlanRecord = {
      ...plan,
      state: "launch_failed",
      revision: plan.revision + 1,
      updatedAt: Date.now(),
      launch: { ...plan.launch, status: "failed", error },
    };
    await writePlan(next);
    return next;
  });
}
