/** Isolated actual Next standalone trace rehearsal. No prepare-desktop, Tauri,
 * stable resource mutation, signing, caller credentials, external requests, or
 * installer. Only a source/trace inventory and loopback capability probes. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { isDeepStrictEqual as equal } from "node:util";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, lstat, realpath, readdir, readFile, rm, statfs, writeFile,copyFile,chmod } from "node:fs/promises";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidateRun,sameCandidateRun } from "./independent-evidence-run.mjs";
import { createIndependentInventory,sourceGitEnvironment } from "./independent-release-inventory.mjs";
import { prepareIndependentStorage } from "./independent-dev.mjs";
import { rehearsalEnvironment,runtimeProbe } from "./independent-standalone-probe.mjs";
export { rehearsalEnvironment } from "./independent-standalone-probe.mjs";
import { scanPayload } from "./packaged-payload.mjs";
import { stageIndependentWebAssets,verifyIndependentWebAssets } from "./independent-web-assets.mjs";
import { stageStandalonePayload,prepareStandalonePayloadReadback,overlayVerifiedWebAssets } from "./independent-standalone-payload.mjs";
import {windowsCompilerEnvironment} from "./independent-windows-v2-refusal.mjs";
import {verifyWindowsPortableRows,assembleWindowsPrivateCandidate} from "./independent-windows-native-preassembly.mjs";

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
const safeReason = error => safeReasons.has(error?.message)||/^standalone-payload-[a-z-]{1,65}$/.test(error?.message||"")||/^windows-native-preassembly-candidate-[a-z-]{1,65}$/.test(error?.message||"") ? error.message : "unreadable-or-unavailable-rehearsal-input";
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
  if (!info.isFile() || info.size > maxBytes || (process.platform==="win32"&&info.nlink!==1)) throw new Error("invalid trace regular file");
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
  const result = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", env: sourceGitEnvironment(), maxBuffer: 8 * 1024 * 1024 });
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
export function standaloneProducerPlatform({portableMac,portableWindows=false,platform,arch,nodeVersion,githubActions,runnerEnvironment}){
  if(!portableMac&&!portableWindows)return "linux";
  if(portableWindows){
    if(portableMac||platform!=="win32"||arch!=="x64"||nodeVersion!=="22.19.0"||githubActions!=="true"||runnerEnvironment!=="github-hosted")throw new Error("standalone-payload-portable-windows-scope");
    return "win32";
  }
  if(platform!=="darwin"||arch!=="x64"||nodeVersion!=="22.19.0"||githubActions!=="true"||runnerEnvironment!=="github-hosted")throw new Error("standalone-payload-portable-mac-scope");
  return "darwin";
}
// Portable producers bind the previous actual native preassembly receipt and
// copied x64 Node bytes from the same runner/source/attempt.
async function portableNodeContext({root,isolated,source,run,temp,platform}){
  const windows=platform==="win32";
  const nativeReceiptBytes=await readFile(join(temp,windows?"independent-windows-native-preassembly.json":"independent-macos-intel-preassembly.json"));
  if(nativeReceiptBytes.length>32*1024*1024)throw new Error("standalone-payload-portable-native-binding");
  const native=JSON.parse(nativeReceiptBytes),node=await realpath(process.execPath),before=await digestFile(node);
  if(!equal(native.source,source)||!sameCandidateRun(native.run,run)||native.exactExtractedBytesVerified!==true||
    native.releaseStatus!=="blocked"||native.nodeVersion!=="22.19.0"||native.node?.bytes!==before.bytes||native.node?.sha256!==before.sha256||
    native.signedVerified!==false||native.systemInstallationPerformed!==false||
    (windows?(native.platform!=="win32"||native.architecture!=="x64"||native.actualNativePeCompiled!==true||native.node?.machine!=="amd64"||
      native.actualZipExtracted!==true||native.execution?.actualNativeWindowsWebViewLaunched!==true):
      (native.runner?.executionArchitecture!=="x86_64"||!native.runner?.macSdk?.startsWith("26.")||native.actualIntelMachOCompiled!==true||native.node?.architecture!=="x86_64")))throw new Error("standalone-payload-portable-native-binding");
  const nodeCopy=join(isolated,windows?"node-x64.exe":"node-x64");
  await copyFile(node,nodeCopy,constants.COPYFILE_EXCL);if(!windows)await chmod(nodeCopy,0o700);
  const copied=await lstat(nodeCopy,{bigint:true}),original=await lstat(node,{bigint:true});
  if(!equal(await digestFile(nodeCopy),before)||!copied.isFile()||copied.nlink!==1n||
    (copied.dev===original.dev&&copied.ino===original.ino))throw new Error("standalone-payload-portable-node");
  let windowsCustody=null,hostProof=null;
  if(windows){
    const disk=spawnSync("pwsh",["-NoLogo","-NoProfile","-NonInteractive","-Command",
      '$ErrorActionPreference="Stop";foreach($p in @($env:PIXH_FIXTURE_CHECKOUT,$env:PIXH_FIXTURE_SCRATCH)){$d=[IO.DriveInfo]::new([IO.Path]::GetPathRoot($p));if($d.DriveFormat -cne "NTFS" -or $d.DriveType -ne [IO.DriveType]::Fixed){exit 2}};Write-Output "PIXH_PORTABLE_NTFS"'],
      {env:{...windowsCompilerEnvironment(),PIXH_FIXTURE_CHECKOUT:root,PIXH_FIXTURE_SCRATCH:isolated},encoding:"utf8",timeout:15000,maxBuffer:8192,windowsHide:true});
    if(disk.error||disk.signal||disk.status!==0||disk.stdout.trim()!=="PIXH_PORTABLE_NTFS")throw new Error("standalone-payload-portable-windows-ntfs");
    const fixturePath="scripts/fixtures/portable-node-custody.rs",fixture=join(root,fixturePath),proof=await digestFile(fixture);
    const input=createIndependentInventory().inputs.find(row=>row.path===fixturePath);
    if(input?.bytes!==proof.bytes||input.sha256!==proof.sha256)throw new Error("standalone-payload-portable-windows-custody-source");
    const host=join(isolated,"native-standalone-custody.exe");
    const compile=spawnSync("rustc",["--edition","2024","--target","x86_64-pc-windows-msvc",fixture,"-o",host],
      {cwd:isolated,env:windowsCompilerEnvironment(),encoding:"utf8",timeout:120000,maxBuffer:65536,windowsHide:true});
    if(compile.error||compile.signal||compile.status!==0)throw new Error("standalone-payload-portable-windows-custody-compile");
    hostProof=await digestFile(host);
    if((await lstat(host)).nlink!==1)throw new Error("standalone-payload-portable-windows-custody-link");
    windowsCustody={host,root:isolated,checkout:root};
    // Deliberately omitted opt-in must not execute a process.
    const negative=spawnSync(host,["--synthetic-standalone-server",isolated,nodeCopy,join(root,".next-desktop","standalone")],
      {cwd:isolated,env:windowsCompilerEnvironment(),encoding:"utf8",timeout:10000,maxBuffer:8192,windowsHide:true});
    if(negative.error||negative.signal||negative.status!==2||negative.stdout.trim()||negative.stderr.trim()!=="PIXH_NATIVE_STANDALONE_CUSTODY_REFUSED")throw new Error("standalone-payload-portable-windows-custody-refusal");
  }
  return {node,nodeCopy,before,windowsCustody,hostProof,nativeReceiptSha256:createHash("sha256").update(nativeReceiptBytes).digest("hex")};
}
async function portableStandaloneReadback({root,isolated,evidence,source,directory,assetsDirectory,context,platform}){
  const {node,nodeCopy,before,windowsCustody,hostProof,nativeReceiptSha256}=context;
  const execution=join(isolated,"private-byte-readback");
  const lock=JSON.parse(await readFile(join(root,"package-lock.json")));
  const readback=where=>prepareStandalonePayloadReadback({directory,destination:where,trace:evidence,source,run:evidence.candidateRun,lock,expectedPlatform:platform});
  const beforeReadback=await readback(execution);
  const verifyAssets=()=>verifyIndependentWebAssets({directory:assetsDirectory,trace:evidence,source,run:evidence.candidateRun,expectedPlatform:platform});
  const verifiedAssets=await verifyAssets();
  if(verifiedAssets.status!=="verified-actual-static-public-byte-readback")throw new Error("standalone-payload-portable-assets");
  const assetChecks=await overlayVerifiedWebAssets({directory:assetsDirectory,destination:execution,trace:evidence,verifiedAssets});
  const verifySessionStartup=platform==="win32";
  const runtime=await runtimeProbe(execution,join(isolated,"private-portable-runtime-home"),{executable:nodeCopy,assetChecks,windowsCustody,verifySessionStartup});
  if(runtime.identity!=="verified-own-child"||runtime.compiledIndependentUpdate!=="denied-stable-feed"||runtime.servedAssets?.length!==2||
    (verifySessionStartup&&runtime.appSessionStartup?.status!=="verified-real-compatible-app-session-startup")||
    (windowsCustody&&(runtime.windowsNativeJobCustodyVerified!==true||!equal(await digestFile(windowsCustody.host),hostProof)))||
    !equal(await digestFile(nodeCopy),before)||!equal(await digestFile(node),before))throw new Error("standalone-payload-portable-runtime");
  await rm(execution,{recursive:true,force:false,maxRetries:10,retryDelay:150});
  const afterReadback=await readback(execution);
  if(!equal(beforeReadback,afterReadback)||!equal(verifiedAssets,await verifyAssets())||!equal(createIndependentInventory().source,source))throw new Error("standalone-payload-portable-mutation");
  let privateAssembly;
  if(platform==="win32"){
    // Fresh byte readback contains no runtime output. Restore independently
    // verified static/public bytes without overwriting different trace files.
    if(!equal(assetChecks,await overlayVerifiedWebAssets({directory:assetsDirectory,destination:execution,trace:evidence,verifiedAssets})))throw new Error("standalone-payload-portable-asset-mutation");
    privateAssembly=await assembleWindowsPrivateCandidate({isolated,trace:evidence,verifiedAssets,verifiedStandalone:afterReadback,nativeReceiptSha256,runtime});
  }
  return {schemaVersion:1,status:platform==="win32"?"verified-actual-windows-x64-standalone-byte-readback-loopback":"verified-actual-macos-x64-standalone-byte-readback-loopback",
    scope:platform==="win32"?"private-windows-compatible-native-workbench-not-installer":"partial-macos-next-runtime-not-native-app",
    source,candidateRun:evidence.candidateRun,nativeReceiptSha256,
    nodeSha256:before.sha256,standalone:beforeReadback,assets:verifiedAssets,runtime,...(privateAssembly?{privateAssembly}:{}),...(hostProof?{windowsCustodyHostSha256:hostProof.sha256}:{}),
    actualNativeAppOwnedServer:privateAssembly?.actualWorkbench?.nativeParentServerCleanupVerified===true&&privateAssembly?.actualNativeAppOwnedServer===true,fullSdkOverlayVerified:false,systemInstallationPerformed:false,signedVerified:false,releaseStatus:"blocked"};
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const portableMac=process.argv.length===3&&process.argv[2]==="--macos-intel-private",portableWindows=process.argv.length===3&&process.argv[2]==="--windows-x64-private";
  const portable=portableMac||portableWindows;
  if (process.argv.length !== 2&&!portable) { console.error("Standalone rehearsal accepts no paths or secrets"); process.exitCode = 1; }
  else {
    const root = await realpath(project);
    const output = join(root, buildName);
    const isolated = await mkdtemp(join(await realpath(tmpdir()), "independent-standalone-"));
    let ownedOutput = false;
    try {
      const expectedPlatform=standaloneProducerPlatform({portableMac,portableWindows,platform:process.platform,arch:process.arch,nodeVersion:process.versions.node,githubActions:process.env.GITHUB_ACTIONS,runnerEnvironment:process.env.RUNNER_ENVIRONMENT});
      if(process.platform!==expectedPlatform)throw new Error("standalone-payload-portable-mac-scope");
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
      if(portableWindows)verifyWindowsPortableRows(evidence.files);
      evidence.candidateRun=candidateRun();
      const temp=process.env.RUNNER_TEMP?await realpath(process.env.RUNNER_TEMP):null;
      const directory=temp?join(temp,portableWindows?"independent-windows-next-standalone-payload":portableMac?"independent-macos-next-standalone-payload":"independent-next-standalone-payload"):null;
      const assetsDirectory=temp?join(temp,portableWindows?"independent-windows-web-asset-payload":portableMac?"independent-macos-web-asset-payload":"independent-web-asset-payload"):null;
      if(portable&&!temp)throw new Error("standalone-payload-portable-runner-temp");
      const context=portable?await portableNodeContext({root,isolated,source,run:evidence.candidateRun,temp,platform:expectedPlatform}):null;
      if(process.env.GITHUB_ACTIONS==="true"&&temp){
        evidence.standalonePayload=await stageStandalonePayload({standalone:join(output,"standalone"),destination:directory,source,trace:evidence,run:evidence.candidateRun,expectedPlatform});
      }
      let runtime;
      try { runtime = { status: "verified", ...await runtimeProbe(join(output, "standalone"), isolated,context?{executable:context.nodeCopy,windowsCustody:context.windowsCustody}:{}) }; }
      catch (error) { runtime = { status: "blocked", reason: safeReason(error) }; process.exitCode = 1; }
      evidence.runtimePreflight = runtime;
      if (runtime.status === "verified" && process.env.GITHUB_ACTIONS === "true" && temp) {
        evidence.webAssets = await stageIndependentWebAssets({root,destination:assetsDirectory,source,trace:evidence,run:evidence.candidateRun,expectedPlatform});
        if(portable){
          const result=await portableStandaloneReadback({root,isolated,evidence,source,directory,assetsDirectory,context,platform:expectedPlatform});
          if(portableMac)evidence.macByteReadback=result;else evidence.windowsByteReadback=result;
        }
      }
      const receipt = `${JSON.stringify(evidence, null, 2)}\n`;
      if (process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) await writeFile(join(temp, portableWindows?"independent-windows-standalone-trace.json":portableMac?"independent-macos-standalone-trace.json":"independent-standalone-trace.json"), receipt, { flag: "wx" });
      console.log(JSON.stringify({ scope: evidence.scope, source, files: evidence.files.length, bytes: evidence.bytes, packages: evidence.packages.length,
        runtimePreflight: runtime, ...(evidence.windowsByteReadback ? { windowsAppSessionStartup: evidence.windowsByteReadback.runtime.appSessionStartup?.status ?? null, windowsPrivateAssembly: evidence.windowsByteReadback.privateAssembly?.status ?? null, windowsActualWorkbench: evidence.windowsByteReadback.privateAssembly?.actualWorkbench?.status ?? null } : {}), releaseStatus: evidence.releaseStatus, licenseStatus: evidence.licenseStatus, inventorySha256: createHash("sha256").update(receipt).digest("hex") }));
    } catch (error) { console.error(`Independent standalone build/inventory rehearsal blocked: ${safeReason(error)} (no installer attempted)`); process.exitCode = 1; }
    finally {
      if (ownedOutput) await rm(output, { recursive: true, force: true });
      await rm(isolated, { recursive: true, force: true });
    }
  }
}
