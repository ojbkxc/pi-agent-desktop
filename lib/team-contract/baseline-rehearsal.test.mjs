import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, realpath, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { assessStagedMigration, getVerifiedStagedBaseline } = await jiti.import("./staged-migration.ts");
const { planSyntheticBaselineRehearsal, verifySyntheticBaselineRehearsal } = await jiti.import("./baseline-rehearsal.ts");
const { MIGRATION_STAGING_ROOT_NAME } = await jiti.import("./staged-migration-reader.ts");
const { projectLegacyTeamEvidence } = await jiti.import("./legacy-projection.ts");
const { decodeTeamEnvelopeJson } = await jiti.import("./event-wire.ts");
const fixture = JSON.parse(await readFile(new URL("../../tests/fixtures/legacy-migration-v1.json", import.meta.url), "utf8"));
const rehearsalFixture = JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-baseline-rehearsal-v1.json", import.meta.url), "utf8"));
const json = (value) => Buffer.from(JSON.stringify(value));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function createVerifiedFixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "synthetic-team-rehearsal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagingRoot = join(await realpath(root), MIGRATION_STAGING_ROOT_NAME);
  const bundle = join(stagingRoot, "fixture");
  await mkdir(bundle, { recursive: true });
  const metadata = structuredClone(fixture.metadata);
  const source = structuredClone(metadata.source);
  delete source.manifestSha256;
  if (!options.nonSynthetic) {
    source.teamId = rehearsalFixture.source.teamId;
    source.incarnationId = rehearsalFixture.source.incarnationId;
    metadata.evidence.teamId = source.teamId;
    metadata.evidence.plan.incarnationId = source.incarnationId;
  }
  metadata.source = source;
  options.mutate?.(metadata);
  const freeze = { schemaVersion: 1, ...structuredClone(fixture.verification), source };
  // Use the actual legacy projection for this synthetic metadata, not fake flags.
  let projection;
  try { projection = projectLegacyTeamEvidence(metadata.evidence); }
  catch { projection = { schemaVersion: 1, teamId: source.teamId, incarnationId: source.incarnationId, revision: null, workers: [] }; }
  const files = { "metadata.json": json(metadata), "projection.json": json(projection), "freeze.json": json(freeze) };
  const manifest = json({ schemaVersion: 1, kind: "legacy-migration-staging-bundle", source,
    files: Object.entries(files).map(([name, value]) => ({ name, byteLength: value.length, sha256: hash(value) })) });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519"); // ephemeral synthetic test key
  for (const [name, value] of Object.entries(files)) await writeFile(join(bundle, name), value);
  await writeFile(join(bundle, "manifest.json"), manifest);
  await writeFile(join(bundle, "manifest.sig"), sign(null, manifest, privateKey));
  const report = await assessStagedMigration({
    stagingRoot, bundleName: "fixture", expectedManifestSha256: hash(manifest),
    trustedSigner: { verifierId: freeze.verifierId, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) },
    expectedSource: { teamId: source.teamId, incarnationId: source.incarnationId },
  });
  const request = { mode: "synthetic-fixture-only", fixtureId: rehearsalFixture.fixtureId,
    expectedSource: { teamId: source.teamId, incarnationId: source.incarnationId, manifestSha256: hash(manifest) },
    target: structuredClone(rehearsalFixture.target) };
  return { report, request, bundle, freeze };
}
async function bundleBytes(bundle) {
  const files = [];
  for (const name of (await readdir(bundle)).sort()) {
    const path = join(bundle, name);
    const stat = await lstat(path);
    files.push([name, stat.mtimeMs, stat.ctimeMs, hash(await readFile(path))]);
  }
  return files;
}
function blocked(result, code) {
  assert.equal(result.status, "blocked");
  assert.equal(result.importAuthorized, false);
  assert.equal(result.executionAuthorized, false);
  assert.equal(result.requiresUserConfirmation, true);
  assert.ok(result.blockers.includes(code), JSON.stringify(result));
  assert.equal(Object.hasOwn(result, "registrationDrafts"), false);
}

