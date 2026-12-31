/** Source-only publication checklist. No legal clearance, brand reservation,
 * installer/production action, secret environment read or model invocation. */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createIndependentInventory, noticeFiles } from "./independent-release-inventory.mjs";
import { inspectIndependentRelease } from "./independent-release-preflight.mjs";
import { windowsRefusalTest } from "./independent-windows-v2-refusal.mjs";

const reviewFiles = [...noticeFiles, "public/icons/catppuccin/LICENSE", "src-tauri/crates/team-store/src/native_probe.rs",
  "src-tauri/crates/team-store/src/owned_storage.rs", "src-tauri/crates/team-store/src/owned_v2.rs"].filter((path, i, items) => items.indexOf(path) === i).sort();
const platformGates = [
  { platform: "linux-x64", nativeV2Policy: "synthetic-opt-in-only", developmentGate: "same-run Linux native-smoke and candidate-evidence-readback", required: ["exact-candidate-Linux-WebView-smoke", "complete-assembled-runtime-and-native-library-license-audit", "signed-install-coexistence-and-updater"] },
  { platform: "linux-arm64", nativeV2Policy: "unix-source-branch-not-platform-verified", developmentGate: "native ARM64 development build and real WebView smoke", required: ["ARM64-native-build-and-bounded-synthetic-rehearsal", "complete-ARM64-payload-license-audit", "signed-install-coexistence-and-updater"] },
  { platform: "macos-arm64", nativeV2Policy: "unix-source-branch-not-platform-verified", developmentGate: "real Apple Silicon macOS native runtime and WebView smoke", required: ["real-ARM64-native-build-and-synthetic-rehearsal", "bundle-runtime-and-helper-identity-and-notices", "signed-notarized-install-coexistence-and-updater"] },
  { platform: "macos-x64", nativeV2Policy: "unix-source-branch-not-platform-verified", developmentGate: "actual macos-intel-native-preassembly and macOS x64 standalone byte/runtime gate; native WebView and full SDK remain required", required: ["real-x64-native-build-and-synthetic-rehearsal", "bundle-runtime-and-helper-identity-and-notices", "signed-notarized-install-coexistence-and-updater"] },
  { platform: "windows-x64", nativeV2Policy: "unsupported-platform-no-fallback", developmentGate: `actual Windows Rust ${windowsRefusalTest} and exact same-domain-run artifact readback`, required: ["actual-exact-Windows-Rust-refusal-test-and-receipt-readback", "Windows-desktop-build-and-UI-deny-without-native-v2", "secure-non-unix-storage-design-and-tests-before-enabling-v2", "complete-Windows-runtime-license-audit", "signed-install-coexistence-and-updater"] },
];
// Exact GitHub check names are a source-level requirement, not observed CI
// results. Different workflows have different run IDs; evidence must match
// the same commit/tree across workflows and the exact run/attempt within each.
export const platformDevelopmentChecks = Object.freeze({
  "linux-x64": [
    { workflow:".github/workflows/independent-checks.yml", job:"checks" },
    { workflow:".github/workflows/independent-checks.yml", job:"e2e" },
    { workflow:".github/workflows/independent-checks.yml", job:"native-smoke" },
    { workflow:".github/workflows/independent-checks.yml", job:"candidate-evidence-readback" },
  ],
  "windows-x64": [
    { workflow:".github/workflows/independent-windows.yml", job:"windows-native-preassembly" },
    { workflow:".github/workflows/independent-domain.yml", job:"windows-v2-refusal-readback" },
    { workflow:".github/workflows/independent-domain.yml", job:"windows-owned-fixture" },
  ],
  "macos-x64": [
    { workflow:".github/workflows/independent-macos.yml", job:"macos-intel-native-preassembly" },
  ],
});
export function createIndependentReleaseReview({ inventory = createIndependentInventory(), identity = inspectIndependentRelease() } = {}) {
  const sourceEvidence = reviewFiles.map(path => {
    const entry = inventory.inputs.find(row => row.path === path);
    return entry ? { path, sha256: entry.sha256, bytes: entry.bytes } : { path, status: "not-observed" };
  });
  return { schemaVersion: 1, scope: "independent-publication-review-not-authorization", source: inventory.source,
    sourceStatus: inventory.sourceStatus === "recorded" && sourceEvidence.every(x => x.sha256) ? "review-inputs-recorded" : "review-inputs-unverified",
    publicIdentityConfigurationStatus: identity.configurationStatus, sourceEvidence,
    // Historical CI evidence from another commit cannot satisfy current exact
    // candidate; no platform gets a verified release status here.
    ciEvidencePolicy: {
      source:inventory.source, crossWorkflowBinding:"same-exact-commit-and-tree", withinWorkflowBinding:"exact-run-and-attempt",
      acceptedConclusion:"completed-success-only", missingQueuedCancelledFailedOrStale:"not-verified",
      priorRunSubstitution:false, sourceOnlyNoCiObservation:true, releaseAuthorization:false,
    },
    platforms: platformGates.map(row => ({ ...row, requiredWorkflowJobs:platformDevelopmentChecks[row.platform]??[], developmentEvidence: "exact-candidate-ci-required", installerStatus: "unverified", releaseStatus: "blocked" })),
    sourcePublicationGates: [
      { id: "owner-approved-new-brand-and-repository", state: "pending-owner" },
      { id: "preserve-upstream-mit-copyright-history-and-contributions", state: "review-required" },
      { id: "verify-Opensky-source-snapshot-and-original-notice-retention", state: "review-required" },
      { id: "verify-Kero-streamdown-remend-fonts-Catppuccin-and-native-art-assets", state: "review-required" },
      { id: "review-owned-team-engine-origin-and-third-party-vendoring", state: "review-required" },
      { id: "review-optional-redteam-and-builtin-skill-upstream-terms", state: "review-required" },
      { id: "review-license-expressions-and-redistribution-obligations-for-locked-direct-and-transitive-dependencies", state: "review-required" },
      { id: "verify-actual-Node-npm-SDK-WASM-native-and-platform-installer-license-texts", state: "assembled-payload-required" },
      { id: "separate-owner-approved-publication-credential-and-private-data-review", state: "review-required" },
      { id: "dedicated-independent-signing-keys-feed-repository-and-installed-updater-tests", state: "not-authorized" },
    ],
    // This preflight never grants permission to publish source, artifacts, or
    // installers even when structural public configuration is valid.
    openSourcePublicationStatus: "blocked", licenseStatus: "unverified", releaseStatus: "blocked",
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) { console.error("Release review takes no paths or credential arguments"); process.exitCode = 1; }
  else {
    const report = createIndependentReleaseReview();
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.sourceStatus === "review-inputs-recorded" ? 0 : 1;
  }
}
