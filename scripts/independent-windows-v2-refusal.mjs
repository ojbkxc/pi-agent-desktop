/** Real Windows Rust negative acceptance only, not a Windows desktop launch or
 * a substitute for secure non-Unix storage. No native V2 capability is enabled. */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { candidateRun } from "./independent-evidence-run.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export const windowsRefusalTest = "native_probe::v2_probe_tests::unsupported_platform_has_no_v2_store_fallback";
const inputPaths = ["src-tauri/crates/team-store/Cargo.toml", "src-tauri/crates/team-store/Cargo.lock", "src-tauri/crates/team-store/src/native_probe.rs",
  "src-tauri/crates/team-store/src/owned_storage.rs", "src-tauri/crates/team-store/src/owned_v2.rs"].sort();
export function confirmedWindowsRefusal({ platform, exitCode, stdout, inventory, run }) {
  if (platform !== "win32" || exitCode !== 0 || typeof stdout !== "string" || !run || inventory?.sourceStatus !== "recorded" || inventory.source?.status !== "clean") throw new Error("Windows refusal evidence prerequisites failed");
  // An --exact test that matches no tests exits 0. Require the actual one test
  // name, execution, and exactly one passing result before claiming refusal.
  const lines = stdout.split(/\r?\n/);
  if (lines.filter(line => line === "running 1 test").length !== 1 || lines.filter(line => line === `test ${windowsRefusalTest} ... ok`).length !== 1
    || lines.filter(line => /^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in /.test(line)).length !== 1) throw new Error("Windows refusal test did not execute exactly once");
  const evidenceInputs = inputPaths.map(path => {
    const file = inventory.inputs.find(row => row.path === path);
    if (!file || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) throw new Error("Windows refusal source evidence missing");
    return { path, bytes: file.bytes, sha256: file.sha256 };
  });
  return { schemaVersion: 1, scope: "verified-windows-rust-native-v2-refusal-not-desktop", source: inventory.source, candidateRun: run, platform: "win32",
    test: windowsRefusalTest, executed: 1, passed: 1, unsupportedPlatform: true, pathFallback: false, desktopVerified: false,
    nativeV2Supported: false, releaseStatus: "blocked", licenseStatus: "unverified", evidenceInputs };
}

const compilerKeys = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "VSINSTALLDIR", "VCINSTALLDIR", "VCTOOLSINSTALLDIR", "WINDOWSSDKDIR", "WINDOWSSDKVERSION", "INCLUDE", "LIB", "LIBPATH", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "LOCALAPPDATA", "APPDATA"]);
export function windowsCompilerEnvironment(env = process.env) {
  return Object.fromEntries(Object.keys(env).filter(key => compilerKeys.has(key.toUpperCase())).map(key => [key, env[key]]));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 2 || process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true" || !process.env.RUNNER_TEMP) throw new Error("actual Windows CI runner required");
    const test = spawnSync("cargo", ["test", "--manifest-path", "src-tauri/crates/team-store/Cargo.toml", "--lib", "--locked", "--offline", windowsRefusalTest, "--", "--exact"],
      { cwd: root, encoding: "utf8", env: { ...windowsCompilerEnvironment(), CARGO_TERM_COLOR: "never" }, maxBuffer: 4 * 1024 * 1024 });
    const receipt = confirmedWindowsRefusal({ platform: process.platform, exitCode: test.status, stdout: test.stdout, inventory: createIndependentInventory(), run: candidateRun() });
    writeFileSync(join(process.env.RUNNER_TEMP, "independent-windows-v2-refusal.json"), `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
    console.log(JSON.stringify(receipt));
  } catch { console.error("Windows V2 refusal test not verified (not a Windows desktop launch)"); process.exitCode = 1; }
}
