/** Receipt emitted only after the actual Linux WebView smoke verifies all
 * synthetic V1/V2 boundaries and cleans its own runtime. The exact binary
 * bytes are a separate bounded development artifact, not raw IPC receipts. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join, sep } from "node:path";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { candidateRun } from "./independent-evidence-run.mjs";

const sha = /^[a-f0-9]{64}$/;
export const nativeEvidenceInputs = [
  "scripts/independent-native-smoke.mjs", "scripts/independent-native-nonprobe.mjs", "src-tauri/tauri.independent.nonprobe.conf.json",
  "src-tauri/src/combined_workbench_probe.rs", "src-tauri/src/combined_workbench_probe.js",
  "src-tauri/src/shell/window.rs", "src-tauri/capabilities/independent-team-probe.json", "src-tauri/permissions/independent-team-probe.toml",
  "scripts/independent-native-evidence.mjs", "scripts/independent-native-binary.mjs",
  "src-tauri/tauri.independent.dev.conf.json",
  "src-tauri/src/lib.rs", "src-tauri/capabilities/independent-team-v2-command-probe.json", "src-tauri/permissions/independent-team-v2-command-probe.toml",
  "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
  "src-tauri/crates/team-store/Cargo.toml", "src-tauri/crates/team-store/Cargo.lock",
  "src-tauri/crates/team-store/tests/fixtures/native-command-probe-v1.json",
  "tests/fixtures/synthetic-team-plan-v2.json", "tests/fixtures/synthetic-v2-replay-receipts.json",
  "src-tauri/crates/team-store/src/native_v2_session.rs", "src-tauri/crates/team-store/src/native_v2_event_page.rs", "tests/fixtures/synthetic-v2-session-replay-receipt.json", "tests/fixtures/synthetic-v2-session-event-pages.json",
  "tests/fixtures/synthetic-v2-plan-ingress.json", "tests/fixtures/synthetic-v2-reviewed-plan.json",
  "components/AgentTeams/SyntheticV2SessionProbePanel.tsx", "components/AgentTeams/SyntheticV2DeveloperEntry.tsx", "lib/team-contract/native-v2-session-client.ts", "lib/team-contract/native-v2-session-fixture.ts", "lib/team-contract/baseline-v2-receipt.ts", "lib/team-contract/native-v2-capability.ts", "lib/edition-mode.ts", "hooks/useI18n.tsx", "lib/i18n/locale-plugins.ts",
].sort();
export const nativeSmokeChecks = [
  "actual-nonprobe-binary-cargo-graph-linkage-and-webview-acl-denial", "combined-workbench-probe-without-opt-in-denied", "combined-workbench-diagnostic-without-opt-in-denied", "identity-retry", "no-early-webview-navigation", "desktop-instance-lock-owned", "projection-validation-v1", "owned-query-v1-synthetic",
  "owned-command-v1-synthetic", "owned-command-v2-synthetic", "native-v2-capability-allow-deny-scope", "native-v2-capability-no-opt-in-denied", "native-v2-reviewed-session-lifecycle", "native-v2-session-capability-and-opt-out", "native-v2-session-real-react-webview-positive-and-optout", "native-v2-session-real-react-event-pages-local-navigation", "denied-autostart", "clean-process-group-exit", "temporary-state-removed",
].sort();
export const nativeProbeFeatures = ["independent-query-probe", "independent-v2-probe"];
export function nativeInputEvidence(inputs) {
  return nativeEvidenceInputs.map(path => {
    const entry = inputs.find(x => x.path === path);
    if (!entry || !sha.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes <= 0) throw new Error("native fixed input evidence missing");
    return { path, bytes: entry.bytes, sha256: entry.sha256 };
  });
}

// Accept only the actual owned debug binary beneath our Linux smoke temp root,
// not a supplied installation, a symlink, stable artifact or arbitrary file.
export async function hashNativeSmokeBinary(binary) {
  if (process.platform !== "linux") throw new Error("native smoke evidence is Linux-only");
  const root = await realpath(tmpdir());
  const path = resolve(binary);
  const rel = path.slice(root.length + 1);
  if (!path.startsWith(root + sep) || !/^pi-independent-native-smoke-[A-Za-z0-9]+\/\.pi-agent-independent-development\/cargo-target\/debug\/pi-agent-desktop$/.test(rel) || await realpath(path) !== path) throw new Error("native smoke binary not in owned temp root");
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 512 * 1024 * 1024) throw new Error("invalid native smoke binary");
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) { bytes += chunk.length; hash.update(chunk); }
  if (bytes !== stat.size) throw new Error("native smoke binary changed during digest");
  return hash.digest("hex");
}

export function nativeSmokeEvidence({ v2Verified, capabilityVerified, sessionUiVerified, binarySha256, binaryPayload, nonprobePayload, inventory, run, platform, architecture }) {
  if (platform !== "linux" || !["x64", "arm64"].includes(architecture) || v2Verified !== true || capabilityVerified !== true || sessionUiVerified !== true || !sha.test(binarySha256)
    || !binaryPayload || !sha.test(binaryPayload.manifestSha256) || binaryPayload.binarySha256!==binarySha256 || !Number.isSafeInteger(binaryPayload.bytes) || binaryPayload.bytes<1 || binaryPayload.bytes>512*1024*1024
    || !nonprobePayload || !sha.test(nonprobePayload.manifestSha256) || !sha.test(nonprobePayload.binarySha256) || nonprobePayload.binarySha256===binarySha256 || !Number.isSafeInteger(nonprobePayload.bytes) || nonprobePayload.bytes<1 || nonprobePayload.bytes>512*1024*1024
    || inventory?.sourceStatus !== "recorded" || inventory.source?.status !== "clean" || !run) throw new Error("native smoke evidence prerequisites failed");
  return { schemaVersion: 1, scope: "verified-linux-native-development-webview-not-installer", source: inventory.source, candidateRun: run,
    platform, architecture, identifier: "com.ojbkxc.pi-agent-independent-dev", buildFeatures: nativeProbeFeatures, binarySha256, binaryPayload, nonprobePayload,
    evidenceInputs: nativeInputEvidence(inventory.inputs), checks: nativeSmokeChecks, v2Verified: true, capabilityVerified: true, sessionUiVerified: true,
    releaseStatus: "blocked", licenseStatus: "unverified", packagedPayloadVerified: false, signedVerified: false };
}

export async function writeNativeSmokeEvidence({ v2Verified, capabilityVerified, sessionUiVerified, binarySha256, binaryPayload, nonprobePayload }) {
  // Local native smoke may be exercised outside CI; no release artifact is
  // implied or emitted. CI must produce a positive receipt only after cleanup.
  if (process.env.GITHUB_ACTIONS !== "true") return;
  if (!process.env.RUNNER_TEMP) throw new Error("native smoke evidence requires isolated runner temp");
  const receipt = nativeSmokeEvidence({ v2Verified, capabilityVerified, sessionUiVerified, binarySha256, binaryPayload, nonprobePayload, inventory: createIndependentInventory(), run: candidateRun(), platform: process.platform, architecture: process.arch });
  const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`);
  await writeFile(join(process.env.RUNNER_TEMP, "independent-native-smoke-evidence.json"), bytes, { flag: "wx" });
  console.log(JSON.stringify({ scope: receipt.scope, nativeReceiptSha256: createHash("sha256").update(bytes).digest("hex"), v2Verified: true, capabilityVerified: true, sessionUiVerified: true, releaseStatus: "blocked" }));
}
