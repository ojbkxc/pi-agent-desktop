/**
 * Team file helpers — internalized from pi-team with B2 merged-roster & upsert helpers.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as lockfile from "proper-lockfile";
import { getTeamsDir, TEAM_LEAD_NAME } from "./constants";

export type TeamAllowedPath = {
  path: string;
  toolName: string;
  addedBy: string;
  addedAt: number;
};

export type TeamFileMember = {
  agentId: string;
  name: string;
  agentType?: string;
  model?: string;
  providerId?: string | null;
  providerName?: string;
  effortLevel?: string;
  isolation?: "worktree";
  planMemberId?: string;
  terminated?: boolean;
  prompt?: string;
  color?: string;
  planModeRequired?: boolean;
  joinedAt: number;
  cwd: string;
  worktreePath?: string;
  sessionId?: string;
  subscriptions: string[];
  isActive?: boolean;
  mode?: string;
  lastError?: string;
  autoRetry?: { attempt: number; max: number; nextAt: number };
  awaitingDependencies?: boolean;
};

export type TeamFile = {
  reviewRequired?: boolean;
  name: string;
  description?: string;
  createdAt: number;
  leadAgentId: string;
  leadSessionId?: string;
  hiddenPaneIds?: string[];
  teamAllowedPaths?: TeamAllowedPath[];
  members: TeamFileMember[];
};

export function isValidTeamFile(value: unknown): value is TeamFile {
  return (
    typeof value === "object"
    && value !== null
    && Array.isArray((value as Partial<TeamFile>).members)
  );
}

export function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, "-").toLowerCase();
}

export function sanitizeAgentName(name: string): string {
  return name.replace(/@/g, "-");
}

export function sanitizePathComponent(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^\.+/, "");
}

export function getTeamDir(teamName: string): string {
  return join(getTeamsDir(), sanitizeName(teamName));
}

export function getTeamFilePath(teamName: string): string {
  return join(getTeamDir(teamName), "config.json");
}

function getErrnoCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" ? code : undefined;
}

function logDebug(message: string): void {
  if (process.env.PI_TEAM_DEBUG) console.error(`[team-engine] ${message}`);
}

export function readTeamFile(teamName: string): TeamFile | null {
  try {
    const content = readFileSync(getTeamFilePath(teamName), "utf-8");
    const parsed: unknown = JSON.parse(content);
    return isValidTeamFile(parsed) ? parsed : null;
  } catch (e) {
    if (getErrnoCode(e) === "ENOENT") return null;
    logDebug(`Failed to read team file for ${teamName}: ${e}`);
    return null;
  }
}

export async function readTeamFileAsync(teamName: string): Promise<TeamFile | null> {
  try {
    const content = await readFile(getTeamFilePath(teamName), "utf-8");
    const parsed: unknown = JSON.parse(content);
    return isValidTeamFile(parsed) ? parsed : null;
  } catch (e) {
    if (getErrnoCode(e) === "ENOENT") return null;
    logDebug(`Failed to read team file for ${teamName}: ${e}`);
    return null;
  }
}

/** 读取某个目录名/团队名对应的展示名（config.json 的原始 name）。 */
export async function getTeamDisplayName(teamName: string): Promise<string | null> {
  const team = await readTeamFileAsync(teamName);
  const raw = typeof team?.name === "string" ? team.name.trim() : "";
  return raw || null;
}

export async function listLeadTeamMemberIdentities(leadSessionId: string): Promise<string[]> {
  let teamNames: string[];
  try {
    teamNames = await readdir(getTeamsDir());
  } catch {
    return [];
  }
  const identities: string[] = [];
  for (const teamName of teamNames) {
    const team = readTeamFile(teamName);
    if (team?.leadSessionId !== leadSessionId) continue;
    for (const member of team.members) {
      if (member.name === TEAM_LEAD_NAME) continue;
      identities.push(member.name, member.agentId);
      if (member.sessionId) identities.push(member.sessionId);
    }
  }
  return identities;
}

