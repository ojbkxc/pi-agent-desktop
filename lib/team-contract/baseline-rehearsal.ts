/**
 * Offline, in-memory planning only. No filesystem paths, store creation, IPC,
 * real replay, worker dispatch, event synthesis, or import authority.
 * Uses staging verifier provenance, not caller-provided success flags.
 */
import type { LegacyCaptureV1 } from "./migration-plan";
import { getVerifiedStagedBaseline } from "./staged-migration";
import { decodeTeamEnvelopeJson, encodeTeamEnvelopeJson, type TeamEnvelopeV1 } from "./event-wire";

const MAX_TASKS = 4096; // intentionally below the experimental store's log cap
const MAX_WORKERS = 8192;
const MAX_GRAPH_EDGES = 32768;
const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const FIXTURE_ID = /^fixture-[a-z0-9][a-z0-9_-]{0,47}$/u;
const INCARNATION_TOKEN = /^[a-z0-9][a-z0-9_-]{0,39}$/u;

export interface SyntheticRehearsalRequestV1 {
  mode: "synthetic-fixture-only";
  fixtureId: string;
  expectedSource: { teamId: string; incarnationId: string; manifestSha256: string };
  target: {
    teamId: string;
    incarnationId: string;
    initialRevision: 0;
    capacity: 1;
  };
}
export interface SyntheticBaselineRehearsalPlanV1 {
  schemaVersion: 1;
  kind: "synthetic-baseline-rehearsal";
  status: "draft-for-review";
  fixtureId: string;
  source: LegacyCaptureV1 & {
    verifierId: string;
    freezeEvidenceId: string;
    provenance: "in-process-verified-staging-report";
  };
  target: SyntheticRehearsalRequestV1["target"];
  rosterMetadata: { sourceWorkerId: string; syntheticWorkerId: string }[];
  taskMetadata: { sourceTaskId: string; syntheticTaskId: string; origin: "plan" | "ticket"; dependencyIds: string[] }[];
  /** Wire fragments for task registration only. Not accepted events, never
   * apply to a real store. No attempt, delivery, result or approval commands. */
  registrationDrafts: TeamEnvelopeV1[];
  registrationCheck: {
    mode: "registration-sequence-and-wire-only";
    initialRevision: 0;
    proposedFinalRevision: number;
    registeredTaskIds: string[];
    nativeReplay: "not-run";
  };
  unsupportedNativeMetadata: readonly ["worker-roster", "task-dependencies"];
  blockers: string[];
  requiresUserConfirmation: true;
  importAuthorized: false;
  executionAuthorized: false;
}
export interface RehearsalBlockedV1 {
  schemaVersion: 1;
  kind: "synthetic-baseline-rehearsal";
  status: "blocked";
  blockers: string[];
  requiresUserConfirmation: true;
  importAuthorized: false;
  executionAuthorized: false;
}
export type SyntheticBaselineRehearsalV1 = SyntheticBaselineRehearsalPlanV1 | RehearsalBlockedV1;

class RehearsalError extends Error {
  constructor(public readonly code: string) { super(code); }
}
function reject(code: string): never { throw new RehearsalError(code); }
function blocked(code: string): RehearsalBlockedV1 {
  return { schemaVersion: 1, kind: "synthetic-baseline-rehearsal", status: "blocked", blockers: [code],
    requiresUserConfirmation: true, importAuthorized: false, executionAuthorized: false };
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256
    && new TextEncoder().encode(value).length <= 256
    && !/\p{Cc}|^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u.test(value)
    && [...value].every((char) => { const cp = char.codePointAt(0)!; return cp < 0xd800 || cp > 0xdfff; });
}
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return reject("invalid_rehearsal_request");
  const obj = value as Record<string, unknown>;
  if (Reflect.ownKeys(obj).length !== keys.length || keys.some((key) => !Object.hasOwn(obj, key))) return reject("invalid_rehearsal_request");
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(obj, key);
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return reject("invalid_rehearsal_request");
    out[key] = descriptor.value;
  }
  return out;
}
function readRequest(value: unknown): SyntheticRehearsalRequestV1 {
  const obj = exact(value, ["mode", "fixtureId", "expectedSource", "target"]);
  if (obj.mode !== "synthetic-fixture-only" || typeof obj.fixtureId !== "string" || !FIXTURE_ID.test(obj.fixtureId)) return reject("synthetic_fixture_identity_required");
  const source = exact(obj.expectedSource, ["teamId", "incarnationId", "manifestSha256"]);
  const target = exact(obj.target, ["teamId", "incarnationId", "initialRevision", "capacity"]);
  const fixtureId = obj.fixtureId;
  const sourcePrefix = `${fixtureId}-source-inc-`;
  const targetPrefix = `${fixtureId}:rehearsal-inc:`;
  if (source.teamId !== `${fixtureId}-source-team` || !id(source.incarnationId)
    || !source.incarnationId.startsWith(sourcePrefix) || !INCARNATION_TOKEN.test(source.incarnationId.slice(sourcePrefix.length))
    || typeof source.manifestSha256 !== "string" || !/^[0-9a-f]{64}$/u.test(source.manifestSha256)) return reject("synthetic_source_identity_required");
  if (target.teamId !== `${fixtureId}:rehearsal-team` || !id(target.incarnationId)
    || !target.incarnationId.startsWith(targetPrefix) || !INCARNATION_TOKEN.test(target.incarnationId.slice(targetPrefix.length))
    || target.initialRevision !== 0 || target.capacity !== 1 || target.teamId === source.teamId
    || target.incarnationId === source.incarnationId) return reject("fresh_synthetic_target_required");
  return { mode: "synthetic-fixture-only", fixtureId,
    expectedSource: { teamId: source.teamId as string, incarnationId: source.incarnationId, manifestSha256: source.manifestSha256 },
    target: { teamId: target.teamId as string, incarnationId: target.incarnationId, initialRevision: 0, capacity: 1 } };
}

