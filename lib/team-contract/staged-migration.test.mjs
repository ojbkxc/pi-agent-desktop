import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, readdir, lstat, rm, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti = createJiti(import.meta.url);
const { assessStagedMigration } = await jiti.import("./staged-migration.ts");
const { StagedMigrationEvidenceReader, MIGRATION_STAGING_ROOT_NAME, STAGED_MIGRATION_FILES } = await jiti.import("./staged-migration-reader.ts");
const { projectLegacyTeamEvidence } = await jiti.import("./legacy-projection.ts");
const fixture = JSON.parse(await readFile(new URL("../../tests/fixtures/legacy-migration-v1.json", import.meta.url), "utf8"));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (value) => Buffer.from(JSON.stringify(value));

async function setup(t) {
  const raw = await mkdtemp(join(tmpdir(), "staged-team-migration-test-"));
  // Canonicalize OS temp parent (macOS /var and Windows temp may be aliased).
  const { realpath } = await import("node:fs/promises");
  const root = join(await realpath(raw), MIGRATION_STAGING_ROOT_NAME);
  const bundle = join(root, "fixture");
  await mkdir(bundle, { recursive: true });
  t.after(() => rm(raw, { recursive: true, force: true }));
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const source = structuredClone(fixture.metadata.source);
  delete source.manifestSha256;
  const metadata = structuredClone(fixture.metadata);
  metadata.source = source;
  const freeze = { schemaVersion: 1, ...structuredClone(fixture.verification), source };
  const data = {
    "metadata.json": json(metadata),
    "projection.json": json(projectLegacyTeamEvidence(metadata.evidence)),
    "freeze.json": json(freeze),
  };
  const options = {
    stagingRoot: root, bundleName: "fixture", expectedManifestSha256: "",
    trustedSigner: { verifierId: freeze.verifierId, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }) },
    expectedSource: { teamId: source.teamId, incarnationId: source.incarnationId },
  };
  async function writeBundle({ mutateManifest, rawManifest } = {}) {
    const manifest = {
      schemaVersion: 1, kind: "legacy-migration-staging-bundle", source,
      files: Object.entries(data).map(([name, bytes]) => ({ name, byteLength: bytes.length, sha256: digest(bytes) })),
    };
    mutateManifest?.(manifest);
    const bytes = rawManifest ? Buffer.from(rawManifest(JSON.stringify(manifest))) : json(manifest);
    options.expectedManifestSha256 = digest(bytes);
    for (const [name, file] of Object.entries(data)) await writeFile(join(bundle, name), file);
    await writeFile(join(bundle, "manifest.json"), bytes);
    await writeFile(join(bundle, "manifest.sig"), sign(null, bytes, privateKey));
  }
  await writeBundle();
  return { root, bundle, options, source, metadata, freeze, data, writeBundle };
}

async function contents(bundle) {
  const out = [];
  for (const file of (await readdir(bundle)).sort()) {
    const path = join(bundle, file);
    const stat = await lstat(path);
    out.push([file, stat.mtimeMs, stat.ctimeMs, digest(await readFile(path))]);
  }
  return out;
}
function blocked(report, code) {
  assert.equal(report.status, "blocked");
  assert.equal(report.importAuthorized, false);
  assert.equal(report.requiresUserConfirmation, true);
  assert.ok(report.blockers.includes(code), JSON.stringify(report));
}

test("real signed staging bytes produce deterministic review report, not import, no writes", async (t) => {
  const { bundle, options } = await setup(t);
  const before = await contents(bundle);
  const report = await assessStagedMigration(options);
  assert.equal(report.status, "baseline-review-required", JSON.stringify(report));
  assert.equal(report.integrity, "verified-bytes");
  assert.equal(report.signature, "verified-against-supplied-key");
  assert.equal(report.freeze, "signed-declaration");
  assert.equal(report.manifestSha256, options.expectedManifestSha256);
  assert.equal(report.assessment.source.manifestSha256, options.expectedManifestSha256);
  assert.deepEqual(report.assessment.baseline.workerIds, ["worker-a", "worker-b"]);
  assert.equal(report.assessment.executionHistory.status, "not-migratable");
  assert.equal(report.importAuthorized, false);
  assert.equal(report.requiresUserConfirmation, true);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE KEY|not included in report|staged-team-migration-test-/);
  assert.deepEqual(await assessStagedMigration(options), report);
  assert.deepEqual(await contents(bundle), before);
});

