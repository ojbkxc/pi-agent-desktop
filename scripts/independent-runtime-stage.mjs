import {ownedSdkResourcePaths} from "./owned-sdk-resource-prerequisites.mjs";
/** Isolated partial runtime-input rehearsal, no Next build/installer or signing.
 * Reuses the stable recipe's SDK, complete-package and dynamic closure helpers,
 * but admits only locked package identities and an exact precomputed file set. */
import { createHash } from "node:crypto";
import { createReadStream,constants } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { lstat, realpath, readdir, readFile, writeFile, mkdir, mkdtemp, cp, copyFile, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve, relative, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { candidateRun } from "./independent-candidate-evidence.mjs";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { externalPackageSpecifiers, stageCompletePackage, stageResolvedClosure } from "./stage-package.mjs";
import { SDK_BUNDLE_ENTRY, switchSdkToBundle } from "./sdk-bundle.mjs";
import { scanPayload } from "./packaged-payload.mjs";
import { stageIndependentNpmRuntime } from "./independent-npm-runtime.mjs";
import { auditBundledRuntime } from "./independent-license-audit.mjs";
import { stageRuntimePackagePayload } from "./independent-runtime-package-payload.mjs";
import { stageIndependentNodeBinary } from "./independent-node-binary.mjs";
import { proveOwnedSdkSourcePrerequisites } from "./owned-sdk-source-prerequisites.mjs";
import { proveOwnedSdkDependencyClosure } from "./owned-sdk-dependency-closure.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const slash = path => path.split(sep).join("/");
const hashBytes = bytes => createHash("sha256").update(bytes).digest("hex");
const namePattern = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/;
const forbidden = /^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i;
const safeSegment = value => !!value && value !== "." && value !== ".." && !/[\\/\p{Cc}]/u.test(value) && !forbidden.test(value);
const safePath = path => typeof path === "string" && path.split("/").every(safeSegment);
const maxFiles = 40000, maxTotal = 512 * 1024 * 1024;
async function ordinary(root, rel, directory = false) {
  if (!safePath(rel)) throw new Error("non-admitted path");
  const target = resolve(root, rel);
  if (!target.startsWith(root + sep) || await realpath(target) !== target) throw new Error("non-admitted redirected source");
  const info = await lstat(target);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error("non-ordinary source");
  return target;
}
async function describeFile(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxTotal) throw new Error("non-admitted file");
  if (info.size <= 4 * 1024 * 1024) {
    const bytes = await readFile(path);
    if (bytes.length !== info.size) throw new Error("source changed during inventory");
    return { bytes: bytes.length, sha256: hashBytes(bytes) };
  }
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) { hash.update(chunk); size += chunk.length; }
  if (size !== info.size) throw new Error("source changed during inventory");
  return { bytes: size, sha256: hash.digest("hex") };
}
async function walk(root, rel = "", excludeNested = false) {
  const dir = rel ? await ordinary(root, rel, true) : root;
  const result = [];
  for (const item of (await readdir(dir, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name))) {
    if (excludeNested && item.name === "node_modules") continue;
    if (!safeSegment(item.name) || item.isSymbolicLink()) throw new Error("non-admitted file or symbolic link");
    const path = rel ? `${rel}/${item.name}` : item.name;
    if (item.isDirectory()) result.push(...await walk(root, path, excludeNested));
    else if (item.isFile()) result.push(path);
    else throw new Error("non-ordinary staged input");
    if (result.length > maxFiles) throw new Error("file count limit exceeded");
  }
  return result;
}

