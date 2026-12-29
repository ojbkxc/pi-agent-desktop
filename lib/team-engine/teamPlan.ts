/**
 * Team plan schema & types (zero-dependency replacement for zod/v4).
 * Preserves unknown fields on objects (.passthrough() semantics) for forward compatibility.
 */

export function isValidTeamMemberName(name: string): boolean {
  return /^[\p{L}\p{N}_-]+$/u.test(name) && name !== "team-lead";
}

export type TeamPlanState =
  | "draft"
  | "review_pending"
  | "launching"
  | "running"
  | "launch_failed"
  | "cancelled"
  | "interrupted";

export interface TeamPlanRuntime {
  providerId: string;
  modelId: string;
  effortLevel?: string;
  [key: string]: unknown;
}

export type TeamPlanAgentSourceIdentity =
  | { kind: "file"; path: string; sha256: string; [key: string]: unknown }
  | { kind: "builtin"; [key: string]: unknown }
  | { kind: "session"; [key: string]: unknown };

export interface TeamPlanAgentSnapshot {
  systemPrompt: string;
  tools?: string[];
  disallowedTools?: string[];
  effortLevel?: string;
  agentType?: string;
  source?: string;
  sourceIdentity?: TeamPlanAgentSourceIdentity;
  description?: string;
  model?: string;
  provider?: string;
  permissionMode?: string;
  skills?: string[];
  memory?: string;
  hooks?: unknown;
  maxTurns?: number;
  omitClaudeMd?: boolean;
  mcpServers?: unknown;
  initialPrompt?: string;
  isolation?: string;
  configurationError?: string;
  [key: string]: unknown;
}

export interface TeamPlanMember {
  id: string;
  name: string;
  agentType: string;
  prompt: string;
  runtime: TeamPlanRuntime;
  suggestedRuntime?: TeamPlanRuntime;
  reason?: string;
  difficulty?: "low" | "medium" | "high";
  isolation?: "worktree";
  runtimeSource?: string;
  providerName?: string;
  agentSnapshot?: TeamPlanAgentSnapshot;
  [key: string]: unknown;
}

export interface TeamPlanTask {
  id: string;
  subject: string;
  description?: string;
  ownerId?: string;
  dependencies: string[];
  [key: string]: unknown;
}

export interface TeamPlanApprovedSnapshot {
  revision: number;
  members: TeamPlanMember[];
  tasks: TeamPlanTask[];
  leaderRuntime: TeamPlanRuntime;
  approvedAt: number;
  requestId: string;
  [key: string]: unknown;
}

export interface TeamPlanLaunch {
  status: "pending" | "running" | "failed";
  error?: string;
  memberIds?: Record<string, string>;
  [key: string]: unknown;
}

export interface TeamPlanRecord {
  schemaVersion: 1;
  planId: string;
  sessionId: string;
  teamName: string;
  incarnationId: string;
  revision: number;
  state: TeamPlanState;
  workDir: string;
  leaderRuntime: TeamPlanRuntime;
  agentCatalog?: Record<string, TeamPlanAgentSnapshot>;
  members: TeamPlanMember[];
  tasks: TeamPlanTask[];
  createdAt: number;
  updatedAt: number;
  parentPlanId?: string;
  feedback?: string;
  approvedSnapshot?: TeamPlanApprovedSnapshot;
  launch?: TeamPlanLaunch;
  [key: string]: unknown;
}

export type TeamPlanIdentity = Pick<TeamPlanRecord, "planId" | "sessionId" | "incarnationId"> & {
  expectedRevision: number;
};

export type TeamPlanPatch = Partial<
  Pick<TeamPlanRecord, "members" | "tasks" | "leaderRuntime" | "feedback" | "agentCatalog">
>;

export type TeamPlanAction = TeamPlanIdentity & { requestId: string; feedback?: string };

const VALID_STATES = new Set<string>([
  "draft",
  "review_pending",
  "launching",
  "running",
  "launch_failed",
  "cancelled",
  "interrupted",
]);