async function replaceTeamFileAsync(teamName: string, content: string): Promise<void> {
  const targetPath = getTeamFilePath(teamName);
  const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, content, {
      encoding: "utf-8",
      flag: "wx",
      mode: 0o600,
    });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporaryPath, targetPath);
        break;
      } catch (error) {
        if (
          process.platform !== "win32"
          || attempt >= 10
          || !["EPERM", "EACCES", "EBUSY"].includes(getErrnoCode(error) ?? "")
        ) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(25 * 2 ** attempt, 500)));
      }
    }
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function withTeamFileLock<T>(teamName: string, action: () => Promise<T>): Promise<T> {
  const teamFilePath = getTeamFilePath(teamName);
  const release = await lockfile.lock(teamFilePath, {
    lockfilePath: `${teamFilePath}.lock`,
    realpath: false,
    retries: { retries: 10, minTimeout: 5, maxTimeout: 100 },
  });
  try {
    return await action();
  } finally {
    await release().catch(() => {});
  }
}

export async function writeTeamFileAsync(teamName: string, teamFile: TeamFile): Promise<void> {
  const teamDir = getTeamDir(teamName);
  await mkdir(teamDir, { recursive: true });
  await withTeamFileLock(teamName, () =>
    replaceTeamFileAsync(teamName, JSON.stringify(teamFile, null, 2)),
  );
}

export class TeamFileNotFoundError extends Error {
  constructor(teamName: string) {
    super(`Team "${teamName}" does not exist`);
  }
}

export async function mutateTeamFileAsync(
  teamName: string,
  mutator: (teamFile: TeamFile) => TeamFile | void,
): Promise<TeamFile> {
  try {
    await access(getTeamDir(teamName));
    return await withTeamFileLock(teamName, async () => {
      const current = await readTeamFileAsync(teamName);
      if (!isValidTeamFile(current)) {
        throw new TeamFileNotFoundError(teamName);
      }
      const previousContent = JSON.stringify(current, null, 2);
      const next = mutator(current) ?? current;
      const nextContent = JSON.stringify(next, null, 2);
      if (nextContent !== previousContent) {
        await replaceTeamFileAsync(teamName, nextContent);
      }
      return next;
    });
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") throw new TeamFileNotFoundError(teamName);
    throw error;
  }
}

/**
 * B2: 把 launch 派发的成员幂等写进 config.json（在 config.json.lock 内）。
 * 已存在同名成员时仅补齐缺失字段或更新 sessionId/model/isolation。
 */
export async function upsertTeamMemberAsync(
  teamName: string,
  member: Partial<TeamFileMember> & { name: string },
): Promise<TeamFile> {
  return mutateTeamFileAsync(teamName, (teamFile) => {
    const index = teamFile.members.findIndex((entry) => entry.name === member.name);
    if (index >= 0) {
      const existing = teamFile.members[index]!;
      teamFile.members[index] = {
        ...existing,
        ...(member.agentType ? { agentType: member.agentType } : {}),
        ...(member.model !== undefined ? { model: member.model } : {}),
        ...(member.providerId !== undefined ? { providerId: member.providerId } : {}),
        ...(member.effortLevel !== undefined ? { effortLevel: member.effortLevel } : {}),
        ...(member.isolation ? { isolation: member.isolation } : {}),
        ...(member.sessionId ? { sessionId: member.sessionId } : {}),
        ...(member.prompt !== undefined ? { prompt: member.prompt } : {}),
        ...(member.planMemberId ? { planMemberId: member.planMemberId } : {}),
        isActive: member.isActive ?? existing.isActive ?? true,
      };
      return teamFile;
    }
    const now = Date.now();
    teamFile.members.push({
      agentId: member.agentId || `${member.name}-${now}`,
      name: member.name,
      ...(member.agentType ? { agentType: member.agentType } : {}),
      ...(member.model ? { model: member.model } : {}),
      ...(member.providerId !== undefined ? { providerId: member.providerId } : {}),
      ...(member.effortLevel ? { effortLevel: member.effortLevel } : {}),
      ...(member.isolation ? { isolation: member.isolation } : {}),
      ...(member.planMemberId ? { planMemberId: member.planMemberId } : {}),
      ...(member.prompt ? { prompt: member.prompt } : {}),
      ...(member.sessionId ? { sessionId: member.sessionId } : {}),
      joinedAt: member.joinedAt ?? now,
      cwd: member.cwd ?? "",
      subscriptions: member.subscriptions ?? [],
      isActive: member.isActive ?? true,
    });
    return teamFile;
  });
}