type Verified = NonNullable<ReturnType<typeof getVerifiedStagedBaseline>>;
type SourceTask = Verified["baseline"]["tasks"][number];

/** Deterministic topological order. Keep both namespaces explicit; no legacy
 * task owner or completion status is reconstructed in the target. */
function orderedTasks(tasks: SourceTask[]): SourceTask[] {
  const byId = new Map<string, SourceTask>();
  const ordered = [...tasks].sort((a, b) => compare(a.taskId, b.taskId));
  let edges = 0;
  for (const task of ordered) {
    if (!id(task.taskId) || byId.has(task.taskId) || !["plan", "ticket"].includes(task.origin)) return reject("invalid_or_duplicate_task_identity");
    if (!Array.isArray(task.dependencyIds) || (edges += task.dependencyIds.length) > MAX_GRAPH_EDGES
      || !task.dependencyIds.every(id) || new Set(task.dependencyIds).size !== task.dependencyIds.length) return reject("invalid_or_oversized_dependency_graph");
    byId.set(task.taskId, task);
  }
  const indegrees = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const task of ordered) {
    indegrees.set(task.taskId, task.dependencyIds.length);
    for (const dep of task.dependencyIds) {
      const upstream = byId.get(dep);
      if (!upstream || upstream.origin !== task.origin) return reject("unknown_or_cross_namespace_dependency");
      const list = dependents.get(dep) ?? [];
      list.push(task.taskId);
      dependents.set(dep, list);
    }
  }
  const queue = ordered.filter((task) => indegrees.get(task.taskId) === 0);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    for (const taskId of dependents.get(queue[cursor].taskId) ?? []) {
      const next = indegrees.get(taskId)! - 1;
      indegrees.set(taskId, next);
      if (next === 0) queue.push(byId.get(taskId)!);
    }
  }
  if (queue.length !== ordered.length) return reject("dependency_cycle");
  return queue;
}

