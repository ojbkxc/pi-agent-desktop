/** Pure review preview over a brokered, already verified synthetic stage.
 * No filesystem reads, destination, session access, commands or approval.
 */
import { createHash } from "node:crypto";
import { getVerifiedStagedBaseline, getVerifiedStagedSourceInventory } from "./staged-migration";
import type { LegacyCaptureV1 } from "./migration-plan";
import type { StagedPayloadDigests, StagedSourceInventory } from "./staged-source-inventory";

const MAX_PREVIEW_BYTES = 8 * 1024 * 1024;
const KIND = "synthetic-v2-migration-inventory";
const cmp = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const hex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

export interface InventoryPreviewRequestV2 {
  schemaVersion: 2;
  kind: "synthetic-legacy-inventory-review";
  fixtureId: string;
  expectedSource: LegacyCaptureV1;
  expectedPayloadDigests: StagedPayloadDigests;
  expectedSignerKeySha256: string;
  review: { reviewId: string; revision: number };
}
interface Issue {
  code: string;
  fields: string[]; // pointers, never display names, secrets or arbitrary paths
}
interface NoAuthority {
  requiresUserConfirmation: true;
  candidateReady: false;
  importAuthorized: false;
  executionAuthorized: false;
}
export interface VerifiedInventoryPreviewV2 extends NoAuthority {
  schemaVersion: 2;
  kind: typeof KIND;
  status: "review-blocked";
  fixtureId: string;
  sourceSnapshotSha256: string;
  review: InventoryPreviewRequestV2["review"];
  sourceProof: {
    verifierId: string; evidenceId: string;
    integrity: "verified-staged-bytes";
    signature: "verified-against-supplied-key";
    freeze: "signed-declaration";
  };
  inventory: StagedSourceInventory;
  blockers: Issue[];
  previewSha256: string;
}
export interface BlockedInventoryPreviewV2 extends NoAuthority {
  schemaVersion: 2;
  kind: typeof KIND;
  status: "blocked";
  blockers: Issue[];
  inventory: null;
  review: null;
  sourceSnapshotSha256: null;
  previewSha256: null;
}
export type InventoryPreviewV2 = VerifiedInventoryPreviewV2 | BlockedInventoryPreviewV2;

