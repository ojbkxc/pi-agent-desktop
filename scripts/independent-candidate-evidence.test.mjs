import assert from "node:assert/strict";
import test from "node:test";
import { candidateRun, verifyCandidateReceipts } from "./independent-candidate-evidence.mjs";
import { nativeEvidenceInputs, nativeSmokeChecks, nativeProbeFeatures } from "./independent-native-evidence.mjs";

function fixture() {
  const source = { status: "clean", commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
  const run = { runId: "123", attempt: "2" };
  const common = { schemaVersion: 1, source, candidateRun: { runId: "123", attempt: "1" }, releaseStatus: "blocked", licenseStatus: "unverified", platform: "linux", architecture: "x64" };
  const runtimeSource = { node: { version: "22.19.0", status: "runtime-license-not-observed", notices: [] } };
  const digest = { bytes: 10, sha256: "a".repeat(64) };
  const changed = { bytes: 12, sha256: "b".repeat(64) };
  const sdk = "@earendil-works/pi-coding-agent";
  const attribution = { ...common, scope: "candidate-original-attribution-texts-not-built-payload", sourceAudit: { source, platform: "linux", architecture: "x64" }, runtime: runtimeSource };
  const runtime = { ...common, scope: "verified-partial-runtime-input-staging-not-app-payload", recipe: "actual-desktop-runtime-inputs", reproductionStatus: "verified-two-source-stages", runtime: runtimeSource,
    files: [
      { path: `resources/server/node_modules/${sdk}/package.json`, sourcePath: `node_modules/${sdk}/package.json`, original: digest, staged: changed, transform: "sdk-bundle-entry-rewrite" },
      { path: "resources/server/node_modules/jiti/index.js", sourcePath: "node_modules/jiti/index.js", original: digest, staged: digest, transform: null },
      { path: "resources/node/node", sourcePath: "node-distribution/executable", original: digest, staged: digest, transform: null },
    ], bytes: 32, scan: { files: 3, prohibited: 0 }, packages: [{ path: sdk, sourcePath: `node_modules/${sdk}`, version: "1.0.0" }, { path: "jiti", sourcePath: "node_modules/jiti", version: "1.0.0" }] };
  const trace = { ...common, scope: "verified-next-standalone-trace-not-final-payload", runtimePreflight: { status: "verified", identity: "verified-own-child", compiledIndependentUpdate: "denied-stable-feed" },
    files: [{ path: "server.js", origin: "next-generated-standalone-entry", sourcePath: null, ...digest }, { path: "node_modules/jiti/index.js", origin: "locked-local-package-copy", sourcePath: "node_modules/jiti/index.js", ...digest }], bytes: 20, scan: { files: 2, prohibited: 0 }, packages: [{ path: "node_modules/jiti", name: "jiti", version: "1.0.0" }] };
  const nativeInputs = nativeEvidenceInputs.map(path => ({ path, ...digest }));
  const native = { ...common, scope: "verified-linux-native-development-webview-not-installer", identifier: "com.ojbkxc.pi-agent-independent-dev", buildFeatures: nativeProbeFeatures,
    binarySha256: "a".repeat(64), binaryPayload:{manifestSha256:"b".repeat(64),binarySha256:"a".repeat(64),bytes:128}, nonprobePayload:{manifestSha256:"c".repeat(64),binarySha256:"d".repeat(64),bytes:100}, evidenceInputs: nativeInputs, checks: nativeSmokeChecks, v2Verified: true, capabilityVerified: true, sessionUiVerified: true, packagedPayloadVerified: false, signedVerified: false };
  return structuredClone({ source, run, attribution, runtime, trace, native, nativeInputs, lock: { packages: { [`node_modules/${sdk}`]: { version: "1.0.0" }, "node_modules/jiti": { version: "1.0.0" } } } });
}

test("same run receipts bind exact source, lock, platform, evidence and remain release blocked", () => {
  const result = verifyCandidateReceipts(fixture());
  assert.equal(result.evidenceStatus, "verified-same-run-development-receipts");
  assert.equal(result.releaseStatus, "blocked");
  assert.equal(result.licenseStatus, "unverified");
  assert.equal(result.nodeLicenseObserved, false);
  assert.equal(result.traceFiles, 2);
  assert.equal(result.runtimeBytes, 32);
  assert.equal(result.nativeV2Verified, true);
  assert.equal(result.nativeCapabilityVerified, true);
  assert.equal(result.nativeSessionUiVerified, true);
  assert.equal(candidateRun({ GITHUB_ACTIONS: "false" }), null);
  assert.throws(() => candidateRun({ GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "invalid", GITHUB_RUN_ATTEMPT: "1" }));
});

test("reject stale/cross-run evidence, missing runtime proof, false release claim and identity drift", () => {
  const cases = [
    ["candidate-source-anchor-mismatch", x => { x.trace.source = { ...x.source, treeSha: "c".repeat(40) }; }],
    ["candidate-run-mismatch", x => { x.trace.candidateRun = { runId: "124", attempt: "1" }; }],
    ["candidate-run-mismatch", x => { x.trace.candidateRun = { runId: "123", attempt: "3" }; }],
    ["runtime-reproduction-not-verified", x => { delete x.runtime.reproductionStatus; }],
    ["standalone-preflight-not-verified", x => { x.trace.runtimePreflight.status = "blocked"; }],
    ["candidate-scope-or-gate-mismatch", x => { x.attribution.releaseStatus = "ready"; }],
    ["candidate-platform-mismatch", x => { x.trace.architecture = "aarch64"; }],
    ["native-smoke-evidence-mismatch", x => { x.native.platform = "win32"; }],
    ["native-smoke-evidence-mismatch", x => { x.native.v2Verified = false; }],
    ["native-smoke-evidence-mismatch", x => { x.native.capabilityVerified = false; }],
    ["native-smoke-evidence-mismatch", x => { delete x.native.binaryPayload; }],
    ["native-smoke-evidence-mismatch", x => { delete x.native.nonprobePayload; }],
    ["native-smoke-evidence-mismatch", x => { x.native.sessionUiVerified = false; }],
    ["native-smoke-evidence-mismatch", x => { x.native.checks = x.native.checks.slice(1); }],
    ["native-smoke-evidence-mismatch", x => { x.native.evidenceInputs = x.native.evidenceInputs.slice(1); }],
    ["native-smoke-evidence-mismatch", x => { x.native.packagedPayloadVerified = true; }],
    ["candidate-run-mismatch", x => { x.native.candidateRun = { runId: "124", attempt: "1" }; }],
    ["candidate-runtime-source-mismatch", x => { x.runtime.runtime = { node: { version: "99.0.0" } }; }],
    ["runtime-lock-identity-mismatch", x => { x.runtime.packages[1].version = "2.0.0"; }],
    ["trace-lock-identity-mismatch", x => { x.trace.packages[0].name = "other"; }],
    ["runtime-file-package-provenance-mismatch", x => { x.runtime.files[1].sourcePath = "node_modules/other/index.js"; }],
    ["runtime-file-receipt-invalid", x => { x.runtime.files[1].staged = { ...x.runtime.files[1].staged, sha256: "f".repeat(64) }; }],
    ["trace-file-receipt-invalid", x => { x.trace.files.push(x.trace.files[0]); x.trace.scan.files++; }],
  ];
  for (const [code, change] of cases) { const input = fixture(); change(input); assert.equal(verifyCandidateReceipts(input).code, code); }
});