function makeDraft(report: Verified, request: SyntheticRehearsalRequestV1): SyntheticBaselineRehearsalPlanV1 {
  const { source, baseline } = report;
  if (source.teamId !== request.expectedSource.teamId || source.incarnationId !== request.expectedSource.incarnationId
    || source.manifestSha256 !== request.expectedSource.manifestSha256) return reject("staging_provenance_mismatch");
  if (baseline.workerIds.length > MAX_WORKERS || baseline.tasks.length > MAX_TASKS) return reject("rehearsal_inventory_over_limit");
  if (!baseline.workerIds.every(id) || new Set(baseline.workerIds).size !== baseline.workerIds.length) return reject("invalid_or_duplicate_worker_identity");

  const rosterMetadata = [...baseline.workerIds].sort(compare).map((sourceWorkerId, index) => ({
    sourceWorkerId, syntheticWorkerId: `${request.fixtureId}:rehearsal-worker:${index + 1}`,
  }));
  const order = orderedTasks(baseline.tasks);
  const targetBySource = new Map([...baseline.tasks].sort((a, b) => compare(a.taskId, b.taskId))
    .map((task, index) => [task.taskId, `${request.fixtureId}:rehearsal-task:${index + 1}`]));
  const taskMetadata = order.map((task) => ({
    sourceTaskId: task.taskId, syntheticTaskId: targetBySource.get(task.taskId)!,
    origin: task.origin, dependencyIds: task.dependencyIds.map((dep) => targetBySource.get(dep)!).sort(compare),
  }));

  const registrationDrafts = taskMetadata.map((task, index) => decodeTeamEnvelopeJson(encodeTeamEnvelopeJson({
    schemaVersion: 1, teamId: request.target.teamId, incarnationId: request.target.incarnationId,
    expectedRevision: index, commandId: `${request.target.incarnationId}:register:${index + 1}`,
    command: { type: "register_task", taskId: task.syntheticTaskId },
  })));

  // Validate the proposed input sequence independently of actual native replay.
  // No accepted Event objects, attempt state, result or worker execution.
  const registered = new Set<string>();
  const commandIds = new Set<string>();
  for (const [index, draft] of registrationDrafts.entries()) {
    const task = taskMetadata[index];
    if (draft.expectedRevision !== index || draft.teamId !== request.target.teamId
      || draft.incarnationId !== request.target.incarnationId || commandIds.has(draft.commandId)
      || draft.command.type !== "register_task" || draft.command.taskId !== task.syntheticTaskId
      || registered.has(task.syntheticTaskId) || task.dependencyIds.some((dep) => !registered.has(dep))) return reject("invalid_registration_rehearsal_sequence");
    registered.add(task.syntheticTaskId);
    commandIds.add(draft.commandId);
  }
  return {
    schemaVersion: 1, kind: "synthetic-baseline-rehearsal", status: "draft-for-review",
    fixtureId: request.fixtureId,
    source: { ...source, verifierId: report.verifierId, freezeEvidenceId: report.evidenceId,
      provenance: "in-process-verified-staging-report" },
    target: request.target, rosterMetadata, taskMetadata, registrationDrafts,
    registrationCheck: { mode: "registration-sequence-and-wire-only", initialRevision: 0,
      proposedFinalRevision: registered.size, registeredTaskIds: [...registered], nativeReplay: "not-run" },
    unsupportedNativeMetadata: ["worker-roster", "task-dependencies"],
    blockers: ["synthetic-rehearsal-only", "destination-not-created-or-checked", "native-roster-and-dependency-migration-unimplemented", "user-confirmation-required"],
    requiresUserConfirmation: true, importAuthorized: false, executionAuthorized: false,
  };
}

/** Only the exact in-process result of the staged verification can seed
 * the pure draft. A JSON report from elsewhere is not evidence. */
export function planSyntheticBaselineRehearsal(report: unknown, value: unknown): SyntheticBaselineRehearsalV1 {
  try {
    const verified = getVerifiedStagedBaseline(report);
    if (!verified) return reject("verified_clean_staging_report_required");
    return makeDraft(verified, readRequest(value));
  } catch (error) {
    return blocked(error instanceof RehearsalError ? error.code : "invalid_rehearsal_evidence");
  }
}

/** Compare the candidate's exact JSON-shaped own properties without calling its
 * toJSON or getters. Extra keys, modified commands/revisions and unknown IDs
 * cannot masquerade as the deterministic draft. No mutation happens here. */
function sameJson(expected: unknown, actual: unknown): boolean {
  if (expected === null || typeof expected !== "object") return expected === actual;
  if (typeof actual !== "object" || actual === null || Array.isArray(expected) !== Array.isArray(actual)) return false;
  const expectedKeys = Reflect.ownKeys(expected);
  const actualKeys = Reflect.ownKeys(actual);
  if (expectedKeys.length !== actualKeys.length) return false;
  return expectedKeys.every((key) => {
    const a = Object.getOwnPropertyDescriptor(actual, key);
    const e = Object.getOwnPropertyDescriptor(expected, key);
    return Boolean(a && e && Object.hasOwn(a, "value") && sameJson(e.value, a.value));
  });
}
export function verifySyntheticBaselineRehearsal(report: unknown, request: unknown, candidate: unknown):
  { valid: boolean; reason: string | null; importAuthorized: false; executionAuthorized: false } {
  const expected = planSyntheticBaselineRehearsal(report, request);
  try {
    if (expected.status === "draft-for-review" && sameJson(expected, candidate)) {
      return { valid: true, reason: null, importAuthorized: false, executionAuthorized: false };
    }
  } catch { /* malformed candidate, no acceptance */ }
  return { valid: false, reason: expected.status === "blocked" ? expected.blockers[0] : "rehearsal_draft_mismatch",
    importAuthorized: false, executionAuthorized: false };
}
