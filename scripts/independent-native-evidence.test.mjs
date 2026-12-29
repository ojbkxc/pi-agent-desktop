import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import test from "node:test";
import { load } from "js-yaml";
import { nativeEvidenceInputs, nativeSmokeEvidence, nativeSmokeChecks, nativeProbeFeatures, hashNativeSmokeBinary } from "./independent-native-evidence.mjs";

const sha256 = "a".repeat(64);
function options() {
  return { v2Verified: true, capabilityVerified: true, sessionUiVerified: true, binarySha256: sha256, platform: "linux", architecture: "x64", run: { runId: "123", attempt: "1" },
    inventory: { sourceStatus: "recorded", source: { status: "clean", commitSha: "a".repeat(40), treeSha: "b".repeat(40) }, inputs: nativeEvidenceInputs.map(path => ({ path, bytes: 1, sha256 })) } };
}

test("native receipt is Linux-only, binds exact fixed input digests, and cannot imply a signed/packaged installer", () => {
  const result = nativeSmokeEvidence(options());
  assert.equal(result.scope, "verified-linux-native-development-webview-not-installer");
  assert.deepEqual(result.checks, nativeSmokeChecks);
  assert.deepEqual(result.buildFeatures, nativeProbeFeatures);
  assert.equal(result.packagedPayloadVerified, false);
  assert.equal(result.signedVerified, false);
  assert.equal(result.releaseStatus, "blocked");
  assert.equal(result.licenseStatus, "unverified");
  assert.throws(() => nativeSmokeEvidence({ ...options(), platform: "darwin" }));
  assert.throws(() => nativeSmokeEvidence({ ...options(), platform: "win32" }));
  assert.throws(() => nativeSmokeEvidence({ ...options(), v2Verified: false }));
  assert.throws(() => nativeSmokeEvidence({ ...options(), capabilityVerified: false }));
  assert.throws(() => nativeSmokeEvidence({ ...options(), sessionUiVerified: false }));
  assert.throws(() => nativeSmokeEvidence({ ...options(), binarySha256: "fake" }));
  const absent = options(); absent.inventory.inputs.pop();
  assert.throws(() => nativeSmokeEvidence(absent), /fixed input evidence missing/);
});

test("hash helper reads only actual owned temp path, rejects external and symlink sources", { skip: process.platform !== "linux" }, async t => {
  const parent = await mkdtemp(join(tmpdir(), "pi-independent-native-smoke-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const file = join(parent, ".pi-agent-independent-development", "cargo-target", "debug", "pi-agent-desktop");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "synthetic binary fixture, never executed");
  assert.equal(await hashNativeSmokeBinary(file), createHash("sha256").update("synthetic binary fixture, never executed").digest("hex"));
  const outside = join(parent, "outside"); await writeFile(outside, "must not be fingerprinted");
  await assert.rejects(hashNativeSmokeBinary(outside), /not in owned temp root/);
  await rm(file); await symlink(outside, file);
  await assert.rejects(hashNativeSmokeBinary(file), /not in owned temp root/);
});

test("native evidence artifact requires successful smoke and publishes JSON only; aggregate reads same-run artifact", () => {
  const workflow = load(readFileSync(new URL("../.github/workflows/independent-checks.yml", import.meta.url), "utf8"));
  const native = workflow.jobs["native-smoke"];
  const upload = native.steps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(upload.if, undefined, "upload only on smoke success");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(upload.with.name, "independent-native-smoke-evidence");
  assert.match(upload.with.path, /independent-native-smoke-evidence\.json$/);
  assert.ok(workflow.jobs["candidate-evidence-readback"].needs.includes("native-smoke"));
  assert.ok(workflow.jobs["candidate-evidence-readback"].steps.some(step => step.with?.name === upload.with.name));
});