/**
 * B2: 读取「config.members ∪ plan.members ∪ plan.approvedSnapshot.members」的合并成员名列表。
 * 工具侧（team_message / team_status / team_ticket subscribe / team_delete / team_stop / 配额）
 * 统一走这份口径，消除 plan 独有成员在工具侧不可见的缺口。
 */
export async function readMergedMemberNames(teamName: string): Promise<string[]> {
  const names = new Set<string>();
  const team = await readTeamFileAsync(teamName);
  if (team) {
    for (const member of team.members) {
      if (member.name) names.add(member.name);
    }
  }
  try {
    const raw = await readFile(join(getTeamDir(teamName), "plan.json"), "utf-8");
    const plan = JSON.parse(raw) as {
      members?: Array<{ name?: unknown }>;
      approvedSnapshot?: { members?: Array<{ name?: unknown }> };
    };
    for (const list of [plan?.members, plan?.approvedSnapshot?.members]) {
      if (!Array.isArray(list)) continue;
      for (const member of list) {
        if (member && typeof member.name === "string" && member.name) names.add(member.name);
      }
    }
  } catch {
    // 无 plan.json 或损坏时仅返回 config 名册
  }
  return [...names];
}

async function mutateExistingTeamFileAsync(
  teamName: string,
  mutator: (teamFile: TeamFile) => boolean,
): Promise<boolean> {
  let result = false;
  try {
    await mutateTeamFileAsync(teamName, (teamFile) => {
      result = mutator(teamFile);
    });
    return result;
  } catch (error) {
    if (error instanceof TeamFileNotFoundError) return false;
    throw error;
  }
}

export async function removeTeammateFromTeamFile(
  teamName: string,
  identifier: { agentId?: string; name?: string },
): Promise<boolean> {
  const identifierStr = identifier.agentId || identifier.name;
  if (!identifierStr) return false;
  return mutateExistingTeamFileAsync(teamName, (teamFile) => {
    const originalLength = teamFile.members.length;
    teamFile.members = teamFile.members.filter((m) => {
      if (identifier.agentId && m.agentId === identifier.agentId) return false;
      if (identifier.name && m.name === identifier.name) return false;
      return true;
    });
    return teamFile.members.length !== originalLength;
  });
}

export async function setMemberActive(
  teamName: string,
  memberName: string,
  isActive: boolean,
): Promise<void> {
  await mutateTeamFileAsync(teamName, (teamFile) => {
    const member = teamFile.members.find((m) => m.name === memberName);
    if (!member || member.isActive === isActive) return;
    return {
      ...teamFile,
      members: teamFile.members.map((current) =>
        current.name === memberName ? { ...current, isActive } : current,
      ),
    };
  });
}

export async function setMemberMode(
  teamName: string,
  memberName: string,
  mode: string,
): Promise<boolean> {
  return mutateExistingTeamFileAsync(teamName, (teamFile) => {
    const member = teamFile.members.find((m) => m.name === memberName);
    if (!member) return false;
    if (member.mode === mode) return true;
    teamFile.members = teamFile.members.map((m) =>
      m.name === memberName ? { ...m, mode } : m,
    );
    return true;
  });
}

export async function listTeamNames(): Promise<string[]> {
  try {
    return await readdir(getTeamsDir());
  } catch {
    return [];
  }
}

export async function deleteTeamDir(teamName: string): Promise<void> {
  const teamDir = getTeamDir(teamName);
  await rm(teamDir, { recursive: true, force: true });
}