test("real signed synthetic fixture produces deterministic, registration-only nonexecuting draft and preserves metadata gaps", async (t) => {
  const { report, request, bundle, freeze } = await createVerifiedFixture(t);
  assert.equal(report.status, "baseline-review-required", JSON.stringify(report));
  const before = await bundleBytes(bundle);
  const plan = planSyntheticBaselineRehearsal(report, request);
  assert.equal(plan.status, "draft-for-review", JSON.stringify(plan));
  assert.equal(plan.importAuthorized, false);
  assert.equal(plan.executionAuthorized, false);
  assert.deepEqual(plan.target, rehearsalFixture.target);
  assert.equal(plan.source.manifestSha256, request.expectedSource.manifestSha256);
  assert.equal(plan.source.freezeEvidenceId, freeze.evidenceId);
  assert.equal(plan.source.verifierId, freeze.verifierId);
  assert.deepEqual(plan.rosterMetadata, rehearsalFixture.expectedRoster);
  assert.deepEqual(plan.taskMetadata, rehearsalFixture.expectedTasks);
  assert.deepEqual(plan.unsupportedNativeMetadata, ["worker-roster", "task-dependencies"]);
  assert.equal(plan.registrationCheck.nativeReplay, "not-run");
  assert.equal(plan.registrationCheck.proposedFinalRevision, 3);
  assert.equal(plan.registrationCheck.initialRevision, 0);
  for (const [index, envelope] of plan.registrationDrafts.entries()) {
    assert.deepEqual(decodeTeamEnvelopeJson(JSON.stringify(envelope)), envelope);
    assert.equal(envelope.teamId, request.target.teamId);
    assert.equal(envelope.incarnationId, request.target.incarnationId);
    assert.equal(envelope.expectedRevision, index);
    assert.deepEqual(envelope.command, { type: "register_task", taskId: plan.taskMetadata[index].syntheticTaskId });
  }
  assert.equal(new Set(plan.registrationDrafts.map((draft) => draft.commandId)).size, 3);
  assert.doesNotMatch(JSON.stringify(plan), /"events"|"approvedSnapshot"|not included in report|"admit_attempt"|"accept_result"/);
  assert.deepEqual(planSyntheticBaselineRehearsal(report, request), plan);
  assert.deepEqual(verifySyntheticBaselineRehearsal(report, request, structuredClone(plan)), {
    valid: true, reason: null, importAuthorized: false, executionAuthorized: false,
  });
  assert.deepEqual(await bundleBytes(bundle), before, "no writes or added file");
});

test("raw/round-tripped flags cannot stand in for verified staging provenance; original report immutable", async (t) => {
  const { report, request } = await createVerifiedFixture(t);
  assert.ok(getVerifiedStagedBaseline(report));
  assert.ok(Object.isFrozen(report));
  assert.ok(Object.isFrozen(report.assessment.baseline.tasks));
  assert.throws(() => { report.assessment.baseline.tasks[0].taskId = "fake"; }, TypeError);
  blocked(planSyntheticBaselineRehearsal(structuredClone(report), request), "verified_clean_staging_report_required");
  blocked(planSyntheticBaselineRehearsal(JSON.parse(JSON.stringify(report)), request), "verified_clean_staging_report_required");
  blocked(planSyntheticBaselineRehearsal({ ...report, status: "baseline-review-required" }, request), "verified_clean_staging_report_required");
  const proof = getVerifiedStagedBaseline(report);
  proof.baseline.tasks[0].taskId = "untrusted-copy";
  assert.notEqual(getVerifiedStagedBaseline(report).baseline.tasks[0].taskId, "untrusted-copy");
});

