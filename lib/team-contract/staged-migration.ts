/** Offline dry-run over a fixed, explicitly staged and signed metadata bundle.
 * No runtime/DB/session/filesystem destination or mutation command exists here.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { assessLegacyMigration, type LegacyCaptureV1, type LegacyMigrationMetadataV1, type LegacyMigrationReportV1, type LegacyOfflineVerificationV1 } from "./migration-plan";
import { StagedMigrationEvidenceReader, StagedEvidenceError } from "./staged-migration-reader";
import { sanitizeVerifiedSourceInventory, type StagedSourceInventory } from "./staged-source-inventory";

const PAYLOAD_FILES = ["metadata.json", "projection.json", "freeze.json"] as const;
type PayloadName = typeof PAYLOAD_FILES[number];
type Capture = Omit<LegacyCaptureV1, "manifestSha256">;
type JsonObject = Record<string, unknown>;

export interface StagedMigrationOptions {
  stagingRoot: string;
  bundleName: string;
  expectedManifestSha256: string;
  /** This trust anchor must be obtained independently of the staged bundle.
   * It is a public key only, never a private key or credential. */
  trustedSigner: { verifierId: string; publicKeyPem: string };
  expectedSource: { teamId: string; incarnationId: string };
}
export interface StagedMigrationReportV1 {
  schemaVersion: 1;
  kind: "staged-legacy-migration-dry-run";
  status: "blocked" | "baseline-review-required";
  manifestSha256: string | null;
  integrity: "not-verified" | "verified-bytes";
  signature: "not-verified" | "verified-against-supplied-key";
  freeze: "not-verified" | "signed-declaration";
  blockers: string[];
  assessment: LegacyMigrationReportV1 | null;
  requiresUserConfirmation: true;
  importAuthorized: false;
}


/** In-memory provenance only. A serialized report or caller-constructed flags
 * cannot stand in for a report returned by the actual staged verifier. Keep the
 * trust details private and the successful report immutable. This is not a
 * persisted authorization token, identity proof, or future importer API. */
const verifiedBaselineReports = new WeakMap<StagedMigrationReportV1, { verifierId: string; evidenceId: string }>();
const verifiedSourceInventories = new WeakMap<StagedMigrationReportV1, StagedSourceInventory>();

function freezeReport(value: unknown): void {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeReport(child);
  Object.freeze(value);
}

export function getVerifiedStagedBaseline(report: unknown): {
  source: LegacyCaptureV1;
  baseline: NonNullable<LegacyMigrationReportV1["baseline"]>;
  verifierId: string;
  evidenceId: string;
} | null {
  if (typeof report !== "object" || report === null) return null;
  const typed = report as StagedMigrationReportV1;
  const proof = verifiedBaselineReports.get(typed);
  if (!proof || !typed.assessment?.source || !typed.assessment.baseline) return null;
  return structuredClone({ source: typed.assessment.source, baseline: typed.assessment.baseline, ...proof });
}

/** Original structural field provenance for a pure offline review. Copies of
 * reports cannot manufacture evidence. No names, subjects, paths or runtime
 * bodies are retained or returned. The caller still has no import authority. */
export function getVerifiedStagedSourceInventory(report: unknown): StagedSourceInventory | null {
  if (typeof report !== "object" || report === null) return null;
  const inventory = verifiedSourceInventories.get(report as StagedMigrationReportV1);
  return inventory ? structuredClone(inventory) : null;
}

const fail = (code: string): never => { throw new StagedEvidenceError(code); };
const hash = (data: Buffer): string => createHash("sha256").update(data).digest("hex");
const hexHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function id(value: unknown): value is string {
  return typeof value === "string" && !!value && value.length <= 256
    && new TextEncoder().encode(value).length <= 256
    && !/\p{Cc}|^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u.test(value)
    && [...value].every((char) => { const cp = char.codePointAt(0)!; return cp < 0xd800 || cp > 0xdfff; });
}
function object(value: unknown, code = "invalid_bundle_metadata"): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(code);
  return value as JsonObject;
}
function fields(value: unknown, required: readonly string[], optional: readonly string[] = [], code = "invalid_bundle_metadata"): JsonObject {
  const obj = object(value, code);
  if (required.some((key) => !Object.hasOwn(obj, key)) || Object.keys(obj).some((key) => !required.includes(key) && !optional.includes(key))) return fail(code);
  return obj;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) return fail("invalid_bundle_metadata");
  return value;
}
function identities(values: unknown[]): void {
  if (values.some((value) => !id(value))) fail("invalid_bundle_metadata");
}
function shortText(value: unknown): void {
  if (typeof value !== "string" || value.length > 1024) fail("invalid_bundle_metadata");
}

