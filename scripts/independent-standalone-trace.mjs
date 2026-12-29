/** Isolated actual Next standalone trace rehearsal. No prepare-desktop, Tauri,
 * stable resource mutation, signing, caller credentials, external requests, or
 * installer. Only a source/trace inventory and loopback capability probes. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, lstat, realpath, readdir, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidateRun } from "./independent-evidence-run.mjs";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { prepareIndependentStorage } from "./independent-dev.mjs";
import { rehearsalEnvironment,runtimeProbe } from "./independent-standalone-probe.mjs";
export { rehearsalEnvironment } from "./independent-standalone-probe.mjs";
import { scanPayload } from "./packaged-payload.mjs";
import { stageIndependentWebAssets } from "./independent-web-assets.mjs";
import { stageStandalonePayload } from "./independent-standalone-payload.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const buildName = ".next-desktop";
const maxBytes = 1536 * 1024 * 1024;
const maxFiles = 40000;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const forbidden = /^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i;
const safeReasons = new Set(["non-admitted trace path", "redirected trace path", "non-ordinary trace input", "invalid trace regular file",
  "trace file changed while reading", "non-admitted or redirected trace entry", "non-ordinary trace entry", "trace file count exceeds limit",
  "tracked source inventory unavailable", "non-package node_modules trace", "incomplete trace package path", "missing actual standalone server output",
  "traced package is not locked", "traced package identity mismatch", "recursive copied standalone output", "untracked project file in standalone trace",
  "traced output differs from admitted original", "standalone trace exceeds size budget", "standalone trace scanner rejected content",
  "standalone server exited before identity", "standalone identity mismatch", "compiled independent update guard did not refuse",
  "standalone identity probe timed out", "standalone probe child failed to exit", "local configuration exists in source checkout",
  "Next standalone build stopped for disk budget", "Next standalone build failed", "dedicated clean source checkout required", "insufficient isolated build disk space",
  "standalone build requires physical node_modules inside tracing root", "web asset scan rejected", "public source set mismatch",
  "public blob bytes mismatch", "trace build identity mismatch", "essential web assets missing", "trace evidence prerequisite",
  "asset total bound", "asset stage bytes mismatch", "redirected asset source", "asset size limit", "unsafe asset layout"]);
const safeReason = error => safeReasons.has(error?.message)||/^standalone-payload-[a-z-]{1,65}$/.test(error?.message||"") ? error.message : "unreadable-or-unavailable-rehearsal-input";
const validPath = path => typeof path === "string" && path.split("/").every(x => x && x !== "." && x !== ".." && !/[\\/\p{Cc}]/u.test(x) && !forbidden.test(x));
async function ordinary(root, rel, directory = false) {
  if (!validPath(rel)) throw new Error("non-admitted trace path");
  const path = resolve(root, rel);
  if (!path.startsWith(root + sep) || await realpath(path) !== path) throw new Error("redirected trace path");
  const info = await lstat(path);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error("non-ordinary trace input");
  return path;
}
async function digestFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.size > maxBytes) throw new Error("invalid trace regular file");
  const sha = createHash("sha256");
  if (info.size <= 4 * 1024 * 1024) {
    const bytes = await readFile(path);
    if (bytes.length !== info.size) throw new Error("trace file changed while reading");
    sha.update(bytes);
  } else {
    let size = 0;
    for await (const chunk of createReadStream(path)) { sha.update(chunk); size += chunk.length; }
    if (size !== info.size) throw new Error("trace file changed while reading");
  }
  return { bytes: info.size, sha256: sha.digest("hex") };
}
async function walk(root, rel = "") {
  const dir = rel ? await ordinary(root, rel, true) : root;
  const files = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name))) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (!validPath(path) || entry.isSymbolicLink()) throw new Error("non-admitted or redirected trace entry");
    if (entry.isDirectory()) files.push(...await walk(root, path));
    else if (entry.isFile()) files.push(path);
    else throw new Error("non-ordinary trace entry");
    if (files.length > maxFiles) throw new Error("trace file count exceeds limit");
  }
  return files;
}
function trackedPaths(root) {
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("tracked source inventory unavailable");
  return new Set(result.stdout.split("\0").filter(Boolean));
}
function nearestPackage(path) {
  const pieces = path.split("/");
  let key = null;
  for (let i = 0; i < pieces.length; i++) if (pieces[i] === "node_modules") {
    const next = pieces[i + 1];
    if (!next || next.startsWith(".")) throw new Error("non-package node_modules trace");
    const count = next.startsWith("@") ? 2 : 1;
    if (i + count >= pieces.length) throw new Error("incomplete trace package path");
    key = pieces.slice(0, i + count + 1).join("/");
  }
  return key;
}

export async function inventoryStandaloneTrace({ root = project, source = createIndependentInventory().source, tracked } = {}) {
  root = await realpath(root);
  const standalone = await ordinary(root, `${buildName}/standalone`, true);
  const modules = await realpath(join(root, "node_modules"));
  const lock = JSON.parse(await readFile(await ordinary(root, "package-lock.json"), "utf8"));
  tracked ||= trackedPaths(root);
  const paths = (await walk(standalone)).sort(compare);
  if (!paths.includes("server.js") || !paths.includes("package.json") || !paths.some(path => path.startsWith(`${buildName}/server/`))) throw new Error("missing actual standalone server output");
  const packageProof = new Map();
  const check = async path => {
    const staged = await digestFile(await ordinary(standalone, path));
    if (path === "server.js") return { path, origin: "next-generated-standalone-entry", sourcePath: null, ...staged };
    let src, origin;
    if (path.startsWith("node_modules/")) {
      const pkg = nearestPackage(path);
      const locked = lock.packages[pkg];
      if (!locked) throw new Error("traced package is not locked");
      if (!packageProof.has(pkg)) {
        const meta = JSON.parse(await readFile(await ordinary(modules, `${pkg.slice("node_modules/".length)}/package.json`), "utf8"));
        if (meta.version !== locked.version || meta.name !== (locked.name || pkg.split("node_modules/").at(-1))) throw new Error("traced package identity mismatch");
        packageProof.set(pkg, { name: meta.name, version: meta.version });
      }
      src = await ordinary(modules, path.slice("node_modules/".length)); origin = "locked-local-package-copy";
    } else if (path.startsWith(`${buildName}/`)) {
      if (path.startsWith(`${buildName}/standalone/`)) throw new Error("recursive copied standalone output");
      src = await ordinary(root, path); origin = "next-generated-build-copy";
    } else {
      if (!tracked.has(path)) throw new Error("untracked project file in standalone trace");
      src = await ordinary(root, path); origin = "tracked-project-source-copy";
    }
    const original = await digestFile(src);
    if (original.sha256 !== staged.sha256 || original.bytes !== staged.bytes) throw new Error("traced output differs from admitted original");
    return { path, origin, sourcePath: path, ...staged };
  };
  const files = [];
  let bytes = 0;
  for (let i = 0; i < paths.length; i += 16) {
    const rows = await Promise.all(paths.slice(i, i + 16).map(check));
    for (const row of rows) { bytes += row.bytes; if (bytes > maxBytes) throw new Error("standalone trace exceeds size budget"); files.push(row); }
  }
  const scan = await scanPayload(standalone);
  if (scan.findings.length || scan.files !== files.length) throw new Error("standalone trace scanner rejected content");
  return { schemaVersion: 1, source, scope: "verified-next-standalone-trace-not-final-payload", platform: process.platform, architecture: process.arch,
    files, bytes, packages: [...packageProof].sort(([a], [b]) => compare(a, b)).map(([path, value]) => ({ path, ...value })),
    scan: { files: scan.files, prohibited: 0 }, releaseStatus: "blocked", licenseStatus: "unverified",
    gaps: ["static and public assets are separate prepare-desktop copies", "dynamic runtime staging/Node/npm/attribution not integrated into this trace", "platform native libraries and installer not built", "brand/signing/feed not approved"] };
}

async function refuseLocalConfig(root) {
  // Never open ignored config. A dedicated fresh source checkout is required.
  for (const name of await readdir(root)) if (name !== ".env.example" && forbidden.test(name) && name !== ".git") throw new Error("local configuration exists in source checkout");
}
async function buildStandalone(root, isolated) {
  const env = rehearsalEnvironment(process.env, isolated);
  await prepareIndependentStorage(isolated, env);
  const executable = await realpath(join(root, "node_modules/next/dist/bin/next"));
  const child = spawn(process.execPath, [executable, "build", "--webpack"], { cwd: root, env, stdio: "inherit", detached: process.platform !== "win32" });
  let diskPressure = false;
  const monitor = setInterval(async () => {
    try {
      const space = await statfs(root);
      if (child.exitCode === null && child.signalCode === null && Number(space.bavail) * Number(space.bsize) < 2 * 1024 * 1024 * 1024 && !diskPressure) {
        diskPressure = true;
        // Only the process group created here, never another lane's build.
        if (process.platform === "win32") child.kill("SIGTERM"); else process.kill(-child.pid, "SIGTERM");
      }
    } catch { /* child may have exited */ }
  }, 5000);
  const interrupt = () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
    try { if (process.platform === "win32") child.kill("SIGTERM"); else process.kill(-child.pid, "SIGTERM"); } catch { /* exited */ }
  };
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  try { await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", code => code === 0 && !diskPressure ? resolve() : reject(new Error(diskPressure ? "Next standalone build stopped for disk budget" : "Next standalone build failed"))); }); }
  finally { clearInterval(monitor); process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) { console.error("Standalone rehearsal accepts no paths or secrets"); process.exitCode = 1; }
  else {
    const root = await realpath(project);
    const output = join(root, buildName);
    const isolated = await mkdtemp(join(tmpdir(), "independent-standalone-"));
    let ownedOutput = false;
    try {
      const source = createIndependentInventory().source;
      if (source.status !== "clean") throw new Error("dedicated clean source checkout required");
      await refuseLocalConfig(root);
      // Next's outputFileTracingRoot is this checkout. A shared dependency
      // symlink outside it produces incomplete standalone output even when
      // webpack compiles; widening the trace would admit other repositories.
      try { await ordinary(root, "node_modules", true); }
      catch { throw new Error("standalone build requires physical node_modules inside tracing root"); }
      // Refuse a prior build; only delete the directory this invocation creates.
      await mkdir(output); ownedOutput = true;
      const fs = await statfs(root);
      if (Number(fs.bavail) * Number(fs.bsize) < 4 * 1024 * 1024 * 1024) throw new Error("insufficient isolated build disk space");
      await buildStandalone(root, isolated);
      const evidence = await inventoryStandaloneTrace({ root, source });
      evidence.candidateRun=candidateRun();
      if(process.env.GITHUB_ACTIONS==="true"&&process.env.RUNNER_TEMP){
        evidence.standalonePayload=await stageStandalonePayload({standalone:join(output,"standalone"),destination:join(process.env.RUNNER_TEMP,"independent-next-standalone-payload"),source,trace:evidence,run:evidence.candidateRun});
      }
      let runtime;
      try { runtime = { status: "verified", ...await runtimeProbe(join(output, "standalone"), isolated) }; }
      catch (error) { runtime = { status: "blocked", reason: safeReason(error) }; process.exitCode = 1; }
      evidence.runtimePreflight = runtime;
      if (runtime.status === "verified" && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) {
        evidence.webAssets = await stageIndependentWebAssets({root,destination:join(process.env.RUNNER_TEMP,"independent-web-asset-payload"),source,trace:evidence,run:evidence.candidateRun});
      }
      const receipt = `${JSON.stringify(evidence, null, 2)}\n`;
      if (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) await writeFile(join(process.env.RUNNER_TEMP, "independent-standalone-trace.json"), receipt, { flag: "wx" });
      console.log(JSON.stringify({ scope: evidence.scope, source, files: evidence.files.length, bytes: evidence.bytes, packages: evidence.packages.length,
        runtimePreflight: runtime, releaseStatus: evidence.releaseStatus, licenseStatus: evidence.licenseStatus, inventorySha256: createHash("sha256").update(receipt).digest("hex") }));
    } catch (error) { console.error(`Independent standalone build/inventory rehearsal blocked: ${safeReason(error)} (no installer attempted)`); process.exitCode = 1; }
    finally {
      if (ownedOutput) await rm(output, { recursive: true, force: true });
      await rm(isolated, { recursive: true, force: true });
    }
  }
}