test("explicit fixture identity, independently pinned source, safe new synthetic incarnation and zero revision only", async (t) => {
  const { report, request } = await createVerifiedFixture(t);
  for (const [mutate, code] of [
    [(r) => { r.mode = "production"; }, "synthetic_fixture_identity_required"],
    [(r) => { r.fixtureId = "../live"; }, "synthetic_fixture_identity_required"],
    [(r) => { r.expectedSource.teamId = "existing-team"; }, "synthetic_source_identity_required"],
    [(r) => { r.expectedSource.incarnationId = rehearsalFixture.source.incarnationId.replace("old", "other"); }, "staging_provenance_mismatch"],
    [(r) => { r.expectedSource.manifestSha256 = "f".repeat(64); }, "staging_provenance_mismatch"],
    [(r) => { r.target.teamId = r.expectedSource.teamId; }, "fresh_synthetic_target_required"],
    [(r) => { r.target.incarnationId = r.expectedSource.incarnationId; }, "fresh_synthetic_target_required"],
    [(r) => { r.target.incarnationId = r.target.incarnationId + "x".repeat(300); }, "fresh_synthetic_target_required"],
    [(r) => { r.target.initialRevision = 1; }, "fresh_synthetic_target_required"],
    [(r) => { r.target.capacity = 16; }, "fresh_synthetic_target_required"],
    [(r) => { r.target.databasePath = "/some/live/db"; }, "invalid_rehearsal_request"],
  ]) {
    const next = structuredClone(request); mutate(next);
    blocked(planSyntheticBaselineRehearsal(report, next), code);
  }
  const historical = await createVerifiedFixture(t, { nonSynthetic: true });
  assert.equal(historical.report.status, "baseline-review-required");
  blocked(planSyntheticBaselineRehearsal(historical.report, historical.request), "synthetic_source_identity_required");
});

test("strict verification rejects altered replays, unknown IDs, duplicate commands and hidden fields", async (t) => {
  const { report, request } = await createVerifiedFixture(t);
  const original = planSyntheticBaselineRehearsal(report, request);
  for (const mutate of [
    (p) => { p.registrationDrafts[0].expectedRevision = 3; },
    (p) => { p.registrationDrafts[0].command.taskId = "unknown"; },
    (p) => { p.registrationDrafts[1].commandId = p.registrationDrafts[0].commandId; },
    (p) => { p.registrationDrafts[0].command = { type: "admit_attempt" }; },
    (p) => { p.registrationDrafts[0].incarnationId = rehearsalFixture.source.incarnationId; },
    (p) => { p.registrationDrafts.reverse(); },
    (p) => { p.taskMetadata[0].dependencyIds = ["unknown"]; },
    (p) => { p.taskMetadata[1].syntheticTaskId = p.taskMetadata[0].syntheticTaskId; },
    (p) => { p.rosterMetadata[0].syntheticWorkerId = "unknown"; },
    (p) => { p.registrationCheck.nativeReplay = "passed"; },
    (p) => { p.importAuthorized = true; },
    (p) => { p.executionAuthorized = true; },
    (p) => { Object.defineProperty(p, "hidden", { value: "extra" }); },
  ]) {
    const altered = structuredClone(original); mutate(altered);
    assert.deepEqual(verifySyntheticBaselineRehearsal(report, request, altered), {
      valid: false, reason: "rehearsal_draft_mismatch", importAuthorized: false, executionAuthorized: false,
    });
  }
  // A getter or custom serializer must not execute or manufacture equality.
  const altered = structuredClone(original);
  Object.defineProperty(altered, "status", { get() { throw Error("must not evaluate"); } });
  assert.equal(verifySyntheticBaselineRehearsal(report, request, altered).valid, false);
});

test("duplicate/unknown/dependency-cycle or historical source is blocked by real staging assessment", async (t) => {
  for (const mutate of [
    (m) => { m.evidence.plan.tasks[1].id = m.evidence.plan.tasks[0].id; },
    (m) => { m.evidence.plan.tasks[1].dependencies = ["unknown"]; },
    (m) => { m.evidence.plan.tasks[1].dependencies = [m.evidence.plan.tasks[0].id]; },
    (m) => { m.lifecycleRecordCount = 1; },
    (m) => { m.evidence.tickets[0].assignments = [{ id: "a", assignee: "alice", status: "ended", createdAt: 1, updatedAt: 2 }]; },
  ]) {
    const { report, request } = await createVerifiedFixture(t, { mutate });
    assert.equal(report.status, "blocked");
    blocked(planSyntheticBaselineRehearsal(report, request), "verified_clean_staging_report_required");
  }
});

test("rehearsal-specific bound cannot emit partial oversized registration draft", async (t) => {
  const { report, request } = await createVerifiedFixture(t, { mutate(m) {
    m.evidence.plan.tasks = Array.from({ length: 4097 }, (_, i) => ({ id: "task-" + i, subject: "fixture", dependencies: [] }));
  } });
  assert.equal(report.status, "baseline-review-required", JSON.stringify(report.blockers));
  blocked(planSyntheticBaselineRehearsal(report, request), "rehearsal_inventory_over_limit");
});