const VALID_LAUNCH_STATUSES = new Set<string>(["pending", "running", "failed"]);
const VALID_DIFFICULTIES = new Set<string>(["low", "medium", "high"]);

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyStr(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPosInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function validateRuntime(value: unknown, path: string): TeamPlanRuntime {
  if (!isObj(value)) throw new Error(`${path}: expected object`);
  if (!isNonEmptyStr(value.providerId)) throw new Error(`${path}.providerId: expected non-empty string`);
  if (!isNonEmptyStr(value.modelId)) throw new Error(`${path}.modelId: expected non-empty string`);
  if (value.effortLevel !== undefined && typeof value.effortLevel !== "string") {
    throw new Error(`${path}.effortLevel: expected string`);
  }
  return value as TeamPlanRuntime;
}

function validateAgentSnapshot(value: unknown, path: string): TeamPlanAgentSnapshot {
  if (!isObj(value)) throw new Error(`${path}: expected object`);
  if (typeof value.systemPrompt !== "string") throw new Error(`${path}.systemPrompt: expected string`);
  if (value.sourceIdentity !== undefined) {
    if (!isObj(value.sourceIdentity) || typeof value.sourceIdentity.kind !== "string") {
      throw new Error(`${path}.sourceIdentity: invalid`);
    }
    const kind = value.sourceIdentity.kind;
    if (kind === "file") {
      if (!isNonEmptyStr(value.sourceIdentity.path)) {
        throw new Error(`${path}.sourceIdentity.path: expected non-empty string`);
      }
      if (typeof value.sourceIdentity.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sourceIdentity.sha256)) {
        throw new Error(`${path}.sourceIdentity.sha256: expected sha256 hex`);
      }
    } else if (kind !== "builtin" && kind !== "session") {
      throw new Error(`${path}.sourceIdentity.kind: unsupported kind "${kind}"`);
    }
  }
  return value as TeamPlanAgentSnapshot;
}

function validateMember(value: unknown, path: string): TeamPlanMember {
  if (!isObj(value)) throw new Error(`${path}: expected object`);
  if (!isNonEmptyStr(value.id)) throw new Error(`${path}.id: expected non-empty string`);
  if (!isNonEmptyStr(value.name)) throw new Error(`${path}.name: expected non-empty string`);
  if (!isNonEmptyStr(value.agentType)) throw new Error(`${path}.agentType: expected non-empty string`);
  if (!isNonEmptyStr(value.prompt)) throw new Error(`${path}.prompt: expected non-empty string`);
  validateRuntime(value.runtime, `${path}.runtime`);
  if (value.suggestedRuntime !== undefined) validateRuntime(value.suggestedRuntime, `${path}.suggestedRuntime`);
  if (value.difficulty !== undefined && !VALID_DIFFICULTIES.has(String(value.difficulty))) {
    throw new Error(`${path}.difficulty: expected low | medium | high`);
  }
  if (value.isolation !== undefined && value.isolation !== "worktree") {
    throw new Error(`${path}.isolation: expected "worktree"`);
  }
  if (value.agentSnapshot !== undefined) validateAgentSnapshot(value.agentSnapshot, `${path}.agentSnapshot`);
  return value as TeamPlanMember;
}

function validateTask(value: unknown, path: string): TeamPlanTask {
  if (!isObj(value)) throw new Error(`${path}: expected object`);
  if (!isNonEmptyStr(value.id)) throw new Error(`${path}.id: expected non-empty string`);
  if (!isNonEmptyStr(value.subject)) throw new Error(`${path}.subject: expected non-empty string`);
  if (!isStringArray(value.dependencies)) throw new Error(`${path}.dependencies: expected string[]`);
  if (value.description !== undefined && typeof value.description !== "string") {
    throw new Error(`${path}.description: expected string`);
  }
  if (value.ownerId !== undefined && typeof value.ownerId !== "string") {
    throw new Error(`${path}.ownerId: expected string`);
  }
  return value as TeamPlanTask;
}