// Mirror Node resolution in stage-package.mjs, but verify every real package
// source and lock identity before calling the copy helper. This prevents a
// manifest-defined name or a redirected directory from selecting arbitrary files.
async function admitPackages({ root, modulesRoot, lock, importer, specifiers, includePeers=false }) {
  const found = new Map();
  async function resolvePackage(from, name, required) {
    if (!namePattern.test(name) || !safePath(name)) throw new Error("invalid package specifier");
    let directory = dirname(from);
    while (directory === root || directory.startsWith(root + sep)) {
      const candidate = join(directory, "node_modules", name);
      let exists;
      try { exists = await lstat(candidate); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (exists) {
        const key = slash(relative(join(root, "node_modules"), candidate));
        if (!safePath(key) || key.startsWith("../") || !lock.packages[`node_modules/${key}`]) throw new Error("unlocked dynamic package");
        const dir = await ordinary(modulesRoot, key, true);
        if (await realpath(candidate) !== dir) throw new Error("redirected package selection");
        const meta = JSON.parse(await readFile(await ordinary(dir, "package.json"), "utf8"));
        const expected = lock.packages[`node_modules/${key}`];
        if (meta.name !== (expected.name || name) || meta.version !== expected.version) throw new Error("dynamic package lock identity mismatch");
        if(includePeers&&["dependencies","optionalDependencies","peerDependencies","peerDependenciesMeta"].some(field=>!isDeepStrictEqual(meta[field]??{},expected[field]??{})))throw Error("owned closure manifest edges differ from lock");
        return { key, dir, meta, from: join(candidate, "package.json") };
      }
      if (directory === root) break;
      directory = dirname(directory);
    }
    if (required) throw new Error("required locked package absent");
    return null;
  }
  const pending = specifiers.map(name => ({ from: importer, name, required: true }));
  while (pending.length) {
    const current = pending.shift();
    const pkg = await resolvePackage(current.from, current.name, current.required);
    if (!pkg || found.has(pkg.key)) continue;
    found.set(pkg.key, pkg);
    for (const name of Object.keys(pkg.meta.dependencies || {})) pending.push({ from: pkg.from, name, required: !includePeers||!Object.hasOwn(pkg.meta.optionalDependencies||{},name) });
    for (const name of Object.keys(pkg.meta.optionalDependencies || {})) {
      if (!Object.hasOwn(pkg.meta.dependencies || {}, name)) pending.push({ from: pkg.from, name, required: false });
    }
    if(includePeers)for(const name of Object.keys(pkg.meta.peerDependencies||{}))pending.push({from:pkg.from,name,required:!pkg.meta.peerDependenciesMeta?.[name]?.optional});
    if (found.size > 1000) throw new Error("package closure exceeds limit");
  }
  return found;
}

export async function stageIndependentRuntime({ root = project, destination, executable = process.execPath, source = createIndependentInventory().source, recipe = "actual-desktop-runtime-inputs" } = {}) {
  root = await realpath(root);
  const modulesRoot = await realpath(join(root, "node_modules"));
  const lock = JSON.parse(await readFile(await ordinary(root, "package-lock.json"), "utf8"));
  const manifest = JSON.parse(await readFile(await ordinary(root, "package.json"), "utf8"));
  const expected = new Map();
  let total = 0;
  const add = async (destinationPath, sourcePath, sourceFile, transform = null) => {
    if (!safePath(destinationPath) || !safePath(sourcePath)) throw new Error("invalid planned runtime path");
    const original = await describeFile(sourceFile);
    const staged = transform ? { bytes: transform.length, sha256: hashBytes(transform) } : original;
    const record = { path: destinationPath, sourcePath, original, staged, transform: transform ? "sdk-bundle-entry-rewrite" : null };
    const prior = expected.get(destinationPath);
    if (prior && JSON.stringify(prior) !== JSON.stringify(record)) throw new Error("conflicting staged runtime provenance");
    if (!prior) total += staged.bytes;
    expected.set(destinationPath, record);
    if (expected.size > maxFiles || total > maxTotal) throw new Error("runtime staging exceeds bounds");
  };
  const packagePlan = new Map();
  const sourcePackage = async (key, name) => {
    const sourceDir = await ordinary(modulesRoot, key, true);
    const meta = JSON.parse(await readFile(await ordinary(sourceDir, "package.json"), "utf8"));
    if (!lock.packages[`node_modules/${key}`] || meta.name !== name || meta.version !== lock.packages[`node_modules/${key}`].version) throw new Error("source package lock mismatch");
    return { sourceDir, meta };
  };
  const plannedPackage = async (key, destKey, files, sourceDir, transform) => {
    for (let i = 0; i < files.length; i += 16) await Promise.all(files.slice(i, i + 16).map(async file =>
      add(`resources/server/node_modules/${destKey}/${file}`, `node_modules/${key}/${file}`, await ordinary(sourceDir, file), file === "package.json" ? transform : null)));
    packagePlan.set(destKey, { sourcePath: `node_modules/${key}`, version: lock.packages[`node_modules/${key}`].version });
  };
  const piNames = Object.keys(manifest.dependencies || {}).filter(name => name.startsWith("@earendil-works/")).sort(compare);
  if (!piNames.includes("@earendil-works/pi-ai") || !piNames.includes("@earendil-works/pi-coding-agent")) throw new Error("runtime SDK entries absent");
  const sdk = "@earendil-works/pi-coding-agent";
  const piResources=[];
  for (const name of piNames) {
    const { sourceDir, meta } = await sourcePackage(name, name);
    const files = (await walk(sourceDir, "dist")).map(path => path);
    let transformed;
    if (name === sdk) {
      const conditions = { ...meta.exports["."] };
      delete conditions.types;
      meta.exports["."] = { ...conditions, import: SDK_BUNDLE_ENTRY };
      meta.main = SDK_BUNDLE_ENTRY; delete meta.types; delete meta.typings;
      transformed = Buffer.from(`${JSON.stringify(meta, null, 2)}\n`);
    }
    const resource=ownedSdkResourcePaths[name];
    const resourceFiles=resource?[...resource.files,...(await Promise.all(resource.directories.map(dir=>walk(sourceDir,dir)))).flat()]:[];
    if(resourceFiles.length)piResources.push({name,sourceDir,files:resourceFiles});
    await plannedPackage(name, name, [...files, "package.json",...resourceFiles], sourceDir, transformed);
  }
  const complete = [];
  for (const name of ["jiti", "quickjs-wasi"]) {
    const keys = name === "quickjs-wasi" ? [`${sdk}/node_modules/${name}`, name] : [name];
    let pkg;
    for (const key of keys) {
      if (!lock.packages[`node_modules/${key}`]) continue;
      try { pkg = { key, ...(await sourcePackage(key, name)) }; break; } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    if (!pkg) throw new Error("complete runtime package absent");
    const completeFiles = await walk(pkg.sourceDir);
    if (completeFiles.some(file => file.split("/").includes("node_modules"))) throw new Error("nested package in complete-package source is not admitted");
    await plannedPackage(pkg.key, name, completeFiles, pkg.sourceDir);
    complete.push({ name, source: pkg.sourceDir });
  }
  const bedrockRelative = "@earendil-works/pi-ai/dist/api/bedrock-converse-stream.js";
  const realBedrock = await ordinary(modulesRoot, bedrockRelative);
  const bedrockImporter = join(root, "node_modules", bedrockRelative);
  const specifiers = await externalPackageSpecifiers(realBedrock, ["@aws-sdk/client-bedrock-runtime", "@smithy/node-http-handler", "http-proxy-agent", "https-proxy-agent"]);
  const koffiImporter = join(root, "node_modules", "koffi", "package.json");
  const closures = [{ importer: bedrockImporter, specifiers }, { importer: koffiImporter, specifiers: ["koffi"] }];
  for (const closure of closures) {
    closure.admitted = await admitPackages({ root, modulesRoot, lock, ...closure });
    for (const [key, pkg] of closure.admitted) await plannedPackage(key, key, await walk(pkg.dir, "", true), pkg.dir);
  }
  // Admit the additional original dependency graph for the private unbundled
  // rehearsal, using exact nearest lock identities. No flattened or overwritten
  // packages, and the existing compatible bundle entry stays the default.
  const owned=await admitPackages({root,modulesRoot,lock,importer:join(root,"package.json"),specifiers:piNames,includePeers:true});
  const ownedExtras=[];
  for(const [key,pkg] of owned){
    const prior=packagePlan.get(key);
    if(prior){
      if(prior.sourcePath!=="node_modules/"+key||prior.version!==lock.packages[prior.sourcePath]?.version)throw Error("owned closure remapped package");
      continue;
    }
    const files=await walk(pkg.dir,"",true);
    await plannedPackage(key,key,files,pkg.dir);
    ownedExtras.push({key,pkg,files});
  }
  // Staging root is newly created and contains only pre-admitted paths. The
  // runtime binary is from the actual Node executable, not a fake fixture.
  const native = await realpath(executable);
  const nodePath = `resources/node/${process.platform === "win32" ? "node.exe" : "node"}`;
  await add(nodePath, "node-distribution/executable", native);
  const free=await statfs(dirname(destination));
  if(BigInt(free.bavail)*BigInt(free.bsize)<BigInt(total)+BigInt(32*1024*1024))throw Error("runtime staging disk bound");
  await mkdir(destination);
  const modules = join(destination, "resources/server/node_modules");
  await mkdir(modules, { recursive: true });
  for (const name of piNames) {
    const dir = join(modules, name), sourceDir = await ordinary(modulesRoot, name, true);
    await mkdir(dir, { recursive: true });
    await cp(join(sourceDir, "dist"), join(dir, "dist"), { recursive: true });
    await copyFile(join(sourceDir, "package.json"), join(dir, "package.json"));
  }
  for(const {name,sourceDir,files} of piResources)for(const file of files){
    const dst=join(modules,name,file);await mkdir(dirname(dst),{recursive:true});await copyFile(await ordinary(sourceDir,file),dst,constants.COPYFILE_EXCL);
  }
  switchSdkToBundle(join(modules, sdk),{keepUnbundled:true});
  for (const pkg of complete) await stageCompletePackage({ name: pkg.name, sources: [pkg.source], stagedNodeModulesDir: modules });
  for (const closure of closures) {
    const written = await stageResolvedClosure({ importer: closure.importer, specifiers: closure.specifiers, sourceRoot: root, stagedNodeModulesDir: modules });
    if (JSON.stringify(written.map(path => slash(relative(modules, path))).sort(compare)) !== JSON.stringify([...closure.admitted.keys()].sort(compare))) throw new Error("dynamic closure diverged from admitted plan");
  }
  for(const {key,pkg,files} of ownedExtras)for(const file of files){
    const dst=join(modules,key,file);
    await mkdir(dirname(dst),{recursive:true});
    await copyFile(await ordinary(pkg.dir,file),dst,constants.COPYFILE_EXCL);
  }
  await mkdir(join(destination, "resources/node"), { recursive: true });
  await copyFile(native, join(destination, nodePath));
  const files = await walk(destination);
  if (JSON.stringify(files.sort(compare)) !== JSON.stringify([...expected.keys()].sort(compare))) throw new Error("staged file set diverged from admitted plan");
  const actual = [];
  for (let i = 0; i < files.length; i += 16) actual.push(...await Promise.all(files.slice(i, i + 16).map(async path => {
    const row = expected.get(path);
    if (JSON.stringify(await describeFile(await ordinary(destination, path))) !== JSON.stringify(row.staged)) throw new Error("staged bytes diverged from planned source");
    return row;
  })));
  const scan = await scanPayload(destination);
  if (scan.findings.length > 0) throw new Error("payload scanner found prohibited content");
  const runtime = auditBundledRuntime({ executable });
  return { schemaVersion: 1, scope: "verified-partial-runtime-input-staging-not-app-payload", recipe, source, platform: process.platform, architecture: process.arch,
    releaseStatus: "blocked", licenseStatus: "unverified", files: actual, bytes: total, scan: { files: scan.files, prohibited: 0 },
    packages: [...packagePlan].sort(([a], [b]) => compare(a, b)).map(([path, info]) => ({ path, ...info })),
    runtime, gaps: ["Next standalone and exact compiled application trace not built", "npm runtime tree inspected but not staged", "Node distribution license may be absent", "native linked libraries and platform installer not built", "independent brand/signature/updater identity not approved"] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) { console.error("Runtime stage rehearsal accepts no paths or credentials"); process.exitCode = 1; }
  else {
    const parent = await mkdtemp(join(tmpdir(), "independent-runtime-rehearsal-"));
    try {
      const result = await stageIndependentRuntime({ destination: join(parent, "candidate") });
      if (process.env.GITHUB_ACTIONS === "true" && result.source.status !== "clean") throw new Error("CI source anchor is not clean");
      const replica = await stageIndependentRuntime({ destination: join(parent, "reproduction") });
      if (JSON.stringify(result) !== JSON.stringify(replica)) throw new Error("runtime input staging not reproducible");
      const output = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP ? join(process.env.RUNNER_TEMP, "independent-runtime-inputs.json") : join(parent, "runtime-inputs.json");
      const receipt = { ...result, candidateRun: candidateRun(), reproductionStatus: "verified-two-source-stages" };
      const lock=JSON.parse(await readFile(join(project,"package-lock.json"),"utf8"));
      receipt.ownedSdkSourcePrerequisites=proveOwnedSdkSourcePrerequisites(receipt.files,lock);
      receipt.ownedSdkDependencyClosure=proveOwnedSdkDependencyClosure(receipt.packages,receipt.files,lock);
      if(process.env.GITHUB_ACTIONS==="true"&&process.env.RUNNER_TEMP){
        receipt.sdkPackagePayload=await stageRuntimePackagePayload({stagedRoot:join(parent,"candidate"),originalRoot:project,
          destination:join(process.env.RUNNER_TEMP,"independent-sdk-runtime-package-payload"),runtime:receipt,source:receipt.source,run:receipt.candidateRun,
          lock});
        receipt.nodeBinaryPayload=await stageIndependentNodeBinary({stagedRoot:join(parent,"candidate"),destination:join(process.env.RUNNER_TEMP,"independent-node-binary-payload"),runtime:receipt,source:receipt.source,run:receipt.candidateRun});
        receipt.npmRuntimePayload=await stageIndependentNpmRuntime({destination:join(process.env.RUNNER_TEMP,"independent-npm-runtime-payload"),runtime:receipt,source:receipt.source,run:receipt.candidateRun});
      }
      const receiptBytes = Buffer.from(`${JSON.stringify(receipt, null, 2)}\n`);
      await writeFile(output, receiptBytes, { flag: "wx" });
      console.log(JSON.stringify({ scope: result.scope, files: result.files.length, bytes: result.bytes, packages: result.packages.length,
        reproducible: true, nodeLicense: result.runtime.node.status, releaseStatus: result.releaseStatus, licenseStatus: result.licenseStatus,
        inventorySha256: hashBytes(receiptBytes) }));
    } catch { console.error("Independent runtime-input rehearsal failed (no existing app resources changed)"); process.exitCode = 1; }
    finally { await rm(parent, { recursive: true, force: true }); }
  }
}