test("manifest pin, signed bytes, signer and every payload digest must match", async (t) => {
  const { options, bundle, data, writeBundle } = await setup(t);
  blocked(await assessStagedMigration({ ...options, expectedManifestSha256: "f".repeat(64) }), "manifest_digest_mismatch");
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" });
  blocked(await assessStagedMigration({ ...options, trustedSigner: { ...options.trustedSigner, publicKeyPem: other } }), "manifest_signature_invalid");
  blocked(await assessStagedMigration({ ...options, trustedSigner: { ...options.trustedSigner, verifierId: "other-verifier" } }), "freeze_evidence_invalid");
  for (const file of Object.keys(data)) {
    await writeFile(join(bundle, file), Buffer.concat([data[file], Buffer.from(" ")]));
    blocked(await assessStagedMigration(options), "payload_digest_mismatch");
    await writeBundle();
  }
  await writeFile(join(bundle, "manifest.sig"), Buffer.alloc(64));
  blocked(await assessStagedMigration(options), "manifest_signature_invalid");
});

test("missing trust anchor, signature or freezing proof, signed non-quiescent declaration block", async (t) => {
  const { options, bundle, freeze, data, writeBundle } = await setup(t);
  blocked(await assessStagedMigration({ ...options, trustedSigner: { verifierId: "operator", publicKeyPem: "" } }), "external_trust_required");
  await rm(join(bundle, "manifest.sig"));
  blocked(await assessStagedMigration(options), "missing_signature");
  await writeBundle();
  await rm(join(bundle, "freeze.json"));
  blocked(await assessStagedMigration(options), "missing_freeze_evidence");
  freeze.sourceQuiescent = false;
  data["freeze.json"] = json(freeze);
  await writeBundle();
  blocked(await assessStagedMigration(options), "freeze_evidence_invalid");
});

test("signed metadata may still be blocked by the actual migration assessment", async (t) => {
  const { options, metadata, data, writeBundle } = await setup(t);
  metadata.evidence.tickets[0].assignments = [{ id: "a", assignee: "alice", status: "running", createdAt: 1, updatedAt: 1 }];
  metadata.evidence.dispatch = [{ clientRequestId: "c", ticketId: "ticket-c", assignmentId: "a", toMember: "alice", outcome: "pending-send" }];
  data["metadata.json"] = json(metadata);
  data["projection.json"] = json(projectLegacyTeamEvidence(metadata.evidence));
  await writeBundle();
  const report = await assessStagedMigration(options);
  blocked(report, "migration_readiness_blocked");
  assert.equal(report.integrity, "verified-bytes");
  assert.equal(report.signature, "verified-against-supplied-key");
  assert.equal(report.assessment.baseline, null);
  assert.ok(report.assessment.blockers.some((r) => r.code === "unsettled_delivery"));
});