/**
 * Staging v1 requires compact UTF-8 JSON exactly as JSON.stringify emits.
 * Round-trip equality rejects duplicate names (including escaped equivalents),
 * alternate whitespace/encoding, and malformed UTF-8. Inspect strings and
 * bounded depth iteratively before stringify; JSON.parse accepts lone surrogates
 * which are not valid interoperable wire identities.
 */
function canonicalJson(data: Buffer): unknown {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    const value: unknown = JSON.parse(text);
    const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
    let visited = 0;
    const unicode = (value: string) => {
      for (const char of value) {
        const cp = char.codePointAt(0)!;
        if (cp >= 0xd800 && cp <= 0xdfff) fail("invalid_canonical_json");
      }
    };
    while (stack.length) {
      const item = stack.pop()!;
      if (++visited > 200_000 || item.depth > 64) fail("bundle_limit_exceeded");
      if (typeof item.value === "string") unicode(item.value);
      else if (Array.isArray(item.value)) {
        if (item.value.length + visited + stack.length > 200_000) fail("bundle_limit_exceeded");
        for (const child of item.value) stack.push({ value: child, depth: item.depth + 1 });
      } else if (typeof item.value === "object" && item.value !== null) {
        const entries = Object.entries(item.value);
        if (entries.length + visited + stack.length > 200_000) fail("bundle_limit_exceeded");
        for (const [key, child] of entries) {
          unicode(key);
          stack.push({ value: child, depth: item.depth + 1 });
        }
      }
    }
    if (JSON.stringify(value) !== text) return fail("invalid_canonical_json");
    return value;
  } catch (error) {
    if (error instanceof StagedEvidenceError) throw error;
    return fail("invalid_canonical_json");
  }
}

function capture(value: unknown, code: string): Capture {
  const obj = fields(value, ["teamId", "incarnationId", "planRevision", "ticketRevision", "ticketGeneration"], [], code);
  if (!id(obj.teamId) || !(obj.incarnationId === null || id(obj.incarnationId))
    || !(obj.planRevision === null || count(obj.planRevision)) || !(obj.ticketRevision === null || count(obj.ticketRevision))
    || !(obj.ticketGeneration === null || (count(obj.ticketGeneration) && obj.ticketGeneration > 0))) return fail(code);
  return { teamId: obj.teamId, incarnationId: obj.incarnationId, planRevision: obj.planRevision,
    ticketRevision: obj.ticketRevision, ticketGeneration: obj.ticketGeneration };
}
function sameCapture(a: Capture, b: Capture): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function parseManifest(value: unknown): { source: Capture; files: Map<PayloadName, { byteLength: number; sha256: string }> } {
  const code = "invalid_manifest";
  const obj = fields(value, ["schemaVersion", "kind", "source", "files"], [], code);
  if (obj.schemaVersion !== 1 || obj.kind !== "legacy-migration-staging-bundle" || !Array.isArray(obj.files) || obj.files.length !== PAYLOAD_FILES.length) return fail(code);
  const files = new Map<PayloadName, { byteLength: number; sha256: string }>();
  for (const row of obj.files) {
    const entry = fields(row, ["name", "byteLength", "sha256"], [], code);
    if (typeof entry.name !== "string" || !(PAYLOAD_FILES as readonly string[]).includes(entry.name) || files.has(entry.name as PayloadName)
      || !count(entry.byteLength) || !hexHash(entry.sha256)) return fail(code);
    files.set(entry.name as PayloadName, { byteLength: entry.byteLength, sha256: entry.sha256 });
  }
  return { source: capture(obj.source, code), files };
}

function parseFreeze(value: unknown, source: LegacyCaptureV1, signer: string): LegacyOfflineVerificationV1 {
  const code = "freeze_evidence_invalid";
  const obj = fields(value, ["schemaVersion", "method", "source", "evidenceId", "verifierId", "completeMetadata", "sourceQuiescent", "noPendingDispatch"], [], code);
  const proofSource = capture(obj.source, code);
  if (obj.schemaVersion !== 1 || obj.method !== "offline-frozen-backup" || !id(obj.evidenceId)
    || obj.verifierId !== signer || obj.completeMetadata !== true || obj.sourceQuiescent !== true
    || obj.noPendingDispatch !== true || !sameCapture(proofSource, {
      teamId: source.teamId, incarnationId: source.incarnationId, planRevision: source.planRevision,
      ticketRevision: source.ticketRevision, ticketGeneration: source.ticketGeneration,
    })) return fail(code);
  return { method: "offline-frozen-backup", source, evidenceId: obj.evidenceId, verifierId: signer,
    completeMetadata: true, sourceQuiescent: true, noPendingDispatch: true };
}

/** The public staging profile intentionally excludes runtime/session paths,
 * prompts, credential-shaped fields, result bodies and arbitrary documents.
 * The pure planner then checks semantic identity/graph consistency. */
