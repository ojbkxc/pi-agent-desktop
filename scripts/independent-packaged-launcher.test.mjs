import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");

test("owned Linux packaged launcher rehearsal is distinct from stable custom-protocol and public packaging",()=>{
  const manifest=read("src-tauri/Cargo.toml"),build=read("src-tauri/build.rs"),native=read("src-tauri/src/lib.rs");
  const overlay=JSON.parse(read("src-tauri/tauri.independent.packaged-rehearsal.conf.json"));
  assert.match(manifest,/independent-packaged-launch-rehearsal = \["dep:independent-launcher"\]/);
  assert.match(manifest,/default = \["custom-protocol"\]/);
  assert.match(build,/independent && std::env::var_os\("CARGO_FEATURE_CUSTOM_PROTOCOL"\).is_some\(\)/);
  assert.match(build,/PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL_BUILD/);
  assert.match(build,/expected_config/);
  assert.equal(overlay.identifier,"com.ojbkxc.pi-agent-independent-dev");
  assert.equal(overlay.bundle.active,false);
  assert.equal(overlay.bundle.createUpdaterArtifacts,false);
  assert.deepEqual(overlay.plugins.updater.endpoints,[]);
  assert.deepEqual(overlay.app.security.capabilities,["window-controls","independent-desktop-dialog","independent-team-validation","independent-packaged-workbench-receipt"]);
  assert.match(native,/independent_launcher::Admission::from_current_process\(\)/);
  assert.match(native,/packaged_admission\s*\.start\(\)/);
  assert.match(native,/DesktopServer::independent\(server\)/);
  assert.match(read("src-tauri/src/shell/server.rs"),/server\.stop\(\)/);
  assert.match(read("scripts/independent-dev.mjs"),/mode === "package"\) throw new Error\("Independent packaging is blocked/);
  const launcher=read("src-tauri/crates/independent-launcher/src/lib.rs");
  for(const marker of ["pi-independent-packaged-launch-","development-package","PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256","env_clear()","PORT: u16 = 30142","PR_SET_PDEATHSIG","independent-launcher-port-unavailable","independent-launcher-identity-timeout"])assert.ok(launcher.includes(marker),marker);
});

test("Windows workbench uses typed owner only in the exact hosted receipt driver",()=>{
  const root=read("src-tauri/Cargo.toml"),launcher=read("src-tauri/crates/independent-launcher/Cargo.toml"),platform=read("src-tauri/crates/independent-launcher/src/platform.rs"),job=read("src-tauri/crates/independent-launcher/src/windows_job.rs"),native=read("src-tauri/src/lib.rs"),build=read("src-tauri/build.rs"),server=read("src-tauri/src/shell/server.rs"),workflow=read(".github/workflows/independent-windows.yml");
  assert.match(root,/independent-windows-workbench-rehearsal = \["dep:independent-launcher",\s*"independent-launcher\/windows-native-workbench-rehearsal"\]/);
  assert.match(launcher,/path = "src\/platform.rs"/);assert.match(platform,/pub use linux::\*/);assert.match(platform,/WindowsOwnedServer/);
  assert.match(job,/LiveCompatibleServer/);assert.match(job,/start_compatible_candidate_server/);
  assert.match(native,/fn windows_workbench_receipt_driver_ready\(\) -> bool\s*\{[\s\S]*?GITHUB_ACTIONS[\s\S]*?github-hosted[\s\S]*?PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL[\s\S]*?PI_WINDOWS_ADMISSION_ACTUAL[\s\S]*?PI_WINDOWS_CANDIDATE_SERVER/);
  assert.match(native,/if !windows_workbench_receipt_driver_ready\(\)/);
  assert.match(build,/PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL_BUILD/);assert.match(build,/tauri.independent.windows-workbench-rehearsal.conf.json/);
  assert.match(server,/windows_independent/);assert.match(server,/Windows workbench owner unavailable/);
  assert.match(workflow,/run: node scripts\/independent-windows-native-preassembly.mjs/);assert.match(workflow,/run: node scripts\/independent-standalone-trace.mjs --windows-x64-private/);
  const driver=read("scripts/independent-windows-native-preassembly.mjs"),custody=read("scripts/fixtures/portable-node-custody.rs"),config=JSON.parse(read("src-tauri/tauri.independent.windows-workbench-rehearsal.conf.json")),receipt=read("src-tauri/src/combined_workbench_probe.rs");
  assert.ok(config.app.security.capabilities.includes("independent-packaged-workbench-receipt"));assert.doesNotMatch(JSON.stringify(config),/independent-query-probe/);
  assert.match(driver,/workbench-native-negative-scope/);assert.match(driver,/PIXH_NATIVE_WORKBENCH_OUTER_CUSTODY_VERIFIED/);assert.match(custody,/scope\.exact_members\(&\[process\.0\.pid\]\)/);
  assert.match(job,/start_candidate_server\(scratch,\s*token,\s*instance,\s*30142\)/);
  assert.match(receipt,/packaged_receipt_variant\(&serialized,\s*&instance\) != Some\(false\)/);
  assert.match(platform,/self\.stop\(\)\?;[\s\S]*?create_new\(true\)/);
});