export function parseTeamPlanRecord(raw: unknown): TeamPlanRecord {
  if (!isObj(raw)) throw new Error("plan: expected object");
  if (raw.schemaVersion !== 1) throw new Error("plan.schemaVersion: expected 1");
  if (!isNonEmptyStr(raw.planId)) throw new Error("plan.planId: expected non-empty string");
  if (!isNonEmptyStr(raw.sessionId)) throw new Error("plan.sessionId: expected non-empty string");
  if (!isNonEmptyStr(raw.teamName)) throw new Error("plan.teamName: expected non-empty string");
  if (!isNonEmptyStr(raw.incarnationId)) throw new Error("plan.incarnationId: expected non-empty string");
  if (!isPosInt(raw.revision)) throw new Error("plan.revision: expected positive integer");
  if (typeof raw.state !== "string" || !VALID_STATES.has(raw.state)) {
    throw new Error(`plan.state: invalid state "${String(raw.state)}"`);
  }
  if (!isNonEmptyStr(raw.workDir)) throw new Error("plan.workDir: expected non-empty string");
  validateRuntime(raw.leaderRuntime, "plan.leaderRuntime");
  if (raw.agentCatalog !== undefined) {
    if (!isObj(raw.agentCatalog)) throw new Error("plan.agentCatalog: expected object");
    for (const [k, v] of Object.entries(raw.agentCatalog)) {
      validateAgentSnapshot(v, `plan.agentCatalog.${k}`);
    }
  }
  if (!Array.isArray(raw.members)) throw new Error("plan.members: expected array");
  raw.members.forEach((m, i) => validateMember(m, `plan.members[${i}]`));
  if (!Array.isArray(raw.tasks)) throw new Error("plan.tasks: expected array");
  raw.tasks.forEach((t, i) => validateTask(t, `plan.tasks[${i}]`));
  if (!isFiniteNum(raw.createdAt)) throw new Error("plan.createdAt: expected number");
  if (!isFiniteNum(raw.updatedAt)) throw new Error("plan.updatedAt: expected number");
  if (raw.approvedSnapshot !== undefined) {
    const snap = raw.approvedSnapshot;
    if (!isObj(snap)) throw new Error("plan.approvedSnapshot: expected object");
    if (!isPosInt(snap.revision)) throw new Error("plan.approvedSnapshot.revision: expected positive integer");
    if (!isNonEmptyStr(snap.requestId)) throw new Error("plan.approvedSnapshot.requestId: expected non-empty string");
    if (!isFiniteNum(snap.approvedAt)) throw new Error("plan.approvedSnapshot.approvedAt: expected number");
    validateRuntime(snap.leaderRuntime, "plan.approvedSnapshot.leaderRuntime");
    if (!Array.isArray(snap.members)) throw new Error("plan.approvedSnapshot.members: expected array");
    snap.members.forEach((m, i) => validateMember(m, `plan.approvedSnapshot.members[${i}]`));
    if (!Array.isArray(snap.tasks)) throw new Error("plan.approvedSnapshot.tasks: expected array");
    snap.tasks.forEach((t, i) => validateTask(t, `plan.approvedSnapshot.tasks[${i}]`));
  }
  if (raw.launch !== undefined) {
    if (!isObj(raw.launch)) throw new Error("plan.launch: expected object");
    if (typeof raw.launch.status !== "string" || !VALID_LAUNCH_STATUSES.has(raw.launch.status)) {
      throw new Error(`plan.launch.status: invalid status "${String(raw.launch.status)}"`);
    }
  }
  return raw as TeamPlanRecord;
}

export function safeParseTeamPlanRecord(
  raw: unknown,
): { success: true; data: TeamPlanRecord } | { success: false; error: string } {
  try {
    return { success: true, data: parseTeamPlanRecord(raw) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}