class Invalid extends Error { constructor(readonly code: string) { super(code); } }
const fail = (code: string): never => { throw new Invalid(code); };
function blocked(code: string): BlockedInventoryPreviewV2 {
  return { schemaVersion: 2, kind: KIND, status: "blocked", blockers: [{ code, fields: [] }],
    inventory: null, review: null, sourceSnapshotSha256: null, previewSha256: null,
    requiresUserConfirmation: true, candidateReady: false, importAuthorized: false, executionAuthorized: false };
}
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).length !== keys.length) return fail("invalid_preview_request");
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const prop = Object.getOwnPropertyDescriptor(value, key);
    if (!prop || !Object.hasOwn(prop, "value")) return fail("invalid_preview_request");
    out[key] = prop.value;
  }
  return out;
}
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function parseRequest(value: unknown): InventoryPreviewRequestV2 {
  const raw = exact(value, ["schemaVersion", "kind", "fixtureId", "expectedSource", "expectedPayloadDigests", "expectedSignerKeySha256", "review"]);
  if (raw.schemaVersion !== 2 || raw.kind !== "synthetic-legacy-inventory-review" || typeof raw.fixtureId !== "string"
    || !/^fixture-[a-z0-9][a-z0-9_-]{0,47}$/u.test(raw.fixtureId)) return fail("synthetic_preview_identity_required");
  const fixtureId = raw.fixtureId;
  const src = exact(raw.expectedSource, ["teamId", "incarnationId", "planRevision", "ticketRevision", "ticketGeneration", "manifestSha256"]);
  const incPrefix = `${fixtureId}-source-inc-`;
  if (src.teamId !== `${fixtureId}-source-team` || typeof src.incarnationId !== "string"
    || !src.incarnationId.startsWith(incPrefix) || !/^[a-z0-9][a-z0-9_-]{0,39}$/u.test(src.incarnationId.slice(incPrefix.length))
    || !count(src.planRevision) || !count(src.ticketRevision) || !count(src.ticketGeneration) || src.ticketGeneration < 1
    || !hex(src.manifestSha256)) return fail("synthetic_preview_source_required");
  const digest = exact(raw.expectedPayloadDigests, ["metadataSha256", "projectionSha256", "freezeSha256"]);
  if (!hex(digest.metadataSha256) || !hex(digest.projectionSha256) || !hex(digest.freezeSha256) || !hex(raw.expectedSignerKeySha256)) return fail("source_payload_pins_required");
  const review = exact(raw.review, ["reviewId", "revision"]);
  const reviewPrefix = `${fixtureId}:inventory-review:`;
  if (typeof review.reviewId !== "string" || !review.reviewId.startsWith(reviewPrefix)
    || !/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(review.reviewId.slice(reviewPrefix.length))
    || !count(review.revision) || review.revision < 1) return fail("review_scope_required");
  return { schemaVersion: 2, kind: "synthetic-legacy-inventory-review", fixtureId,
    expectedSource: { teamId: src.teamId, incarnationId: src.incarnationId, planRevision: src.planRevision, ticketRevision: src.ticketRevision,
      ticketGeneration: src.ticketGeneration, manifestSha256: src.manifestSha256 },
    expectedPayloadDigests: { metadataSha256: digest.metadataSha256, projectionSha256: digest.projectionSha256, freezeSha256: digest.freezeSha256 },
    expectedSignerKeySha256: raw.expectedSignerKeySha256, review: { reviewId: review.reviewId, revision: review.revision } };
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Build the original-record review inventory; do not turn display-name
 * joins, legacy creator fields or historical observations into V2 roles,
 * task ownership, accepted results or execution readiness. */
export function buildSyntheticMigrationInventoryPreview(report: unknown, request: unknown): InventoryPreviewV2 {
  try {
    const input = parseRequest(request);
    const inventory = getVerifiedStagedSourceInventory(report);
    const baseline = getVerifiedStagedBaseline(report);
    if (!inventory || !baseline) return freeze(blocked("verified_clean_staging_required"));
    if (JSON.stringify(input.expectedSource) !== JSON.stringify(inventory.source)
      || JSON.stringify(inventory.source) !== JSON.stringify(baseline.source)
      || JSON.stringify(input.expectedPayloadDigests) !== JSON.stringify(inventory.payloadDigests)
      || input.expectedSignerKeySha256 !== inventory.signerKeySha256) {
      return freeze(blocked("source_snapshot_pin_mismatch"));
    }
    // Check that no task record disappeared between the source capture and
    // the legacy baseline projection; preserve origins, not a cross-store ID join.
    const expectedTasks = baseline.baseline.tasks.map(task => ({
      origin: task.origin, taskId: task.taskId, dependencyIds: [...task.dependencyIds].sort(cmp),
    })).sort((a, b) => cmp(a.origin, b.origin) || cmp(a.taskId, b.taskId));
    const originalTasks = inventory.tasks.map(task => ({
      origin: task.origin, taskId: task.identity.value, dependencyIds: task.dependencies.map(dep => dep.value).sort(cmp),
    }));
    if (JSON.stringify(expectedTasks) !== JSON.stringify(originalTasks)
      || JSON.stringify([...baseline.baseline.workerIds].sort(cmp)) !== JSON.stringify(inventory.projectedWorkerIds)) {
      return freeze(blocked("source_inventory_projection_mismatch"));
    }
    const sourceProof = {
      verifierId: baseline.verifierId, evidenceId: baseline.evidenceId,
      integrity: "verified-staged-bytes" as const, signature: "verified-against-supplied-key" as const, freeze: "signed-declaration" as const,
    };
    const snapshot = JSON.stringify({ sourceProof, inventory });
    if (Buffer.byteLength(snapshot) > MAX_PREVIEW_BYTES) return freeze(blocked("preview_limit_exceeded"));
    const sourceSnapshotSha256 = sha(snapshot);
    const issues: Issue[] = [];
    const add = (code: string, ...fields: string[]) => issues.push({ code, fields: [...new Set(fields)].sort(cmp) });
    for (const conflict of inventory.identityConflicts) add(conflict.code, ...conflict.identities.map(identity => identity.field));
    const planMembers = new Map(inventory.roster.filter(row => row.origin === "plan").map(row => [row.identity.value, row]));
    const conflictFields = new Set(inventory.identityConflicts.flatMap(conflict => conflict.identities.map(identity => identity.field)));
    for (const task of inventory.tasks) {
      if (task.owner.kind === "missing-plan-owner-id") add("plan_owner_missing", task.owner.field);
      else if (task.owner.kind === "ticket-owner-unavailable") {
        add("ticket_creator_not_owner", task.owner.field, task.owner.excludedCreatorField!);
      } else {
        const member = planMembers.get(task.owner.value!);
        if (!member) add("unresolved_plan_owner", task.owner.field);
        else if (conflictFields.has(member.identity.field) || member.projectionCorrelation !== "exact-id-present") {
          add("plan_owner_identity_unreconciled", task.owner.field, member.identity.field);
        }
      }
    }
    const dependencyCount = inventory.tasks.reduce((sum, task) => sum + task.dependencies.length, 0);
    if (inventory.roster.length > 256 || inventory.tasks.length > 1024 || dependencyCount > 8192) add("v2_inventory_limits_exceeded");
    // A clean legacy baseline does not provide explicit V2 reviewer/worker
    // roles, authenticated review, authoritative native history or a target.
    add("explicit_v2_roster_roles_required", inventory.lead.field);
    add("explicit_v2_reviewer_required");
    add("legacy_execution_history_not_importable", inventory.history.lifecycleCountField, inventory.history.acceptanceCountField, inventory.history.dispatchField);
    add("source_quiescence_is_signed_declaration_only");
    add("destination_not_created_or_checked");
    add("explicit_user_confirmation_required");
    const blockers = [...new Map(issues.map(issue => [JSON.stringify(issue), issue])).entries()]
      .sort(([a], [b]) => cmp(a, b)).map(([, issue]) => issue);
    const body: Omit<VerifiedInventoryPreviewV2, "previewSha256"> = {
      schemaVersion: 2 as const, kind: KIND, status: "review-blocked" as const, fixtureId: input.fixtureId,
      sourceSnapshotSha256, review: input.review, sourceProof, inventory, blockers,
      requiresUserConfirmation: true as const, candidateReady: false as const, importAuthorized: false as const, executionAuthorized: false as const,
    };
    const bytes = JSON.stringify(body);
    if (Buffer.byteLength(bytes) > MAX_PREVIEW_BYTES - 128) return freeze(blocked("preview_limit_exceeded"));
    return freeze({ ...body, previewSha256: sha(bytes) });
  } catch (error) {
    return freeze(blocked(error instanceof Invalid ? error.code : "invalid_preview_evidence"));
  }
}

/** Re-derive exact preview bytes and both external review pins. Matching a
 * prior preview says nothing about freshness unless the supplied context
 * is trusted, and can never authorize a candidate, migration or launch. */
export function verifySyntheticMigrationInventoryPreview(
  report: unknown, request: unknown, previewJson: string, expectedSourceSnapshotSha256: string, expectedPreviewSha256: string,
): boolean {
  if (typeof previewJson !== "string" || previewJson.length > MAX_PREVIEW_BYTES || Buffer.byteLength(previewJson) > MAX_PREVIEW_BYTES
    || !hex(expectedSourceSnapshotSha256) || !hex(expectedPreviewSha256)) return false;
  const derived = buildSyntheticMigrationInventoryPreview(report, request);
  return derived.status === "review-blocked" && derived.sourceSnapshotSha256 === expectedSourceSnapshotSha256
    && derived.previewSha256 === expectedPreviewSha256 && JSON.stringify(derived) === previewJson;
}
