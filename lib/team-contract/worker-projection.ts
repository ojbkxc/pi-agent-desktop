/**
 * Versioned, runtime-independent read model. This wire shape is deliberately
 * separate from Pi turn/session state and from the current desktop writer.
 * Null IDs (legacy-only) mean the corresponding identity is unproven.
 */
export const TEAM_EXECUTION_SCHEMA_VERSION = 1 as const;
export const DELIVERY_STATES = ["unknown", "pending", "sent", "not_sent", "uncertain"] as const;
export const HOST_STATES = ["unknown", "alive", "unreachable", "exited"] as const;
export const ACTIVITY_STATES = ["unknown", "idle", "working", "blocked"] as const;
export const ACCEPTANCE_STATES = ["unknown", "pending", "accepted", "rejected"] as const;

export type DeliveryState = typeof DELIVERY_STATES[number];
export type HostState = typeof HOST_STATES[number];
export type ActivityState = typeof ACTIVITY_STATES[number];
export type AcceptanceState = typeof ACCEPTANCE_STATES[number];

export interface WorkerProjectionV1 {
  workerId: string;
  taskId: string | null;
  assignmentId: string | null;
  attemptId: string | null;
  delivery: DeliveryState;
  host: HostState;
  activity: ActivityState;
  resultId: string | null;
  acceptance: AcceptanceState;
  reviewerId: string | null;
}

export interface TeamExecutionSnapshotV1 {
  schemaVersion: typeof TEAM_EXECUTION_SCHEMA_VERSION;
  teamId: string;
  incarnationId: string | null;
  /** Native execution-domain revision, never a legacy plan revision. */
  revision: number | null;
  workers: WorkerProjectionV1[];
}

export class TeamExecutionContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamExecutionContractError";
  }
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TeamExecutionContractError(`${field}: expected object`);
  }
  return value as Record<string, unknown>;
}

function checkKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  if (Object.keys(value).length !== keys.length || keys.some((key) => !Object.hasOwn(value, key))) {
    throw new TeamExecutionContractError(`${field}: unexpected or missing fields`);
  }
}

function id(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TeamExecutionContractError(`${field}: expected nonempty identity`);
  }
  return value;
}

function nullableId(value: unknown, field: string): string | null {
  return value === null ? null : id(value, field);
}

function literal<T extends string>(value: unknown, allowed: readonly T[], field: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new TeamExecutionContractError(`${field}: unsupported state`);
  }
  return value as T;
}

function worker(value: unknown, index: number): WorkerProjectionV1 {
  const field = `workers[${index}]`;
  const raw = record(value, field);
  checkKeys(raw, ["workerId", "taskId", "assignmentId", "attemptId", "delivery", "host", "activity", "resultId", "acceptance", "reviewerId"], field);
  const row: WorkerProjectionV1 = {
    workerId: id(raw.workerId, `${field}.workerId`),
    taskId: nullableId(raw.taskId, `${field}.taskId`),
    assignmentId: nullableId(raw.assignmentId, `${field}.assignmentId`),
    attemptId: nullableId(raw.attemptId, `${field}.attemptId`),
    delivery: literal(raw.delivery, DELIVERY_STATES, `${field}.delivery`),
    host: literal(raw.host, HOST_STATES, `${field}.host`),
    activity: literal(raw.activity, ACTIVITY_STATES, `${field}.activity`),
    resultId: nullableId(raw.resultId, `${field}.resultId`),
    acceptance: literal(raw.acceptance, ACCEPTANCE_STATES, `${field}.acceptance`),
    reviewerId: nullableId(raw.reviewerId, `${field}.reviewerId`),
  };
  if ((row.taskId === null) !== (row.assignmentId === null) || (row.attemptId !== null && row.assignmentId === null)) {
    throw new TeamExecutionContractError(`${field}: inconsistent task/assignment/attempt identity`);
  }
  if ((row.acceptance === "accepted" || row.acceptance === "rejected")
    && (!row.attemptId || !row.resultId || !row.reviewerId || row.reviewerId === row.workerId)) {
    throw new TeamExecutionContractError(`${field}: independent decision requires an identified result and distinct reviewer`);
  }
  if (row.acceptance === "pending" && (!row.attemptId || !row.resultId)) {
    throw new TeamExecutionContractError(`${field}: pending review requires an identified result`);
  }
  if ((row.acceptance === "unknown" || row.acceptance === "pending") && row.reviewerId !== null) {
    throw new TeamExecutionContractError(`${field}: no completed decision from the reviewer`);
  }
  return row;
}

/** Decode untrusted IPC/JSON. Unsupported versions and ambiguous rows fail
 * visibly rather than returning an empty successful snapshot. */
export function decodeTeamExecutionSnapshot(value: unknown): TeamExecutionSnapshotV1 {
  const raw = record(value, "snapshot");
  if (raw.schemaVersion !== TEAM_EXECUTION_SCHEMA_VERSION) {
    throw new TeamExecutionContractError("snapshot.schemaVersion: unsupported version");
  }
  checkKeys(raw, ["schemaVersion", "teamId", "incarnationId", "revision", "workers"], "snapshot");
  const incarnationId = nullableId(raw.incarnationId, "snapshot.incarnationId");
  const revision = raw.revision;
  if (revision !== null && (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || incarnationId === null)) {
    throw new TeamExecutionContractError("snapshot.revision: expected safe nonnegative revision with incarnation identity");
  }
  if (!Array.isArray(raw.workers)) throw new TeamExecutionContractError("snapshot.workers: expected array");
  const attempts = new Set<string>();
  const rows = new Set<string>();
  const workers = raw.workers.map((value, index) => {
    const row = worker(value, index);
    if (revision !== null && !row.attemptId) {
      throw new TeamExecutionContractError("snapshot.workers: native revision requires identified attempts");
    }
    const rowKey = JSON.stringify([row.workerId, row.taskId, row.assignmentId, row.attemptId]);
    if (rows.has(rowKey) || (row.attemptId !== null && attempts.has(row.attemptId))) {
      throw new TeamExecutionContractError("snapshot.workers: duplicate row or attempt identity");
    }
    rows.add(rowKey);
    if (row.attemptId !== null) attempts.add(row.attemptId);
    return row;
  });
  return { schemaVersion: TEAM_EXECUTION_SCHEMA_VERSION, teamId: id(raw.teamId, "snapshot.teamId"), incarnationId, revision, workers };
}
