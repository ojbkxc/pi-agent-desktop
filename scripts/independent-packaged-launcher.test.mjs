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
