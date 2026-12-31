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

test("Windows workbench feature uses typed owner and remains compile-only until actual receipt driver",()=>{
  const root=read("src-tauri/Cargo.toml"),launcher=read("src-tauri/crates/independent-launcher/Cargo.toml"),platform=read("src-tauri/crates/independent-launcher/src/platform.rs"),job=read("src-tauri/crates/independent-launcher/src/windows_job.rs"),native=read("src-tauri/src/lib.rs"),build=read("src-tauri/build.rs"),server=read("src-tauri/src/shell/server.rs"),workflow=read(".github/workflows/independent-checks.yml");
  assert.match(root,/independent-windows-workbench-rehearsal = \["dep:independent-launcher",\s*"independent-launcher\/windows-native-workbench-rehearsal"\]/);
  assert.match(launcher,/path = "src\/platform.rs"/);assert.match(platform,/pub use linux::\*/);assert.match(platform,/WindowsOwnedServer/);
  assert.match(job,/LiveCompatibleServer/);assert.match(job,/start_compatible_candidate_server/);
  assert.match(native,/fn windows_workbench_receipt_driver_ready\(\) -> bool\s*\{[\s\S]*?false\s*\}/);
  assert.match(native,/if !windows_workbench_receipt_driver_ready\(\)/);
  assert.match(build,/PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL_BUILD/);assert.match(build,/tauri.independent.nonprobe.conf.json/);
  assert.match(server,/windows_independent/);assert.match(server,/Windows workbench owner unavailable/);
  assert.match(workflow,/cargo check --manifest-path src-tauri\/Cargo.toml --locked --offline --target x86_64-pc-windows-msvc --no-default-features --features independent-windows-workbench-rehearsal/);assert.match(workflow,/execution deliberately blocked/);
});
