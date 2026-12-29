/** Real Windows Rust negative acceptance only, not a Windows desktop launch or
 * a substitute for secure non-Unix storage. No native V2 capability is enabled. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { candidateRun } from "./independent-evidence-run.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
export const windowsRefusalTest = "native_probe::v2_probe_tests::unsupported_platform_has_no_v2_store_fallback";
export const windowsRefusalInputPaths = ["src-tauri/crates/team-store/Cargo.toml", "src-tauri/crates/team-store/Cargo.lock", "src-tauri/crates/team-store/src/native_probe.rs",
  "src-tauri/crates/team-store/src/owned_storage.rs", "src-tauri/crates/team-store/src/owned_v2.rs",
  "src-tauri/crates/team-domain/Cargo.toml", "src-tauri/crates/team-domain/Cargo.lock",
  "scripts/independent-windows-v2-refusal.mjs", "scripts/independent-release-inventory.mjs",
  "scripts/independent-evidence-run.mjs", ".github/workflows/independent-domain.yml"].sort();
export function confirmedWindowsRefusal({ platform, architecture, exitCode, stdout, inventory, run }) {
  if (platform !== "win32" || architecture !== "x64" || exitCode !== 0 || typeof stdout !== "string" || !run || inventory?.sourceStatus !== "recorded" || inventory.source?.status !== "clean") throw new Error("Windows refusal evidence prerequisites failed");
  // An --exact test that matches no tests exits 0. Require the actual one test
  // name, execution, and exactly one passing result before claiming refusal.
  const lines = stdout.split(/\r?\n/);
  if (lines.filter(line => line === "running 1 test").length !== 1 || lines.filter(line => line === `test ${windowsRefusalTest} ... ok`).length !== 1
    || lines.filter(line => /^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in /.test(line)).length !== 1) throw new Error("Windows refusal test did not execute exactly once");
  const evidenceInputs = windowsRefusalInputPaths.map(path => {
    const file = inventory.inputs.find(row => row.path === path);
    if (!file || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) throw new Error("Windows refusal source evidence missing");
    return { path, bytes: file.bytes, sha256: file.sha256 };
  });
  return { schemaVersion: 1, scope: "verified-windows-rust-native-v2-refusal-not-desktop", source: inventory.source, candidateRun: run, platform: "win32", architecture: "x64",
    test: windowsRefusalTest, executed: 1, passed: 1, failed: 0, ignored: 0, measured: 0, unsupportedPlatform: true, pathFallback: false, desktopVerified: false,
    nativeV2Supported: false, releaseStatus: "blocked", licenseStatus: "unverified", evidenceInputs };
}

const compilerKeys = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "TEMP", "TMP", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "VSINSTALLDIR", "VCINSTALLDIR", "VCTOOLSINSTALLDIR", "WINDOWSSDKDIR", "WINDOWSSDKVERSION", "INCLUDE", "LIB", "LIBPATH", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "ALLUSERSPROFILE", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "VSCMD_VER", "VSCMD_ARG_HOST_ARCH", "VSCMD_ARG_TGT_ARCH", "WINDOWSLIBPATH", "UNIVERSALCRTSDKDIR", "UCRTVERSION", "VCTOOLSREDISTDIR", "MSBUILD_EXE_PATH", "CARGO_REGISTRIES_CRATES_IO_PROTOCOL"]);
export function windowsCompilerEnvironment(env = process.env) {
  return Object.fromEntries(Object.keys(env).filter(key => compilerKeys.has(key.toUpperCase())).map(key => [key, env[key]]));
}

// Keep enough bounded, structured information to distinguish a compiler/linker
// blocker, an exact-test mismatch and a source gate failure. Do not emit raw
// compiler text, environment values, absolute paths or arbitrary Cargo output.
export function windowsRefusalDiagnostics(test, inventory) {
  const stdout = typeof test?.stdout === "string" ? test.stdout : "";
  const stderr = typeof test?.stderr === "string" ? test.stderr : "";
  const errors = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    try {
      const json = JSON.parse(line), message = json.message;
      if (json.reason !== "compiler-message" || message?.level !== "error") continue;
      const code = /^E[0-9]{4}$/.test(message.code?.code) ? message.code.code : "compiler-error";
      const spans = (message.spans || []).filter(span => span.is_primary).slice(0, 3).flatMap(span => {
        const file = String(span.file_name || "").replaceAll("\\", "/").split("/").at(-1);
        return /^[a-zA-Z0-9_]{1,80}\.rs$/.test(file) && Number.isSafeInteger(span.line_start) && span.line_start > 0 ? [{ file, line: span.line_start }] : [];
      });
      if (errors.length < 12) errors.push({ code, spans });
    } catch { /* not a Cargo compiler message */ }
  }
  const errorCategory = test?.status!==0 && /linker|link\.exe|LNK[0-9]{4}|MSVC|cl\.exe/i.test(stderr) ? "possible-msvc-linker" : /offline mode|no matching package/i.test(stderr) ? "possible-offline-dependency" : "unclassified";
  const lines = stdout.split(/\r?\n/);
  return { phase: inventory?.sourceStatus !== "recorded" ? "source-inventory" : test?.status !== 0 ? "cargo-execution" : "exact-test-receipt",
    exitCode: Number.isInteger(test?.status) ? test.status : null,
    spawnError: ["ENOENT", "EACCES", "ENOBUFS", "ETIMEDOUT"].includes(test?.error?.code) ? test.error.code : null,
    compilerErrors: errors, errorCategory, sourceStatus: ["recorded", "unverified", "invalid"].includes(inventory?.sourceStatus) ? inventory.sourceStatus : "unavailable",
    sourceAnchorStatus: ["clean","dirty","unavailable"].includes(inventory?.source?.status)?inventory.source.status:"unavailable",
    unpinnedNpm: inventory?.dependencyEvidence?.npm?.unpinnedSources?.length??null,
    unpinnedCargo: inventory?.dependencyEvidence?.cargo?.reduce((count,row)=>count+row.unpinnedSources.length,0)??null,
    runningOne: lines.filter(line => line === "running 1 test").length, exactTestPassed: lines.filter(line => line === `test ${windowsRefusalTest} ... ok`).length,
    exactSummaryPassed: lines.filter(line => /^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in /.test(line)).length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let test, inventory, targetDir;
  try {
    if (process.argv.length !== 2 || process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true" || !process.env.RUNNER_TEMP || !process.env.GITHUB_OUTPUT) throw new Error("actual Windows CI runner required");
    const before=createIndependentInventory();
    inventory=before;
    if(before.sourceStatus!=="recorded"||before.source.status!=="clean")throw new Error("pre-test source state unavailable");
    targetDir=mkdtempSync(join(process.env.RUNNER_TEMP,"independent-windows-v2-target-"));
    test = spawnSync("cargo", ["test", "--manifest-path", "src-tauri/crates/team-store/Cargo.toml", "--lib", "--locked", "--offline", "--message-format=json", windowsRefusalTest, "--", "--exact"],
      { cwd: root, encoding: "utf8", env: { ...windowsCompilerEnvironment(), CARGO_TERM_COLOR: "never", CARGO_TARGET_DIR:targetDir }, maxBuffer: 4 * 1024 * 1024 });
    inventory = createIndependentInventory();
    if(inventory.source.commitSha!==before.source.commitSha||inventory.source.treeSha!==before.source.treeSha||JSON.stringify(inventory.inputs)!==JSON.stringify(before.inputs))throw new Error("source anchor changed during refusal test");
    const receipt = confirmedWindowsRefusal({ platform: process.platform, architecture: process.arch, exitCode: test.status, stdout: test.stdout, inventory, run: candidateRun() });
    const bytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`);
    writeFileSync(join(process.env.RUNNER_TEMP, "independent-windows-v2-refusal.json"), bytes, { flag: "wx" });
    // Job outputs bind the independent download to the actual producer.
    // No raw Cargo output, paths or environment values are transported.
    appendFileSync(process.env.GITHUB_OUTPUT, `receipt_sha256=${createHash("sha256").update(bytes).digest("hex")}\nreceipt_attempt=${receipt.candidateRun.attempt}\n`);
    console.log(JSON.stringify(receipt));
  } catch { console.error(JSON.stringify({ status: "windows-v2-refusal-not-verified", ...windowsRefusalDiagnostics(test, inventory), desktopVerified: false })); process.exitCode = 1; }
  finally {if(targetDir)rmSync(targetDir,{recursive:true,force:true});}
}
