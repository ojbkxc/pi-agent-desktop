import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { createIndependentReleaseReview } from "./independent-release-review.mjs";
import { createIndependentInventory, sourceGitEnvironment } from "./independent-release-inventory.mjs";
import { confirmedWindowsRefusal, windowsRefusalTest, windowsCompilerEnvironment, windowsRefusalDiagnostics } from "./independent-windows-v2-refusal.mjs";

const source = { status: "clean", commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
const inventory = createIndependentInventory({ source });
const run = { runId: "123", attempt: "1" };
const stdout = `running 1 test\r\ntest ${windowsRefusalTest} ... ok\r\r\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 72 filtered out; finished in 0.01s\r\n`;

test("source publication review never treats source hashes or structurally ready identity as authorization", () => {
  const report = createIndependentReleaseReview({ inventory, identity: { configurationStatus: "ready" } });
  assert.equal(report.sourceStatus, "review-inputs-recorded");
  assert.equal(report.publicIdentityConfigurationStatus, "ready");
  assert.equal(report.openSourcePublicationStatus, "blocked");
  assert.equal(report.releaseStatus, "blocked");
  assert.equal(report.licenseStatus, "unverified");
  const windows = report.platforms.find(row => row.platform === "windows-x64");
  assert.equal(windows.nativeV2Policy, "unsupported-platform-no-fallback");
  assert.ok(windows.required.includes("secure-non-unix-storage-design-and-tests-before-enabling-v2"));
  const mac=report.platforms.find(row=>row.platform==="macos-x64");
  assert.deepEqual(mac.requiredWorkflowJobs,[{workflow:".github/workflows/independent-macos.yml",job:"macos-intel-native-preassembly"}]);
  assert.ok(windows.requiredWorkflowJobs.some(row=>row.workflow===".github/workflows/independent-windows.yml"&&row.job==="windows-native-preassembly"));
  assert.deepEqual(report.ciEvidencePolicy,{source,crossWorkflowBinding:"same-exact-commit-and-tree",withinWorkflowBinding:"exact-run-and-attempt",
    acceptedConclusion:"completed-success-only",missingQueuedCancelledFailedOrStale:"not-verified",priorRunSubstitution:false,sourceOnlyNoCiObservation:true,releaseAuthorization:false});
  assert.ok(report.platforms.every(row => row.developmentEvidence === "exact-candidate-ci-required" && row.installerStatus === "unverified" && row.releaseStatus === "blocked"));
  assert.ok(report.sourcePublicationGates.some(row => row.id.includes("Opensky") && row.state === "review-required"));
  assert.ok(report.sourcePublicationGates.some(row => row.id.includes("Node-npm") && row.state === "assembled-payload-required"));
});

test("Windows receipt requires real platform and exactly one successful refusal; zero tests is not success", () => {
  const input = { platform: "win32", architecture: "x64", exitCode: 0, stdout, inventory, run };
  // Normalize the fixture to the actual harness line endings.
  input.stdout = stdout.replace(/\r\r\n/g, "\r\n");
  const receipt = confirmedWindowsRefusal(input);
  assert.equal(receipt.nativeV2Supported, false);
  assert.equal(receipt.desktopVerified, false);
  assert.equal(receipt.pathFallback, false);
  assert.equal(receipt.releaseStatus, "blocked");
  assert.throws(() => confirmedWindowsRefusal({ ...input, platform: "linux" }));
  assert.throws(() => confirmedWindowsRefusal({ ...input, architecture: "arm64" }));
  assert.throws(() => confirmedWindowsRefusal({ ...input, exitCode: 1 }));
  assert.throws(() => confirmedWindowsRefusal({ ...input, stdout: "running 0 tests\ntest result: ok. 0 passed; 0 failed" }));
  assert.throws(() => confirmedWindowsRefusal({ ...input, stdout: input.stdout + "\nrunning 1 test\n" }));
  assert.deepEqual(windowsCompilerEnvironment({ PATH: "compiler path", TAURI_SIGNING_PRIVATE_KEY: "private", OPENAI_API_KEY: "private", SystemRoot: "windows" }), { PATH: "compiler path", SystemRoot: "windows" });
});

test("independent Windows refusal CI tests locked store on actual Windows, publishes receipt not an app", () => {
  const workflow = load(readFileSync(new URL("../.github/workflows/independent-domain.yml", import.meta.url), "utf8"));
  const job = workflow.jobs["windows-v2-refusal"];
  assert.equal(job["runs-on"], "windows-latest");
  assert.deepEqual(job.steps.flatMap(step => step.run ? [step.run] : []), ["cargo fetch --manifest-path src-tauri/crates/team-store/Cargo.toml --locked", "node scripts/independent-windows-v2-refusal.mjs"]);
  const artifact = job.steps.find(step => step.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(artifact.with["if-no-files-found"], "error");
  assert.match(artifact.with.path, /independent-windows-v2-refusal\.json$/);
  assert.match(artifact.with.name, /steps\.refusal\.outputs\.receipt_attempt/);
  const readback=workflow.jobs["windows-v2-refusal-readback"];
  assert.equal(readback.needs,"windows-v2-refusal");
  assert.equal(readback["runs-on"],"ubuntu-latest");
  const download=readback.steps.find(step=>step.uses?.startsWith("actions/download-artifact@"));
  assert.match(download.with.name,/needs\.windows-v2-refusal\.outputs\.receipt_attempt/);
  assert.equal(download.with["run-id"],undefined,"only this workflow's actual Windows artifact");
  const verify=readback.steps.find(step=>step.run==="node scripts/independent-windows-refusal-readback.mjs");
  assert.match(verify.env.WINDOWS_RECEIPT_SHA256,/needs\.windows-v2-refusal\.outputs\.receipt_sha256/);
  assert.deepEqual(workflow.permissions,{contents:"read"});
});

test("source review preserves platform-local evidence bytes while parsing CRLF Cargo inputs", () => {
  const normalized = createIndependentInventory({ source, read: path => {
    const data = readFileSync(new URL(`../${path}`, import.meta.url));
    return /Cargo\.(toml|lock)$/.test(path) ? Buffer.from(data.toString("utf8").replace(/\r?\n/g, "\r\n")) : data;
  } });
  assert.equal(normalized.sourceStatus, "recorded");
  const language=normalized.declaredProjectLicenses.find(row=>row.path==="src-tauri/crates/language-service/Cargo.toml");
  assert.ok(language,"original crate must remain in source inventory");
  assert.equal(language.declaration,null,"private original crate has no independent license declaration yet");
  assert.ok(normalized.declaredProjectLicenses.filter(row=>row!==language).every(row=>row.declaration==="MIT"));
  assert.notEqual(normalized.inputs.find(row => row.path === "src-tauri/Cargo.lock").sha256, inventory.inputs.find(row => row.path === "src-tauri/Cargo.lock").sha256);
});


test("Windows refusal failure diagnostics classify safe structured compiler errors without raw text or path", () => {
  const output = JSON.stringify({ reason: "compiler-message", message: { level: "error", code: { code: "E0425" }, message: "private-shaped-canary", spans: [{ is_primary: true, file_name: "C:\\users\\fixture\\native_probe.rs", line_start: 42 }] } });
  const result = windowsRefusalDiagnostics({ status: 101, stdout: output, stderr: "link.exe private-shaped-canary" }, inventory);
  assert.deepEqual(result.compilerErrors, [{ code: "E0425", spans: [{ file: "native_probe.rs", line: 42 }] }]);
  assert.equal(result.phase, "cargo-execution");
  assert.equal(result.errorCategory, "possible-msvc-linker");
  assert.doesNotMatch(JSON.stringify(result), /private-shaped-canary|users/);
  assert.equal(windowsRefusalDiagnostics({ status: 0, stdout: "running 0 tests" }, inventory).phase, "exact-test-receipt");
});


test("Windows source git retains bounded platform environment and refuses inherited credentials or git config",()=>{
  const env=sourceGitEnvironment({Path:"git path",PATHEXT:".EXE",SystemRoot:"C:\\Windows",USERPROFILE:"C:\\runner",GIT_CONFIG_GLOBAL:"foreign",GITHUB_TOKEN:"secret",SSH_AUTH_SOCK:"secret"},"win32");
  assert.equal(env.Path,"git path");assert.equal(env.SystemRoot,"C:\\Windows");assert.equal(env.PATHEXT,".EXE");
  assert.equal(env.GIT_CONFIG_GLOBAL,"NUL");assert.equal(env.GIT_CONFIG_NOSYSTEM,"1");
  assert.ok(!("GITHUB_TOKEN" in env)&&!("SSH_AUTH_SOCK" in env));
  const unavailable=windowsRefusalDiagnostics({status:0,stdout}, {...inventory,sourceStatus:"unverified",source:{status:"unavailable"}});
  assert.equal(unavailable.phase,"source-inventory");assert.equal(unavailable.sourceAnchorStatus,"unavailable");
  assert.equal(unavailable.errorCategory,"unclassified");
});
