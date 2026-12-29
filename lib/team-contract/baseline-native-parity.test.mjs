// Cross-language parity fixture generated only from a real signed synthetic stage.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, realpath, writeFile, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { assessStagedMigration } = await jiti.import("./staged-migration.ts");
const { planSyntheticBaselineRehearsal, verifySyntheticBaselineRehearsal } = await jiti.import("./baseline-rehearsal.ts");
const { describeSyntheticBaselineAdmission } = await jiti.import("./baseline-admission.ts");
const { projectLegacyTeamEvidence } = await jiti.import("./legacy-projection.ts");
const { decodeTeamExecutionSnapshot } = await jiti.import("./worker-projection.ts");
const { MIGRATION_STAGING_ROOT_NAME } = await jiti.import("./staged-migration-reader.ts");
const parity = JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-baseline-native-parity-v1.json", import.meta.url), "utf8"));
const legacy = JSON.parse(await readFile(new URL("../../tests/fixtures/legacy-migration-v1.json", import.meta.url), "utf8"));
const json = (value) => Buffer.from(JSON.stringify(value));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("verified TS synthetic registration draft exactly matches the standalone Rust parity fixture", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "baseline-native-parity-ts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stagingRoot = join(await realpath(root), MIGRATION_STAGING_ROOT_NAME);
  const bundle = join(stagingRoot, "fixture");
  await mkdir(bundle, { recursive: true });
  const metadata = structuredClone(legacy.metadata);
  const source = structuredClone(metadata.source);
  delete source.manifestSha256;
  source.teamId = parity.source.teamId;
  source.incarnationId = parity.source.incarnationId;
  metadata.source = source;
  metadata.evidence.teamId = source.teamId;
  metadata.evidence.plan.incarnationId = source.incarnationId;
  const freeze = { schemaVersion: 1, ...structuredClone(legacy.verification), source };
  const files = {
    "metadata.json": json(metadata),
    "projection.json": json(projectLegacyTeamEvidence(metadata.evidence)),
    "freeze.json": json(freeze),
  };
  const manifest = json({
    schemaVersion: 1, kind: "legacy-migration-staging-bundle", source,
    files: Object.entries(files).map(([name, bytes]) => ({ name, byteLength: bytes.length, sha256: hash(bytes) })),
  });
  const digest = hash(manifest);
  assert.equal(digest, parity.source.manifestSha256, "standalone manifest pins exact synthetic bytes");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(bundle, name), bytes);
  await writeFile(join(bundle, "manifest.json"), manifest);
  await writeFile(join(bundle, "manifest.sig"), sign(null, manifest, privateKey));
  const report = await assessStagedMigration({
    stagingRoot, bundleName: "fixture", expectedManifestSha256: digest,
    trustedSigner: { verifierId: freeze.verifierId, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) },
    expectedSource: { teamId: source.teamId, incarnationId: source.incarnationId },
  });
  assert.equal(report.status, "baseline-review-required");
  const request = {
    mode: "synthetic-fixture-only", fixtureId: parity.fixtureId,
    expectedSource: { teamId: source.teamId, incarnationId: source.incarnationId, manifestSha256: digest },
    target: parity.target,
  };
  const plan = planSyntheticBaselineRehearsal(report, request);
  assert.equal(plan.status, "draft-for-review", JSON.stringify(plan));
  for (const field of ["source", "target", "rosterMetadata", "taskMetadata", "registrationDrafts", "unsupportedNativeMetadata"]) {
    assert.deepEqual(plan[field], parity[field], field);
  }
  assert.equal(verifySyntheticBaselineRehearsal(report, request, plan).valid, true);
  assert.deepEqual(plan.registrationDrafts.map((draft) => draft.expectedRevision + 1), parity.expectedReceiptRevisions);
  assert.equal(plan.registrationCheck.proposedFinalRevision, parity.expectedProjection.revision);
  // No attempt is registered by a task-only draft. This is the expected native
  // projection the Rust integration test independently obtains from SQLite.
  assert.deepEqual(decodeTeamExecutionSnapshot(parity.expectedProjection), {
    schemaVersion: 1, teamId: plan.target.teamId, incarnationId: plan.target.incarnationId,
    revision: plan.registrationDrafts.length, workers: [],
  });
  assert.deepEqual(parity.unsupportedNativeMetadata, ["worker-roster", "task-dependencies"]);
  assert.equal(plan.registrationCheck.nativeReplay, "not-run", "TS does not claim actual Rust replay");
  assert.equal(parity.migrationReady, false);
  assert.equal(plan.importAuthorized, parity.importAuthorized);
  assert.equal(plan.executionAuthorized, parity.executionAuthorized);
  assert.ok(plan.rosterMetadata.length && plan.taskMetadata.some((t) => t.dependencyIds.length), "explicitly retained metadata is not discarded");
  const admission = describeSyntheticBaselineAdmission(report, request);
  assert.deepEqual(admission, {
    schemaVersion: 2, kind: "synthetic-baseline-admission", fixtureId: parity.fixtureId,
    source: parity.source, target: parity.target,
    rosterMetadata: parity.rosterMetadata, taskMetadata: parity.taskMetadata,
    registrationDrafts: parity.registrationDrafts, importAuthorized: false, executionAuthorized: false,
  });
  assert.equal(describeSyntheticBaselineAdmission(structuredClone(report), request).status, "blocked");
  assert.deepEqual((await readdir(stagingRoot)).sort(), ["fixture"], "no TS store created");
});