function parseMetadata(value: unknown, source: LegacyCaptureV1): LegacyMigrationMetadataV1 {
  const code = "invalid_bundle_metadata";
  const obj = fields(value, ["schemaVersion", "source", "evidence", "ticketList", "lifecycleRecordCount", "acceptanceRecordCount"], [], code);
  const metaSource = capture(obj.source, code);
  if (obj.schemaVersion !== 1 || !sameCapture(metaSource, {
    teamId: source.teamId, incarnationId: source.incarnationId, planRevision: source.planRevision,
    ticketRevision: source.ticketRevision, ticketGeneration: source.ticketGeneration,
  })) return fail("metadata_capture_mismatch");
  const ticketList = fields(obj.ticketList, ["revision", "generation", "deleted"]);
  if (!(ticketList.revision === null || count(ticketList.revision))
    || !(ticketList.generation === null || count(ticketList.generation))
    || !(ticketList.deleted === null || typeof ticketList.deleted === "boolean")
    || !(obj.lifecycleRecordCount === null || count(obj.lifecycleRecordCount))
    || !(obj.acceptanceRecordCount === null || count(obj.acceptanceRecordCount))) return fail(code);
  const evidence = fields(obj.evidence, ["teamId", "team", "plan", "tickets", "dispatch"]);
  const team = fields(evidence.team, ["leadAgentId", "members"]);
  identities([evidence.teamId, team.leadAgentId]);
  for (const member of list(team.members)) {
    const row = fields(member, ["agentId", "name"]);
    identities([row.agentId, row.name]);
  }
  if (evidence.plan !== null) {
    const plan = fields(evidence.plan, ["planId", "incarnationId", "revision", "state", "approvedSnapshotPresent", "members", "tasks"]);
    identities([plan.planId, plan.incarnationId]);
    if (!count(plan.revision) || typeof plan.approvedSnapshotPresent !== "boolean"
      || typeof plan.state !== "string" || !["draft", "review_pending", "launching", "running", "launch_failed", "cancelled", "interrupted"].includes(plan.state)) return fail(code);
    for (const member of list(plan.members)) {
      const row = fields(member, ["id", "name"]); identities([row.id, row.name]);
    }
    for (const task of list(plan.tasks)) {
      const row = fields(task, ["id", "subject", "dependencies"], ["ownerId"]);
      identities([row.id, ...list(row.dependencies)]);
      if (row.ownerId !== undefined) identities([row.ownerId]);
      shortText(row.subject);
    }
  }
  for (const ticket of list(evidence.tickets)) {
    const row = fields(ticket, ["id", "subject", "status", "createdBy", "createdAt", "updatedAt", "assignments", "dependsOn"], ["endedAt"]);
    identities([row.id, row.createdBy, ...list(row.dependsOn)]);
    shortText(row.subject);
    if (!count(row.createdAt) || !count(row.updatedAt) || (row.endedAt !== undefined && !count(row.endedAt))
      || (row.status !== "open" && row.status !== "ended")) return fail(code);
    for (const assignment of list(row.assignments)) {
      const a = fields(assignment, ["id", "assignee", "status", "createdAt", "updatedAt"], ["outcome"]);
      identities([a.id, a.assignee]);
      if (!count(a.createdAt) || !count(a.updatedAt) || !["pending", "running", "ended"].includes(a.status as string)
        || (a.outcome !== undefined && !["completed", "failed", "cancelled"].includes(a.outcome as string))) return fail(code);
    }
  }
  for (const record of list(evidence.dispatch)) {
    const row = fields(record, ["clientRequestId", "ticketId", "assignmentId", "toMember", "outcome"]);
    identities([row.clientRequestId, row.ticketId, row.assignmentId, row.toMember]);
    if (!["prepared", "pending-send", "injected", "woken", "revived", "buffered", "failed"].includes(row.outcome as string)) return fail(code);
  }
  // No caller-provided hash is embedded in a hashed payload (would be circular).
  return { ...obj, source } as unknown as LegacyMigrationMetadataV1;
}

function trustedKey(options: StagedMigrationOptions) {
  if (!hexHash(options.expectedManifestSha256) || !id(options.expectedSource?.teamId)
    || !id(options.expectedSource?.incarnationId) || !id(options.trustedSigner?.verifierId)
    || typeof options.trustedSigner?.publicKeyPem !== "string" || options.trustedSigner.publicKeyPem.length > 2048
    || !/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(options.trustedSigner.publicKeyPem)) {
    return fail("external_trust_required");
  }
  try {
    const key = createPublicKey(options.trustedSigner.publicKeyPem);
    if (key.asymmetricKeyType !== "ed25519") return fail("external_trust_required");
    return key;
  } catch { return fail("external_trust_required"); }
}