test("signed JSON rejects duplicate fields, noncanonical bytes and secret-shaped extras", async (t) => {
  const { options, metadata, data, writeBundle } = await setup(t);
  await writeBundle({ rawManifest: (raw) => raw.replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1') });
  blocked(await assessStagedMigration(options), "invalid_canonical_json");
  await writeBundle({ rawManifest: (raw) => raw + "\n" });
  blocked(await assessStagedMigration(options), "invalid_canonical_json");
  data["metadata.json"] = Buffer.from(JSON.stringify(metadata).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1'));
  await writeBundle();
  blocked(await assessStagedMigration(options), "invalid_canonical_json");
  data["metadata.json"] = Buffer.from([0xff, 0xfe, 0xfd]);
  await writeBundle();
  blocked(await assessStagedMigration(options), "invalid_canonical_json");
  metadata.evidence.team.members[0].password = "synthetic-never-report";
  data["metadata.json"] = json(metadata);
  await writeBundle();
  const report = await assessStagedMigration(options);
  blocked(report, "invalid_bundle_metadata");
  assert.doesNotMatch(JSON.stringify(report), /synthetic-never-report/);
});

test("external identity and signed capture must match across metadata and freezing evidence", async (t) => {
  const { options, metadata, freeze, data, writeBundle } = await setup(t);
  blocked(await assessStagedMigration({ ...options, expectedSource: { ...options.expectedSource, incarnationId: "other" } }), "source_identity_mismatch");
  metadata.source = { ...metadata.source, incarnationId: "other" };
  data["metadata.json"] = json(metadata);
  await writeBundle();
  blocked(await assessStagedMigration(options), "metadata_capture_mismatch");
  metadata.source.incarnationId = options.expectedSource.incarnationId;
  data["metadata.json"] = json(metadata);
  freeze.source = { ...freeze.source, ticketGeneration: 2 };
  data["freeze.json"] = json(freeze);
  await writeBundle();
  blocked(await assessStagedMigration(options), "freeze_evidence_invalid");
});

test("only fixed manifest leaves and explicit staging root are allowed", async (t) => {
  const { options, root, bundle, writeBundle } = await setup(t);
  for (const bundleName of ["../fixture", "a/b", "a\\b", ".fixture"]) {
    blocked(await assessStagedMigration({ ...options, bundleName }), "invalid_staging_location");
  }
  blocked(await assessStagedMigration({ ...options, stagingRoot: bundle }), "invalid_staging_location");
  await writeFile(join(bundle, "README.md"), "undeclared");
  blocked(await assessStagedMigration(options), "bundle_inventory_mismatch");
  await rm(join(bundle, "README.md"));
  await writeBundle({ mutateManifest: (manifest) => { manifest.files[0].name = "../outside.json"; } });
  blocked(await assessStagedMigration(options), "invalid_manifest");
  await writeBundle({ mutateManifest: (manifest) => { manifest.files[0].name = manifest.files[1].name; } });
  blocked(await assessStagedMigration(options), "invalid_manifest");
  await writeBundle();
  await writeFile(join(bundle, "manifest.sig"), Buffer.alloc(65));
  blocked(await assessStagedMigration(options), "bundle_limit_exceeded");
  const outside = join(root, "outside");
  await mkdir(outside);
  // A noncanonical directory or symlink is never a route to another bundle.
  if (process.platform !== "win32") {
    await symlink(bundle, join(root, "alias"), "dir");
    blocked(await assessStagedMigration({ ...options, bundleName: "alias" }), "invalid_staging_location");
  }
});

test("symlink/hardlink metadata rejected before payload use", async (t) => {
  const { options, root, bundle, writeBundle, data } = await setup(t);
  const outside = join(root, "outside-meta.json");
  await writeFile(outside, data["metadata.json"]);
  await rm(join(bundle, "metadata.json"));
  if (process.platform !== "win32") {
    await symlink(outside, join(bundle, "metadata.json"));
    blocked(await assessStagedMigration(options), "unsafe_link_or_file");
    await rm(join(bundle, "metadata.json"));
  }
  try { await link(outside, join(bundle, "metadata.json")); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
      t.skip("hardlinks not supported in test environment");
      return;
    }
    throw error;
  }
  blocked(await assessStagedMigration(options), "unsafe_link_or_file");
  await rm(join(bundle, "metadata.json"));
  await writeBundle();
});

test("racy metadata replacement/write invalidates final read snapshot", async (t) => {
  const { root, bundle } = await setup(t);
  const reader = await StagedMigrationEvidenceReader.open(root, "fixture");
  for (const name of STAGED_MIGRATION_FILES) await reader.read(name);
  // Mutate after the precise read but before the final verification.
  const file = join(bundle, "metadata.json");
  const existing = await readFile(file);
  const edited = Buffer.from(existing);
  edited[edited.length - 1] ^= 1;
  await writeFile(file, edited);
  await assert.rejects(reader.verify(), (error) => error.code === "staging_changed");
});

test("caller trust pin cannot change while asynchronous staged reads run", async (t) => {
  const { options } = await setup(t);
  const expected = options.expectedManifestSha256;
  const pending = assessStagedMigration(options);
  options.expectedManifestSha256 = "f".repeat(64);
  options.expectedSource.teamId = "unrelated";
  options.trustedSigner.verifierId = "different";
  const result = await pending;
  assert.equal(result.status, "baseline-review-required");
  assert.equal(result.manifestSha256, expected);
});

test("oversized signed payload is rejected before decoding or allocating beyond the bound", async (t) => {
  const { options, data, writeBundle } = await setup(t);
  data["metadata.json"] = Buffer.alloc(4 * 1024 * 1024 + 1, 0x20);
  await writeBundle();
  blocked(await assessStagedMigration(options), "bundle_limit_exceeded");
});
