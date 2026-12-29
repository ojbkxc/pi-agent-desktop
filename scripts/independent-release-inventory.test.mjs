import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { createIndependentInventory, inputFiles, noticeFiles } from "./independent-release-inventory.mjs";

const source = { status: "clean", commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url));
const inspect = (override = {}, anchor = source) => createIndependentInventory({
  source: anchor,
  read: (path) => Object.hasOwn(override, path) ? override[path] : read(path),
});

test("source inventory is deterministic, hashes fixed inputs and retains ownership/notice evidence", () => {
  const report = inspect();
  assert.deepEqual(report, inspect());
  assert.equal(report.sourceStatus, "recorded");
  assert.equal(report.licenseStatus, "unverified");
  assert.equal(report.releaseStatus, "blocked");
  assert.deepEqual(report.source, source);
  assert.deepEqual(report.inputs.map(({ path }) => path), inputFiles);
  for (const input of report.inputs) {
    assert.equal(input.sha256, createHash("sha256").update(read(input.path)).digest("hex"));
  }
  assert.deepEqual(report.noticeFiles, noticeFiles.map((path) => ({ path, present: true })));
  assert.ok(report.declaredProjectLicenses.every(({ declaration }) => declaration === "MIT"));
  assert.equal(report.dependencyEvidence.cargo.length, 3);
  assert.ok(report.dependencyEvidence.cargo.every(({ licenseMetadata }) => licenseMetadata === "not-in-lockfile"));
  assert.ok(report.dependencyEvidence.npm.lockedEntries > 0);
  assert.ok(report.dependencyEvidence.npm.entriesWithLicenseMetadata <= report.dependencyEvidence.npm.lockedEntries);
  assert.deepEqual(report.issues, []);
});

test("dirty source, missing notice, malformed lock or mismatched component baseline cannot be recorded", () => {
  assert.equal(inspect({}, { ...source, status: "dirty" }).sourceStatus, "unverified");
  assert.equal(inspect({ LICENSE: Buffer.alloc(0) }).sourceStatus, "invalid");
  assert.equal(inspect({ "src-tauri/Cargo.lock": Buffer.from("bad-lock") }).sourceStatus, "invalid");
  const manifest = JSON.parse(read("src-tauri/resources/component-versions.json"));
  manifest.appVersion = "999.999.999";
  const bad = inspect({ "src-tauri/resources/component-versions.json": Buffer.from(JSON.stringify(manifest)) });
  assert.equal(bad.sourceStatus, "invalid");
  assert.equal(bad.compatibilityBaseline, null);
  assert.ok(bad.issues.some(({ code }) => code === "invalid-or-mismatched-baseline"));
});

test("unaddressed dependency sources are visible; source URLs never enter outputs", () => {
  const lock = JSON.parse(read("package-lock.json"));
  lock.packages["node_modules/fixture-no-license"] = {
    version: "1.0.0", resolved: "https://INPUT_SECRET_SENTINEL@example.invalid/code",
  };
  const report = inspect({ "package-lock.json": Buffer.from(JSON.stringify(lock)) });
  assert.equal(report.sourceStatus, "unverified");
  assert.ok(report.dependencyEvidence.npm.missingLicense.some(({ packagePath }) => packagePath === "node_modules/fixture-no-license"));
  assert.ok(report.dependencyEvidence.npm.unpinnedSources.some(({ packagePath }) => packagePath === "node_modules/fixture-no-license"));
  assert.doesNotMatch(JSON.stringify(report), /INPUT_SECRET_SENTINEL|example\.invalid/);
  assert.equal(report.releaseStatus, "blocked");
});