/** The extra provenance inventory is only for the explicitly synthetic review
 * lane. Other staged reports keep their existing baseline-only behavior. */
function syntheticInventorySource(source: LegacyCaptureV1): boolean {
  const suffix = "-source-team";
  if (!source.teamId.endsWith(suffix) || source.incarnationId === null) return false;
  const fixtureId = source.teamId.slice(0, -suffix.length);
  const prefix = `${fixtureId}-source-inc-`;
  return /^fixture-[a-z0-9][a-z0-9_-]{0,47}$/u.test(fixtureId)
    && source.incarnationId.startsWith(prefix)
    && /^[a-z0-9][a-z0-9_-]{0,39}$/u.test(source.incarnationId.slice(prefix.length));
}

/** No default paths, no target DB option, no importer. A verified signature
 * authenticates bytes against the independently supplied key only, not consent.
 * A signed freeze declaration still needs independent offline confirmation. */
export async function assessStagedMigration(options: StagedMigrationOptions): Promise<StagedMigrationReportV1> {
  const report: StagedMigrationReportV1 = {
    schemaVersion: 1, kind: "staged-legacy-migration-dry-run", status: "blocked",
    manifestSha256: null, integrity: "not-verified", signature: "not-verified", freeze: "not-verified",
    blockers: [], assessment: null, requiresUserConfirmation: true, importAuthorized: false,
  };
  try {
    // Capture independent trust pins before asynchronous reads. A mutable
    // caller object must not change the expected identity/checksum mid-read.
    const pinned: StagedMigrationOptions = {
      stagingRoot: options.stagingRoot, bundleName: options.bundleName,
      expectedManifestSha256: options.expectedManifestSha256,
      trustedSigner: { verifierId: options.trustedSigner?.verifierId, publicKeyPem: options.trustedSigner?.publicKeyPem },
      expectedSource: { teamId: options.expectedSource?.teamId, incarnationId: options.expectedSource?.incarnationId },
    };
    const key = trustedKey(pinned);
    const reader = await StagedMigrationEvidenceReader.open(pinned.stagingRoot, pinned.bundleName);
    const manifestBytes = await reader.read("manifest.json");
    const digest = hash(manifestBytes);
    if (digest !== pinned.expectedManifestSha256) fail("manifest_digest_mismatch");
    report.manifestSha256 = digest;
    const signature = await reader.read("manifest.sig");
    if (signature.length !== 64 || !verify(null, manifestBytes, key, signature)) fail("manifest_signature_invalid");

    const manifest = parseManifest(canonicalJson(manifestBytes));
    if (manifest.source.teamId !== pinned.expectedSource.teamId || manifest.source.incarnationId !== pinned.expectedSource.incarnationId) fail("source_identity_mismatch");
    const source = { ...manifest.source, manifestSha256: digest };
    const payloads = new Map<PayloadName, Buffer>();
    for (const name of PAYLOAD_FILES) {
      const bytes = await reader.read(name);
      const expected = manifest.files.get(name)!;
      if (bytes.length !== expected.byteLength || hash(bytes) !== expected.sha256) fail("payload_digest_mismatch");
      payloads.set(name, bytes);
    }
    const metadata = parseMetadata(canonicalJson(payloads.get("metadata.json")!), source);
    const projection = canonicalJson(payloads.get("projection.json")!);
    const verification = parseFreeze(canonicalJson(payloads.get("freeze.json")!), source, pinned.trustedSigner.verifierId);
    const assessment = assessLegacyMigration({ expectedSource: pinned.expectedSource, metadata, projection, verification });
    const inventory = assessment.status === "baseline-review-required" && assessment.baseline && syntheticInventorySource(source)
      ? sanitizeVerifiedSourceInventory(metadata, assessment.baseline.workerIds, {
        metadataSha256: manifest.files.get("metadata.json")!.sha256,
        projectionSha256: manifest.files.get("projection.json")!.sha256,
        freezeSha256: manifest.files.get("freeze.json")!.sha256,
      }, hash(key.export({ type: "spki", format: "der" }))) : null;
    await reader.verify();
    // Publish claims only after verifying the complete stable file inventory.
    report.integrity = "verified-bytes";
    report.signature = "verified-against-supplied-key";
    report.freeze = "signed-declaration";
    report.assessment = assessment;
    report.status = assessment.status;
    if (assessment.status === "blocked") report.blockers = ["migration_readiness_blocked"];
    else {
      freezeReport(report);
      verifiedBaselineReports.set(report, { verifierId: verification.verifierId, evidenceId: verification.evidenceId });
      if (inventory) {
        freezeReport(inventory);
        verifiedSourceInventories.set(report, inventory);
      }
    }
  } catch (error) {
    report.blockers = [error instanceof StagedEvidenceError ? error.code : "staged_evidence_unavailable"];
  }
  return report;
}
