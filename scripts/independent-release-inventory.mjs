/**
 * Offline release-input inventory. This records reproducible source anchors and
 * existing license evidence, not an SBOM of built artifacts or legal clearance.
 * Only fixed repository inputs are read. No environment credential, user path,
 * dependency installation, network, signing or release operation.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
export const noticeFiles = [
  "LICENSE",
  "public/THIRD_PARTY_NOTICES.txt",
  "public/licenses/noto-sans-mono-OFL.txt",
  "lib/desktop-control/NOTICE.md",
  "lib/desktop-control/platform/NOTICE.md",
  "public/icons/catppuccin/LICENSE",
  "optional-skills/redteam/LICENSE",
  "optional-skills/redteam/NOTICE.md",
  "builtin-skills/testcase-playbook/LICENSE",
  "scripts/fixtures/pinned-owned-queue-sdk-overlay.NOTICE",
];
const cargoManifests = [
  "src-tauri/Cargo.toml",
  "src-tauri/crates/team-domain/Cargo.toml",
  "src-tauri/crates/team-store/Cargo.toml",
  "src-tauri/crates/session-history/Cargo.toml",
  "src-tauri/crates/session-runtime/Cargo.toml",
  "src-tauri/crates/language-service/Cargo.toml",
  "src-tauri/crates/independent-launcher/Cargo.toml",
  "src-tauri/crates/plugin-contract/Cargo.toml",
  "src-tauri/crates/plugin-package/Cargo.toml",
];
const cargoLocks = cargoManifests.map((path) => path.replace("Cargo.toml", "Cargo.lock"));
export const inputFiles = [...noticeFiles, ...cargoManifests, ...cargoLocks,
  "package.json", "package-lock.json", "next.config.ts",
  "src-tauri/build.rs", "src-tauri/tauri.conf.json",
  "src-tauri/tauri.independent.dev.conf.json", "src-tauri/pi-agent-desktop-package.json",
  "src-tauri/resources/component-versions.json", "scripts/release-component-pins.json",
  "scripts/prepare-desktop.mjs", "scripts/independent-dev.mjs",
  "scripts/fixtures/pixh-release-public-plan.draft.json", "scripts/pixh-packaging-preflight.mjs", "scripts/pixh-packaging-preflight.test.mjs",
  "scripts/pixh-resource-layout.mjs", "scripts/pixh-resource-stage.mjs", "scripts/pixh-resource-stage.test.mjs",
  "src-tauri/public-release-guard.rs", "src-tauri/tauri.windows.conf.json", "src-tauri/tauri.linux.conf.json",
  "desktop/server-helper-Info.plist", "src-tauri/installer-hooks.nsh", ".github/workflows/release.yml",
  "scripts/independent-release-preflight.mjs", "scripts/independent-release-inventory.mjs",
  "lib/edition-mode.ts",
  "scripts/stage-package.mjs", "scripts/sdk-bundle.mjs",
  "scripts/independent-license-audit.mjs", "scripts/independent-attribution-stage.mjs", "scripts/independent-attribution-verify.mjs", "scripts/independent-runtime-stage.mjs", "scripts/independent-runtime-package-payload.mjs", "scripts/independent-runtime-module-probe.mjs", "scripts/independent-node-binary.mjs", "scripts/independent-standalone-trace.mjs", "scripts/independent-standalone-payload.mjs", "scripts/independent-standalone-probe.mjs", "scripts/independent-web-assets.mjs",
  "instrumentation.ts", "instrumentation-node.ts", "scripts/independent-standalone-network.cjs", "scripts/independent-linux-system-linkage.mjs", "scripts/independent-linux-system-linkage.test.mjs", "scripts/independent-candidate-evidence.mjs", "scripts/independent-preassembly-evidence.mjs",
  "scripts/independent-evidence-run.mjs", "scripts/independent-native-evidence.mjs", "scripts/independent-native-binary.mjs", "scripts/independent-development-assembly.mjs",
  "scripts/independent-release-review.mjs", "scripts/independent-e2e-shards.json", "scripts/independent-e2e-shards.mjs", ".github/workflows/independent-checks.yml", ".github/workflows/independent-windows.yml", ".github/workflows/independent-macos.yml", "scripts/independent-windows-v2-refusal.mjs",
  "scripts/independent-windows-refusal-readback.mjs", "scripts/independent-windows-owned-fixture.mjs", ".github/workflows/independent-domain.yml",
  "src-tauri/crates/team-store/src/native_probe.rs", "src-tauri/crates/team-store/src/owned_storage.rs", "src-tauri/crates/team-store/src/owned_v2.rs",
  "src-tauri/crates/team-store/src/owned_v2_actor.rs", "src-tauri/crates/team-store/src/owned_v2_reviewed_actor.rs", "src-tauri/crates/team-store/src/baseline_v2_review.rs",
  "lib/team-contract/baseline-v2-review.ts", "lib/team-contract/native-v2-capability.ts", "tests/fixtures/synthetic-v2-reviewed-plan.json", "tests/fixtures/synthetic-v2-plan-ingress.json",
  "lib/team-contract/migration-inventory-preview.ts", "lib/team-contract/staged-source-inventory.ts", "tests/fixtures/synthetic-v2-migration-inventory-preview.json",
  "lib/team-contract/migration-review-handoff.ts", "tests/fixtures/synthetic-v2-migration-review-handoff.json",
  "lib/team-contract/migration-execution-preview.ts", "tests/fixtures/synthetic-v2-reviewed-execution-preview.json",
  "src-tauri/crates/team-store/src/windows_owned_contract.rs", "src-tauri/crates/team-store/WINDOWS-OWNED-STORAGE-DESIGN.md",
  "scripts/independent-combined-workbench.mjs",
  "src-tauri/src/combined_workbench_probe.rs", "src-tauri/src/combined_workbench_probe.js",
  "src-tauri/src/shell/window.rs", "src-tauri/src/shell/windows_desktop_marker.js", "scripts/independent-native-dom-marker.test.mjs", "src-tauri/capabilities/independent-team-probe.json", "src-tauri/permissions/independent-team-probe.toml",
  "scripts/independent-native-smoke.mjs", "scripts/independent-native-nonprobe.mjs", "src-tauri/tauri.independent.nonprobe.conf.json", "src-tauri/tauri.independent.windows-workbench-rehearsal.conf.json", "src-tauri/crates/team-store/tests/fixtures/native-command-probe-v1.json",
  "src-tauri/src/lib.rs", "src-tauri/capabilities/independent-team-v2-command-probe.json", "src-tauri/permissions/independent-team-v2-command-probe.toml",
  "tests/fixtures/synthetic-team-plan-v2.json", "tests/fixtures/synthetic-v2-replay-receipts.json",
  "tests/fixtures/team-events-v1.json",
  "lib/i18n/locale-plugins.ts",
  "hooks/useI18n.tsx",
  "lib/team-contract/baseline-v2-receipt.ts",
  "lib/team-contract/native-v2-session-fixture.ts",
  "lib/team-contract/native-v2-session-client.ts",
  "components/AgentTeams/SyntheticV2DeveloperEntry.tsx",
  "components/AgentTeams/SyntheticV2SessionProbePanel.tsx",
  "components/AgentTeams/TeamTaskLocator.tsx", "components/AgentTeams/TeamTaskLocator.test.mjs",
  "tests/fixtures/synthetic-v2-session-replay-receipt.json", "tests/fixtures/synthetic-v2-session-event-pages.json",
  "src-tauri/crates/team-store/src/native_v2_session.rs",
  "src-tauri/crates/session-history/src/lib.rs",
  "src-tauri/crates/session-history/src/display_budget.rs", "src-tauri/crates/session-history/README.md",
  "src-tauri/crates/session-history/src/main.rs",
  "src-tauri/crates/session-history/tests/history.rs",
  "tests/fixtures/session-history-rust-v1.json",
  "lib/session-history-rust-parity.test.mjs",
  "lib/session-history-rust-adapter.ts", "app/api/sessions/rust-history-route.test.mjs",
  "components/IndependentRustHistoryPreview.tsx", "lib/rust-history-preview.ts", "e2e/rust-history-preview.mjs",
  "src-tauri/crates/session-history/.gitignore",
  "src-tauri/crates/independent-launcher/.gitignore", "src-tauri/crates/independent-launcher/src/lib.rs", "src-tauri/crates/independent-launcher/src/platform.rs", "src-tauri/crates/independent-launcher/src/install.rs", "src-tauri/crates/independent-launcher/src/windows_job.rs", "src-tauri/crates/independent-launcher/tests/windows_job_custody.rs", "src-tauri/crates/independent-launcher/src/windows_admission.rs", "src-tauri/crates/independent-launcher/tests/windows_admission.rs", "src-tauri/crates/independent-launcher/tests/windows_lease_custody.rs",
  "src-tauri/capabilities/independent-packaged-workbench-receipt.json", "src-tauri/permissions/independent-packaged-workbench-receipt.toml",
  "src-tauri/tauri.independent.packaged-rehearsal.conf.json", "scripts/independent-packaged-launcher.test.mjs",
  "scripts/independent-packaged-native.mjs", "scripts/independent-packaged-workbench.mjs", "scripts/independent-packaged-workbench.test.mjs", "e2e/independent-cold-history-content.mjs",
  "src-tauri/src/packaged_workbench_observer.js", "docs/mcp-control-admission-v1.md", "lib/mcp-control-scope.ts",
  "lib/sidebar-conversation-search.ts", "lib/sidebar-conversation-search.test.mjs",
  "e2e/file-tree-action-targets.mjs", "e2e/independent-thinking-disclosure.mjs", "e2e/independent-code-reading-controls.mjs", "e2e/independent-table-keyboard-reading.mjs", "e2e/independent-math-reading-controls.mjs", "e2e/independent-diagram-viewer-focus.mjs", "e2e/independent-attachment-history.mjs", "e2e/independent-runtime-notice-focus.mjs", "components/SessionSidebar.resident.test.mjs", "e2e/independent-composer-menu-keyboard.mjs", "e2e/independent-composer-file-preview.mjs", "e2e/independent-composer-suggestion-activation.mjs", "e2e/independent-tool-card-disclosure.mjs", "e2e/independent-bash-output-disclosure.mjs", "e2e/independent-extension-message-disclosure.mjs", "components/AppShell.session-hydration.test.mjs", "components/AppShell.sidebar-catalogue.test.mjs", "e2e/independent-model-selector.mjs", "lib/model-selector-placement.ts", "lib/model-selector-placement.test.mjs",
  "docs/background-job-launch-admission-v1.md", "lib/background-jobs/launch-admission.test.mjs",
  "docs/background-job-storage-v1.md", "app/api/background-jobs/route.test.mjs",
  "docs/session-ui-state-persistence-v1.md", "docs/prompt-history-storage-v1.md", "docs/pinned-session-admission-v1.md", "app/api/pinned-sessions/route.test.mjs", "lib/pinned-sessions/admission.ts",
  "e2e/independent-release-settings.mjs", "lib/app-release-evidence.ts", "lib/app-release-evidence.test.mjs", "lib/team-contract/reconcile-member-start.ts",
  "components/OutageWaitActions.tsx", "e2e/independent-outage-wait-scope.mjs",
  "e2e/independent-background-job-evidence.mjs",
  "e2e/independent-goal-scope.mjs", "e2e/independent-team-inline-navigation.mjs", "components/AgentTeams/TeamConversationContext.tsx", "components/AgentTeams/TeamConversationContext.test.mjs",
  "e2e/independent-assignment-custody-recovery.mjs", "components/AgentTeams/AssignmentCustodyRecoveryPanel.tsx", "components/AgentTeams/AssignmentCustodyRecoveryPanel.test.mjs",
  "e2e/independent-observer-readiness.mjs",
  "components/AgentTeams/member-start-reconciliation-journal.ts", "components/AgentTeams/member-start-reconciliation-journal.test.mjs", "e2e/independent-member-reconciliation.mjs",
  "components/AgentTeams/MemberStartRecovery.tsx", "components/AgentTeams/MemberStartRecovery.test.mjs",
  "app/api/teams/[team]/members/start-recovery/route.ts", "app/api/teams/[team]/members/start-recovery/route.test.mjs", "lib/team-contract/member-start-recovery.ts", "lib/team-contract/read-member-start-recovery.ts",
  "app/api/teams/[team]/assignments/recovery/route.ts", "lib/team-contract/assignment-custody-recovery.test.mjs", "lib/team-contract/assignment-custody-recovery.ts", "lib/team-contract/read-assignment-custody-recovery.ts",
  "docs/subagent-profile-mutations-v1.md", "docs/subagent-profile-activation-v1.md", "lib/subagent-profile-activation.ts", "lib/subagent-profile-activation.test.mjs",
  "scripts/fixtures/load-pinned-owned-queue-sdk-overlay.mjs",
  "scripts/owned-sdk-loopback-fixture.mjs", "scripts/owned-sdk-loopback-fixture.test.mjs", "scripts/owned-sdk-tool-loop-fixture.mjs", "scripts/owned-sdk-cancellation-fixture.mjs", "scripts/owned-sdk-app-prompt-proof.mjs", "scripts/owned-sdk-app-prompt-proof.test.mjs", "scripts/owned-sdk-app-restart-proof.mjs", "scripts/owned-sdk-app-restart-proof.test.mjs",
  "scripts/owned-sdk-dependency-closure.mjs", "scripts/owned-sdk-dependency-closure.test.mjs",
  "scripts/independent-owned-closure.cjs", "scripts/independent-owned-closure-evidence.mjs", "scripts/independent-owned-closure-evidence.test.mjs",
  "src-tauri/src/windows_rehearsal_profile.rs", "scripts/owned-sdk-source-prerequisites.mjs", "scripts/owned-sdk-resource-prerequisites.mjs", "scripts/owned-sdk-source-prerequisites.test.mjs",
  "app/api/teams/[team]/members/start-recovery/receipt/route.ts", "lib/team-contract/read-member-start-reconciliation.ts", "lib/team-contract/start-recovery-scope.ts",
  "scripts/independent-compiler-output.mjs", "scripts/independent-compiler-output.test.mjs",
  "scripts/fixtures/portable-node-custody.rs", "scripts/independent-portable-node-custody.mjs", "scripts/independent-portable-node-custody.test.mjs",
  "scripts/independent-macos-intel-preassembly.mjs", "scripts/independent-macos-intel-preassembly.test.mjs",
  "scripts/independent-windows-native-preassembly.mjs", "scripts/independent-windows-native-preassembly.test.mjs",
  "scripts/pixh-private-tauri-bundle.mjs", "scripts/pixh-private-tauri-bundle.test.mjs",
  "scripts/pixh-private-deb.mjs", "scripts/pixh-private-deb.test.mjs",
  "scripts/independent-npm-runtime.mjs", "scripts/independent-npm-runtime.test.mjs",
  "lib/session-project-list.test.mjs",
  "docs/independent-session-storage.md", "lib/independent-session-storage.ts", "lib/independent-session-storage.test.mjs",
  "lib/local-rpc-session-starter.ts", "lib/rpc-local-owned-start.integration.test.mjs",
  "lib/app-session-factory.ts", "lib/app-session-factory-contract.ts", "lib/app-session-factory-contract.test.mjs",
  "scripts/fixtures/private-owned-sdk-isolated-run.mjs", "lib/private-owned-sdk-artifact.test.mjs", "scripts/fixtures/private-owned-sdk-artifact.mjs",
  "lib/owned-native-queue-retirement.ts", "lib/owned-native-queue-capture.test.mjs", "lib/owned-sdk-queue-overlay.test.mjs", "scripts/fixtures/pinned-owned-queue-sdk-overlay.mjs",
  "scripts/fixtures/pinned-owned-native-queue-core-overlay.mjs", "scripts/fixtures/pinned-owned-native-queue-sdk-overlay.mjs", "e2e/independent-team-attention-queue.mjs",
  "docs/team-worker-prompt-v1.md",
  "docs/skill-control-v1.md", "lib/skill-control-runtime.ts", "lib/skill-control.ts",
  "docs/project-trust-review-v1.md", "lib/project-trust-review.ts",
  "docs/native-legacy-queue-custody.md", "lib/owned-input-admission.ts", "lib/owned-input-admission.test.mjs",
  "e2e/independent-compaction-scope.mjs", "lib/history-page-merge.ts", "lib/history-page-merge.test.mjs",
  "lib/team-engine/assignmentCustody.ts", "lib/team-engine/assignmentCustodyScope.ts",
  "lib/team-engine/ordinaryMailboxScope.ts", "lib/team-engine/teamExecutionReservations.ts", "lib/team-engine/scheduledCachePolicy.ts",
  "src-tauri/crates/language-service/.gitignore", "src-tauri/crates/language-service/README.md", "src-tauri/crates/language-service/src/lib.rs", "src-tauri/crates/language-service/src/jsonrpc.rs", "src-tauri/crates/language-service/src/lifecycle.rs", "src-tauri/crates/language-service/src/documents.rs", "src-tauri/crates/language-service/src/positions.rs", "src-tauri/crates/language-service/src/connection.rs", "src-tauri/crates/language-service/src/query.rs", "src-tauri/crates/language-service/src/synthetic_stdio.rs", "src-tauri/crates/language-service/src/bin/language-service-stdio-fixture.rs", "src-tauri/crates/language-service/tests/synthetic_stdio.rs",
  "src-tauri/crates/plugin-contract/.gitignore", "src-tauri/crates/plugin-contract/README.md", "src-tauri/crates/plugin-contract/src/lib.rs", "src-tauri/crates/plugin-contract/src/manifest.rs", "src-tauri/crates/plugin-contract/src/schema.rs", "src-tauri/crates/plugin-contract/tests/contract_invariants.rs",
  "src-tauri/crates/plugin-package/.gitignore", "src-tauri/crates/plugin-package/README.md", "src-tauri/crates/plugin-package/src/lib.rs", "src-tauri/crates/plugin-package/src/package.rs", "src-tauri/crates/plugin-package/src/catalog.rs", "src-tauri/crates/plugin-package/src/store.rs", "src-tauri/crates/plugin-package/tests/package_store.rs",
  "lib/thinking-levels.ts", "lib/thinking-levels.test.mjs",
  "lib/team-contract/runtime-dependency-settlement.ts",
  "src-tauri/crates/session-runtime/.gitignore", "src-tauri/crates/session-runtime/README.md",
  "src-tauri/crates/session-runtime/src/lib.rs", "src-tauri/crates/session-runtime/src/journal.rs", "src-tauri/crates/session-runtime/src/queue_custody.rs", "src-tauri/crates/session-runtime/src/main.rs",
  "tests/fixtures/session-runtime-lifecycle-v1.json", "lib/session-runtime-rust-rehearsal.test.mjs",
  "src-tauri/crates/session-runtime/src/transport.rs", "lib/session-runtime-native.ts", "lib/session-runtime-native.test.mjs", "lib/session-runtime-queue-transport.test.mjs", "lib/owned-input-custody-bridge.test.mjs",
  "src-tauri/crates/session-runtime/src/provider_http.rs", "src-tauri/crates/session-runtime/src/provider_stream.rs", "src-tauri/crates/session-runtime/tests/fixtures/provider-step-v1.sse",
  "lib/session-runtime-owned-provider.test.mjs", "lib/session-runtime-provider-stream.test.mjs", "docs/compaction-settings-v1.md", "lib/compaction-settings-runtime.ts", "lib/compaction-settings-port.ts", "lib/compaction-settings-port.test.mjs",
  "docs/session-html-export-v1.md", "lib/session-export-runtime.ts", "lib/session-export.ts", "app/api/sessions/[id]/export/route.ts",
  "scripts/independent-overlay-session-route.test.mjs",
  "src-tauri/crates/team-store/src/native_v2_event_page.rs",
].sort();
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const safeIdentifier = (value) => typeof value === "string" && /^[A-Za-z0-9_@./+-]{1,300}$/.test(value);
const safeVersion = (value) => typeof value === "string" && /^[0-9A-Za-z.+-]{1,100}$/.test(value);
const integrityLengths = { sha1: 20, sha256: 32, sha384: 48, sha512: 64 };
function hasIntegrity(value) {
  if (typeof value !== "string" || !value) return false;
  return value.split(/\s+/).every((part) => {
    const match = /^(sha1|sha256|sha384|sha512)-([A-Za-z0-9+/]+={0,2})$/.exec(part);
    if (!match) return false;
    const bytes = Buffer.from(match[2], "base64");
    return bytes.length === integrityLengths[match[1]] && bytes.toString("base64") === match[2];
  });
}

function readFixedFile(path) {
  if (!inputFiles.includes(path)) throw new Error("Not an inventory input");
  const candidate = resolve(root, path);
  // No repository symlink may redirect a public-input read outside checkout.
  const realRoot = realpathSync(root);
  if (!lstatSync(candidate).isFile() || !realpathSync(candidate).startsWith(realRoot + sep)) {
    throw new Error("Not an ordinary repository input");
  }
  return readFileSync(candidate);
}

// Git for Windows needs its public OS search/runtime environment even when
// Git user/system configuration and credential prompts are deliberately off.
// Preserve only the documented process keys, never caller Git config or auth.
export function sourceGitEnvironment(env=process.env,platform=process.platform) {
  const windowsKeys=new Set(["PATH","PATHEXT","SYSTEMROOT","WINDIR","SYSTEMDRIVE","COMSPEC","TEMP","TMP","USERPROFILE","HOMEDRIVE","HOMEPATH","HOME"]);
  const base=platform==="win32"?Object.fromEntries(Object.entries(env).filter(([key,value])=>windowsKeys.has(key.toUpperCase())&&typeof value==="string")):{PATH:env.PATH};
  return {...base,GIT_OPTIONAL_LOCKS:"0",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:platform==="win32"?"NUL":"/dev/null",
    GIT_TERMINAL_PROMPT:"0",LC_ALL:"C"};
}
function gitAnchor() {
  const git = (args) => spawnSync("git", [
    // Trust this exact verified checkout only, not any other directory.
    "-c", `safe.directory=${realpathSync(root).replaceAll("\\","/")}`,
    "-c", "core.fsmonitor=false",
    // The Windows checkout may have converted text to CRLF via its normal
    // global Git settings. Match Git’s checkout normalization explicitly,
    // rather than treating all those files as dirty when global config is off.
    ...(process.platform==="win32"?["-c","core.autocrlf=true"]:[]), ...args
  ], {
    cwd: root,
    encoding: "utf8",
    env: sourceGitEnvironment(),
    maxBuffer: 4 * 1024 * 1024,
  });
  const commit = git(["rev-parse", "--verify", "HEAD"]);
  const tree = git(["rev-parse", "--verify", "HEAD^{tree}"]);
  const status = git(["status", "--porcelain=v1", "--untracked-files=normal"]);
  const hash = (value) => /^[a-f0-9]{40,64}$/.test(value?.trim()) ? value.trim() : null;
  const commitSha = hash(commit.stdout), treeSha = hash(tree.stdout);
  if (commit.status !== 0 || tree.status !== 0 || status.status !== 0 || !commitSha || !treeSha) {
    return { status: "unavailable", commitSha: null, treeSha: null };
  }
  return { status: status.stdout.trim() ? "dirty" : "clean", commitSha, treeSha };
}

function npmInventory(lock) {
  if (lock?.lockfileVersion !== 3 || !lock.packages || typeof lock.packages !== "object") throw new Error("Invalid npm lock");
  const entries = Object.entries(lock.packages).filter(([path]) => path);
  const missingLicense = [], unpinnedSources = [];
  const summary = { lockedEntries: entries.length, possibleRuntimeEntries: 0, entriesWithLicenseMetadata: 0,
    runtimeEntriesMissingLicenseMetadata: 0, registryIntegrityEntries: 0, pinnedGitEntries: 0, bundledEntries: 0 };
  for (const [path, pkg] of entries) {
    if (!safeIdentifier(path) || !pkg || typeof pkg !== "object" || !safeVersion(pkg.version)) throw new Error("Invalid npm identity");
    if (!pkg.dev) summary.possibleRuntimeEntries++;
    if (typeof pkg.license === "string" && pkg.license.trim()) summary.entriesWithLicenseMetadata++;
    else {
      missingLicense.push({ packagePath: path, version: pkg.version, devOnly: pkg.dev === true });
      if (!pkg.dev) summary.runtimeEntriesMissingLicenseMetadata++;
    }
    // Never output a resolved URL; a lockfile could contain an accidental token.
    if (hasIntegrity(pkg.integrity)) {
      summary.registryIntegrityEntries++;
    } else if (typeof pkg.resolved === "string" && /^git\+/.test(pkg.resolved) && /#[a-f0-9]{40}$/.test(pkg.resolved)) {
      summary.pinnedGitEntries++;
    } else if (pkg.inBundle === true && hasIntegrity(
      lock.packages[path.slice(0, path.lastIndexOf("/node_modules/"))]?.integrity,
    )) {
      summary.bundledEntries++;
    } else unpinnedSources.push({ packagePath: path, version: pkg.version, devOnly: pkg.dev === true });
  }
  return { ...summary, missingLicense, unpinnedSources };
}

function cargoInventory(text) {
  const blocks = text.split(/^\[\[package\]\]\s*$/m).slice(1);
  if (!blocks.length || !/^version = 4\s*$/m.test(text)) throw new Error("Invalid Cargo lock");
  const summary = { lockedEntries: blocks.length, registryChecksums: 0, pinnedGitEntries: 0, localEntries: 0 };
  const unpinnedSources = [];
  for (const block of blocks) {
    const field = (name) => new RegExp(`^${name} = "([^"\\r\\n]+)"$`, "m").exec(block)?.[1];
    const name = field("name"), version = field("version"), source = field("source"), checksum = field("checksum");
    if (!safeIdentifier(name) || !safeVersion(version)) throw new Error("Invalid Cargo identity");
    if (!source) summary.localEntries++;
    else if (source.startsWith("registry+") && /^[a-f0-9]{64}$/.test(checksum || "")) summary.registryChecksums++;
    else if (source.startsWith("git+") && /#[a-f0-9]{40}$/.test(source)) summary.pinnedGitEntries++;
    else unpinnedSources.push({ name, version });
  }
  // Cargo.lock does NOT declare license metadata. Never infer it from a
  // checksum, crate name, workspace license declaration, or successful build.
  return { ...summary, unpinnedSources, licenseMetadata: "not-in-lockfile" };
}

export function createIndependentInventory({ read = readFixedFile, source = gitAnchor() } = {}) {
  const inputs = [], issues = [];
  const content = new Map();
  for (const path of inputFiles) {
    try {
      const bytes = read(path);
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new Error("Empty input");
      content.set(path, bytes);
      inputs.push({ path, bytes: bytes.length, sha256: digest(bytes) });
    } catch {
      issues.push({ input: path, code: "missing-empty-or-unreadable" });
    }
  }
  const text = (path) => content.get(path)?.toString("utf8");
  const json = (path) => JSON.parse(text(path));
  let npm = null;
  try { npm = npmInventory(json("package-lock.json")); }
  catch { issues.push({ input: "package-lock.json", code: "invalid-lock-structure" }); }
  const cargo = [];
  for (const path of cargoLocks) {
    try { cargo.push({ path, ...cargoInventory(text(path)) }); }
    catch { issues.push({ input: path, code: "invalid-lock-structure" }); }
  }

  let compatibilityBaseline = null;
  try {
    const manifest = json("src-tauri/resources/component-versions.json");
    const pins = json("scripts/release-component-pins.json");
    const web = json("package.json");
    const desktop = json("src-tauri/pi-agent-desktop-package.json");
    const lock = json("package-lock.json");
    const components = manifest.components;
    const version = (id) => components.find((component) => component.id === id)?.version;
    if (manifest.schemaVersion !== 1 || !Array.isArray(components)
      || manifest.appVersion !== desktop.version || version("pi-agent-desktop") !== desktop.version
      || version("pi") !== pins.pi.version || version("pi-web") !== pins["pi-web"].version
      || web.version !== pins["pi-web"].version || lock.packages[""].version !== web.version
      || ![desktop.version, web.version, pins.pi.version].every(safeVersion)) throw new Error("Component mismatch");
    compatibilityBaseline = { desktop: desktop.version, pi: pins.pi.version, piWeb: web.version };
  } catch {
    issues.push({ input: "component-versions", code: "invalid-or-mismatched-baseline" });
  }

  const declaredProjectLicenses = [
    ...cargoManifests.map((path) => {
      const declaration = /^license = "([^"\r\n]+)"$/m.exec(text(path) || "")?.[1] ?? null;
      return { path, declaration: safeIdentifier(declaration) ? declaration : null };
    }),
  ];
  try {
    const declaration = json("package.json").license;
    declaredProjectLicenses.push({ path: "package.json", declaration: safeIdentifier(declaration) ? declaration : null });
  } catch { declaredProjectLicenses.push({ path: "package.json", declaration: null }); }

  return {
    schemaVersion: 1,
    sourceStatus: issues.length ? "invalid" :
      source.status === "clean" && !npm.unpinnedSources.length &&
      cargo.every((entry) => !entry.unpinnedSources.length) ? "recorded" : "unverified",
    source,
    inputs,
    issues,
    compatibilityBaseline,
    dependencyEvidence: { npm, cargo },
    licenseStatus: "unverified",
    declaredProjectLicenses,
    noticeFiles: noticeFiles.map((path) => ({ path, present: content.has(path) })),
    releaseStatus: "blocked",
    requiredBeforeRelease: [
      "complete-distribution-license-and-notice-audit-including-vendored-code-and-native-assets",
      "platform-specific-built-payload-sbom-and-license-texts",
      "reproducible-clean-builds-with-exact-toolchain-and-source-digests",
      "owner-approved-independent-release-identity-and-version-manifest",
      "full-platform-install-updater-and-signature-verification",
    ],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) {
    console.error("Source inventory takes no file paths or credential arguments");
    process.exitCode = 1;
  } else {
    const report = createIndependentInventory();
    console.log(JSON.stringify(report, null, 2));
    // This is a clean source-input gate only. It never authorizes release.
    process.exitCode = report.sourceStatus === "recorded" ? 0 : 1;
  }
}
