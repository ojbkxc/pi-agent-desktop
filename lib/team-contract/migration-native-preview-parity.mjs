// Explicit Linux developer gate, not an npm-test implicit Rust dependency.
// Run from any cwd: node lib/team-contract/migration-native-preview-parity.mjs
// Requires the repository's cached offline Rust toolchain/lockfile.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root=fileURLToPath(new URL("../../",import.meta.url));
const prefix="PI_SYNTHETIC_NATIVE_PREVIEW_PAIR=";
if(process.platform!=="linux")throw new Error("Native reviewed preparation parity requires Linux");
const native=spawnSync("cargo",["test","--offline","--locked","--manifest-path","src-tauri/crates/team-store/Cargo.toml",
  "--test","migration_execution_preview","--","--nocapture"],{
  cwd:root,encoding:"utf8",maxBuffer:2*1024*1024,timeout:180_000,
});
if(native.error||native.status!==0)throw new Error("Synthetic Rust preparation test failed",{cause:native.error??native.stderr});
const frames=native.stdout.split(/\r?\n/u).filter(line=>line.startsWith(prefix));
if(frames.length!==1||frames[0].length>32*1024)throw new Error("Missing or ambiguous native receipt frame");
const pair=frames[0].slice(prefix.length);
const js=spawnSync(process.execPath,["--test","--test-name-pattern","actual Rust precommit pair passes TS preview",
  "lib/team-contract/migration-review-handoff.test.mjs"],{
  cwd:root,encoding:"utf8",maxBuffer:2*1024*1024,timeout:90_000,
  env:{...process.env,PI_SYNTHETIC_NATIVE_PREVIEW_PAIR:pair},
});
if(js.error||js.status!==0||!/pass 1\b/u.test(js.stdout))throw new Error("Cross-language preview verification failed",{cause:js.error??js.stdout});
process.stdout.write("Native preparation receipt pair generated and cancelled in isolated profiles.\n"+js.stdout);
