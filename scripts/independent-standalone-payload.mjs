/** Actual standalone bytes from the same independent Next producer, with
 * independent readback and private temporary Next runtime assembly only. */
import { createHash } from "node:crypto";
import { constants,createReadStream } from "node:fs";
import { chmod,copyFile,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,statfs,writeFile } from "node:fs/promises";
import { dirname,join,resolve,sep } from "node:path";
import { tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {verifyWindowsPortableRows} from "./independent-windows-native-preassembly.mjs";
import { sameCandidateRun } from "./independent-evidence-run.mjs";
import { createCommittedBlobReader } from "./independent-preassembly-evidence.mjs";
import { scanPayload } from "./packaged-payload.mjs";
import { verifyRuntimePackagePayload } from "./independent-runtime-package-payload.mjs";
import { verifyOverlayDynamicModules } from "./independent-runtime-module-probe.mjs";
import { verifyCombinedWorkbench } from "./independent-combined-workbench.mjs";
import { runtimeProbe } from "./independent-standalone-probe.mjs";
import { proveOwnedSdkSourcePrerequisites } from "./owned-sdk-source-prerequisites.mjs";
import { proveOwnedSdkDependencyClosure } from "./owned-sdk-dependency-closure.mjs";
import { developmentLayout,stageDevelopmentExecutables,verifyDevelopmentAssembly,cloneDevelopmentAssembly,auditExecutionClone,applyRuntimePackageOverlay,rehearseDevelopmentPackage,rehearsePixhResources,rehearseOwnedSdkExecutionClone } from "./independent-development-assembly.mjs";

const compare=(a,b)=>a<b?-1:a>b?1:0;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const sha=/^[a-f0-9]{64}$/;
const commit=/^[a-f0-9]{40,64}$/;
const forbidden=/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i;
const pathSafe=path=>typeof path==="string"&&path.length<=4096&&path.split("/").every(part=>part&&part!=="."&&part!==".."&&!/[\\\p{Cc}]/u.test(part)&&!forbidden.test(part));
const assetPathSafe=path=>pathSafe(path)&&path.split("/").every(part=>!part.startsWith("."));
const maxFiles=40000,maxBytes=512*1024*1024,maxFile=128*1024*1024,maxManifest=32*1024*1024;
const exact=(obj,keys)=>obj&&typeof obj==="object"&&!Array.isArray(obj)&&isDeepStrictEqual(Object.keys(obj).sort(),keys);
const ordinaryProof=row=>row&&sha.test(row.sha256)&&Number.isSafeInteger(row.bytes)&&row.bytes>=0&&row.bytes<=maxFile;
const same=(a,b)=>ordinaryProof(a)&&ordinaryProof(b)&&a.bytes===b.bytes&&a.sha256===b.sha256;
const blocked=code=>({schemaVersion:1,status:"invalid-standalone-payload",code,actualStandaloneBytesVerified:false,runtimeStartupVerified:false,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"});
const fields=["schemaVersion","scope","source","candidateRun","platform","architecture","files","bytes","traceInventorySha256","scan","releaseStatus","licenseStatus"].sort();
const bindingFields=["bytes","files","manifestSha256","traceInventorySha256"];
const traceDigest=trace=>digest(Buffer.from(JSON.stringify(trace.files)));

async function ordinary(root,path,directory=false){
  if(!pathSafe(path))throw new Error("standalone-payload-path");
  const full=resolve(root,path);
  if(!full.startsWith(root+sep)||await realpath(full)!==full)throw new Error("standalone-payload-redirected");
  const st=await lstat(full);
  if(directory?!st.isDirectory():!st.isFile())throw new Error("standalone-payload-nonordinary");
  return full;
}
async function walk(root,rel=""){
  const dir=rel?await ordinary(root,rel,true):root;
  const paths=[];
  for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>compare(a.name,b.name))){
    const path=rel?`${rel}/${entry.name}`:entry.name;
    if(!pathSafe(path)||entry.isSymbolicLink())throw new Error("standalone-payload-redirected");
    if(entry.isDirectory())paths.push(...await walk(root,path));
    else if(entry.isFile())paths.push(path);
    else throw new Error("standalone-payload-nonordinary");
    if(paths.length>maxFiles)throw new Error("standalone-payload-file-bound");
  }
  return paths.sort(compare);
}
async function proof(file){
  const st=await lstat(file);
  if(!st.isFile()||st.size>maxFile||(st.mode&0o7000)!==0||(process.platform==="win32"&&st.nlink!==1))throw new Error("standalone-payload-file-bound");
  const h=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(file)){bytes+=chunk.length;if(bytes>maxFile)throw new Error("standalone-payload-file-bound");h.update(chunk);}
  if(bytes!==st.size)throw new Error("standalone-payload-changed");
  return {bytes,sha256:h.digest("hex"),mode:st.mode&0o777};
}
async function copyChecked(source,target,row,{mode=false}={}){
  await mkdir(dirname(target),{recursive:true});
  await copyFile(source,target,constants.COPYFILE_EXCL);
  if(!same(await proof(target),row))throw new Error("standalone-payload-copy-mismatch");
  if(mode)await chmod(target,0o600|(row.mode&0o100)); // restore owner execute only in private copy
}
async function manifestRead(root){
  const path=await ordinary(root,"manifest.json"),st=await lstat(path);
  if(!st.size||st.size>maxManifest)throw new Error("standalone-payload-manifest-bound");
  const bytes=await readFile(path);
  return {manifest:JSON.parse(bytes),sha256:digest(bytes)};
}
function traceProof(trace,source,run,{requireRuntime=true,expectedPlatform="linux"}={}){
  if(trace?.scope!=="verified-next-standalone-trace-not-final-payload"||(requireRuntime&&(trace.runtimePreflight?.status!=="verified"||trace.runtimePreflight.identity!=="verified-own-child"||trace.runtimePreflight.compiledIndependentUpdate!=="denied-stable-feed"))
    ||!["linux","darwin","win32"].includes(expectedPlatform)||trace.platform!==expectedPlatform||trace.architecture!=="x64"||trace.releaseStatus!=="blocked"||trace.licenseStatus!=="unverified"||!isDeepStrictEqual(trace.source,source)
    ||source?.status!=="clean"||!commit.test(source.commitSha)||!commit.test(source.treeSha)||!sameCandidateRun(trace.candidateRun,run)
    ||!Array.isArray(trace.files)||!trace.files.length||trace.files.length>maxFiles||trace.scan?.files!==trace.files.length||trace.scan?.prohibited!==0)throw new Error("standalone-payload-trace-prerequisite");
  if(expectedPlatform==="win32")verifyWindowsPortableRows(trace.files);
  const expected=new Map();let total=0;
  for(const row of trace.files){
    if(!pathSafe(row.path)||!ordinaryProof(row)||expected.has(row.path))throw new Error("standalone-payload-trace-file-set");
    if(row.origin==="next-generated-standalone-entry"){if(row.path!=="server.js"||row.sourcePath!==null)throw new Error("standalone-payload-trace-entry");}
    else if(row.sourcePath!==row.path||!["locked-local-package-copy","next-generated-build-copy","tracked-project-source-copy"].includes(row.origin))throw new Error("standalone-payload-trace-provenance");
    expected.set(row.path,row);total+=row.bytes;
    if(total>maxBytes)throw new Error("standalone-payload-total-bound");
  }
  if(total!==trace.bytes||!expected.get("server.js")?.bytes||!expected.get(".next-desktop/BUILD_ID")?.bytes||!expected.has("package.json")||![...expected.keys()].some(p=>p.startsWith(".next-desktop/server/")))throw new Error("standalone-payload-essential-missing");
  return expected;
}
export async function stageStandalonePayload({standalone,destination,trace,source,run,expectedPlatform="linux"}){
  // Capture the exact untouched build tree before the producer launches it.
  // CI uploads only after its existing real startup probe succeeds; consumers
  // always require the verified preflight in the final bound trace receipt.
  const root=resolve(standalone),expected=traceProof(trace,source,run,{requireRuntime:false,expectedPlatform});
  if(await realpath(root)!==root)throw new Error("standalone-payload-redirected");
  const paths=await walk(root);
  if(!isDeepStrictEqual(paths,[...expected.keys()].sort(compare)))throw new Error("standalone-payload-file-set");
  await mkdir(destination);const stage=join(destination,"standalone");await mkdir(stage);
  const files=[];
  for(const path of paths){
    const original=await ordinary(root,path),actual=await proof(original),row=expected.get(path);
    if(!same(actual,row))throw new Error("standalone-payload-digest-mismatch");
    const record={...row,mode:actual.mode};
    await copyChecked(original,join(stage,path),record);
    files.push(record);
  }
  const scan=await scanPayload(stage);
  if(scan.findings.length||scan.files!==files.length)throw new Error("standalone-payload-scan");
  const manifest={schemaVersion:1,scope:"actual-independent-standalone-bytes-not-app",source,candidateRun:trace.candidateRun,platform:trace.platform,architecture:trace.architecture,
    files,bytes:trace.bytes,traceInventorySha256:traceDigest(trace),scan:{files:scan.files,prohibited:0},releaseStatus:"blocked",licenseStatus:"unverified"};
  const bytes=Buffer.from(`${JSON.stringify(manifest,null,2)}\n`);
  if(bytes.length>maxManifest)throw new Error("standalone-payload-manifest-bound");
  await writeFile(join(destination,"manifest.json"),bytes,{flag:"wx"});
  return {manifestSha256:digest(bytes),traceInventorySha256:manifest.traceInventorySha256,files:files.length,bytes:trace.bytes};
}

// Readback and copy only independently admitted paths. The actual downloaded
// directory is never modified or executed. Re-verify committed original
// tracked blobs, package identities and provenance through the clean source.
export async function prepareStandalonePayloadReadback({directory,destination,trace,source,run,lock,readCommitted=createCommittedBlobReader(source),expectedPlatform="linux"}){
  const expected=traceProof(trace,source,run,{expectedPlatform}),root=resolve(directory);
  if(await realpath(root)!==root||!isDeepStrictEqual((await readdir(root)).sort(compare),["manifest.json","standalone"]))throw new Error("standalone-payload-layout");
  const {manifest,sha256}=await manifestRead(root),binding=trace.standalonePayload;
  if(!exact(manifest,fields)||manifest.schemaVersion!==1||manifest.scope!=="actual-independent-standalone-bytes-not-app"||manifest.platform!==trace.platform||manifest.architecture!==trace.architecture
    ||manifest.releaseStatus!=="blocked"||manifest.licenseStatus!=="unverified"||!isDeepStrictEqual(manifest.source,source)||!isDeepStrictEqual(manifest.candidateRun,trace.candidateRun)
    ||!exact(binding,bindingFields)||binding.manifestSha256!==sha256||binding.traceInventorySha256!==traceDigest(trace)||manifest.traceInventorySha256!==binding.traceInventorySha256||binding.bytes!==trace.bytes||binding.files!==expected.size
    ||manifest.bytes!==trace.bytes||!Array.isArray(manifest.files)||manifest.files.length!==expected.size||!isDeepStrictEqual(manifest.scan,{files:expected.size,prohibited:0}))throw new Error("standalone-payload-binding");
  const actualRoot=await ordinary(root,"standalone",true),paths=await walk(actualRoot);
  if(!isDeepStrictEqual(paths,[...expected.keys()].sort(compare)))throw new Error("standalone-payload-file-set");
  const packages=new Map();
  for(const pkg of trace.packages||[]){
    const entry=lock?.packages?.[pkg.path];
    if(!entry||packages.has(pkg.path)||entry.version!==pkg.version||pkg.name!==(entry.name||pkg.path.split("node_modules/").at(-1)))throw new Error("standalone-payload-lock-identity");
    packages.set(pkg.path,pkg);
  }
  const longest=[...packages.keys()].sort((a,b)=>b.length-a.length),used=new Set();
  await mkdir(destination);
  for(let i=0;i<paths.length;i++){
    const path=paths[i],row=manifest.files[i],expectedRow=expected.get(path);
    if(!exact(row,["bytes","mode","origin","path","sha256","sourcePath"])||row.path!==path||!Number.isSafeInteger(row.mode)||row.mode<0||row.mode>0o777)throw new Error("standalone-payload-manifest-row");
    const {mode,...original}=row;
    if(!isDeepStrictEqual(original,expectedRow))throw new Error("standalone-payload-provenance");
    const file=await ordinary(actualRoot,path);
    if(!same(await proof(file),row))throw new Error("standalone-payload-digest-mismatch");
    if(row.origin==="tracked-project-source-copy"){
      const bytes=readCommitted(row.sourcePath);
      if(!Buffer.isBuffer(bytes)||bytes.length!==row.bytes||digest(bytes)!==row.sha256)throw new Error("standalone-payload-committed-blob");
    }else if(row.origin==="locked-local-package-copy"){
      const owner=longest.find(key=>path.startsWith(key+"/"));
      if(!owner)throw new Error("standalone-payload-lock-provenance");
      used.add(owner);
      if(path===owner+"/package.json"){
        const bytes=await readFile(file),meta=JSON.parse(bytes),locked=packages.get(owner);
        if(meta.name!==locked.name||meta.version!==locked.version)throw new Error("standalone-payload-package-manifest");
      }
    }
    await copyChecked(file,join(destination,path),{...row,mode},{mode:true});
  }
  if(used.size!==packages.size)throw new Error("standalone-payload-package-set");
  const scan=await scanPayload(destination);
  if(scan.findings.length||scan.files!==expected.size)throw new Error("standalone-payload-scan");
  return {manifestSha256:sha256,files:paths.length,bytes:trace.bytes,traceInventorySha256:binding.traceInventorySha256};
}

// Integrate only the separately byte-verified static/public artifact into the
// disposable server copy. Never overwrite a different trace file.
export async function overlayVerifiedWebAssets({directory,destination,trace,verifiedAssets}){
  const root=resolve(directory),{manifest,sha256}=await manifestRead(root);
  if(!isDeepStrictEqual(verifiedAssets?.source,trace.source)||verifiedAssets?.status!=="verified-actual-static-public-byte-readback"||verifiedAssets.partialAssetPayloadVerified!==true||verifiedAssets.payloadVerified!==false
    ||verifiedAssets.manifestSha256!==sha256||sha256!==trace.webAssets?.manifestSha256||!Array.isArray(manifest.files)||manifest.files.length!==trace.webAssets.files)throw new Error("standalone-payload-asset-binding");
  const rows=manifest.files,known=new Set();let total=0;
  if(!isDeepStrictEqual(await walk(root),["manifest.json",...rows.map(x=>x.path)].sort(compare)))throw new Error("standalone-payload-asset-file-set");
  for(const row of rows){
    if(!assetPathSafe(row.path)||known.has(row.path)||!ordinaryProof(row)||row.bytes>16*1024*1024)throw new Error("standalone-payload-asset-path");
    known.add(row.path);total+=row.bytes;
    const kind=row.path.startsWith("next-static/")?"static":row.path.startsWith("public/")?"public":null;
    if(!kind)throw new Error("standalone-payload-asset-path");
    const rel=kind==="static"?`.next-desktop/static/${row.path.slice("next-static/".length)}`:row.path;
    if(row.destination!==`resources/server/${rel}`)throw new Error("standalone-payload-asset-destination");
    const file=await ordinary(root,row.path);
    if(!same(await proof(file),row))throw new Error("standalone-payload-asset-digest");
    const target=resolve(destination,rel);
    let present;try{present=await lstat(target);}catch(error){if(error?.code!=="ENOENT")throw error;}
    if(present){if(await realpath(target)!==target||!same(await proof(target),row))throw new Error("standalone-payload-asset-collision");}
    else await copyChecked(file,target,row);
  }
  if(total!==trace.webAssets.bytes)throw new Error("standalone-payload-asset-total");
  const staticRow=rows.find(row=>row.path.startsWith("next-static/chunks/")&&row.path.endsWith(".js")&&row.bytes>0);
  const publicRow=rows.find(row=>row.path==="public/provider-icons.svg"&&row.bytes>0);
  if(!staticRow||!publicRow)throw new Error("standalone-payload-http-assets-missing");
  const encode=path=>path.split("/").map(encodeURIComponent).join("/");
  return [{kind:"static",url:"/_next/static/"+encode(staticRow.path.slice("next-static/".length)),bytes:staticRow.bytes,sha256:staticRow.sha256},
    {kind:"public",url:"/"+encode(publicRow.path.slice("public/".length)),bytes:publicRow.bytes,sha256:publicRow.sha256}];
}

// Corroborate shared lock-source bytes with the independent runtime producer
// before launching downloaded server code (compare original, not SDK rewrite).
export function corroborateStandaloneRuntimeInputs(runtime,trace,source,run){
  if(runtime?.scope!=="verified-partial-runtime-input-staging-not-app-payload"||runtime.reproductionStatus!=="verified-two-source-stages"
    ||!isDeepStrictEqual(runtime.source,source)||!sameCandidateRun(runtime.candidateRun,run)||runtime.releaseStatus!=="blocked"||runtime.licenseStatus!=="unverified")throw new Error("standalone-payload-runtime-provenance");
  const originals=new Map();let shared=0;
  for(const row of runtime.files){
    if(!pathSafe(row.sourcePath)||!ordinaryProof(row.original)||(originals.has(row.sourcePath)&&!same(originals.get(row.sourcePath),row.original)))throw new Error("standalone-payload-runtime-original-mismatch");
    originals.set(row.sourcePath,row.original);
  }
  for(const row of trace.files)if(row.origin==="locked-local-package-copy"&&originals.has(row.sourcePath)){
    if(!same(row,originals.get(row.sourcePath)))throw new Error("standalone-payload-runtime-original-mismatch");
    shared++;
  }
  if(!shared)throw new Error("standalone-payload-runtime-shared-source-missing");
  return shared;
}
export async function verifyStandalonePayloadReadback({directory,assetsDirectory,trace,source,run,lock,runtimeReceipt,verifiedAssets,verifiedNode,verifiedNative,nativeDirectory,executable,verifiedSdkPackages,sdkDirectory,verifiedNonprobeNative,nonprobeDirectory,verifiedPackagedNative,packagedDirectory,attributionDirectory,verifiedAttribution,readCommitted,npmSourceHandle}){
  let scratch;
  try{
    const tmp=await realpath(tmpdir()),relative=resolve(executable).slice(tmp.length+1);
    if(!verifiedNode||verifiedNode.actualNodeExecutableVerified!==true||verifiedNode.offlineBuiltinProbeVerified!==true||verifiedNode.trustedPinnedDistributionMatched!==true||
      !isDeepStrictEqual(verifiedNode.source,source)||!sameCandidateRun(verifiedNode.candidateRun,run)||!resolve(executable).startsWith(tmp+sep)||!/^independent-node-byte-probe-[A-Za-z0-9]+\/node$/.test(relative)
      ||await realpath(executable)!==executable||!same(await proof(executable),verifiedNode.binary))throw new Error("standalone-payload-verified-node-required");
    corroborateStandaloneRuntimeInputs(runtimeReceipt,trace,source,run);
    let ownedSources;
    try{ownedSources=proveOwnedSdkSourcePrerequisites(runtimeReceipt.files,lock);}catch{throw Error("standalone-payload-owned-sdk-source-prerequisites");}
    if(!isDeepStrictEqual(runtimeReceipt.ownedSdkSourcePrerequisites,ownedSources)||!isDeepStrictEqual(verifiedSdkPackages?.ownedSdkSourcePrerequisites,ownedSources))throw Error("standalone-payload-owned-sdk-source-prerequisites");
    let ownedDependencies;
    try{ownedDependencies=proveOwnedSdkDependencyClosure(runtimeReceipt.packages,runtimeReceipt.files,lock);}catch{throw Error("standalone-payload-owned-sdk-dependency-closure");}
    if(!isDeepStrictEqual(runtimeReceipt.ownedSdkDependencyClosure,ownedDependencies)||!isDeepStrictEqual(verifiedSdkPackages?.ownedSdkDependencyClosure,ownedDependencies))throw Error("standalone-payload-owned-sdk-dependency-closure");

    const fs=await statfs(tmp);
    if(!verifiedNative?.nativeProbeBytesVerified||!Number.isSafeInteger(verifiedNative.binary?.bytes)||Number(fs.bavail)*Number(fs.bsize)<2*(trace.bytes+trace.webAssets.bytes+verifiedNative.binary.bytes+verifiedNode.binary.bytes)+(verifiedSdkPackages?.bytes??0)+(verifiedNonprobeNative?.binary?.bytes??0)+256*1024*1024)throw new Error("standalone-payload-disk-or-native-bound");
    scratch=await mkdtemp(join(tmp,"independent-standalone-byte-readback-"));
    const assembly=join(scratch,"candidate"),runtime=join(assembly,developmentLayout.server),isolated=join(scratch,"isolated");
    await mkdir(dirname(runtime),{recursive:true});
    const actual=await prepareStandalonePayloadReadback({directory,destination:runtime,trace,source,run,lock});
    const assetChecks=await overlayVerifiedWebAssets({directory:assetsDirectory,destination:runtime,trace,verifiedAssets});
    await stageDevelopmentExecutables({directory:assembly,nativeDirectory,executable,source,run,verifiedNative,verifiedNode});
    const assemblyInput={directory:assembly,assetsDirectory,trace,source,run,verifiedAssets,verifiedNative,verifiedNode};
    const before=await verifyDevelopmentAssembly(assemblyInput);
    const executionDirectory=join(scratch,"disposable-runtime");
    const execution=await cloneDevelopmentAssembly({assemblyInput,destination:executionDirectory,before});
    const overlay=await applyRuntimePackageOverlay({assemblyInput,directory:executionDirectory,before,runtimeReceipt,verifiedSdkPackages,sdkDirectory});
    const developmentPackage=await rehearseDevelopmentPackage({assemblyInput,overlay,executionDirectory,packageDirectory:join(scratch,"development-package"),before,verifiedNonprobeNative,nonprobeDirectory});
    console.log("Independent actual development directory verified and relocated nonprobe native ACL refused; resources returned without copy");
    const {pixhResourceStage,packagedLauncher}=await rehearsePixhResources({assemblyInput,overlay,executionDirectory,before,attributionDirectory,verifiedAttribution,readCommitted,verifiedPackagedNative,packagedDirectory,npmSourceHandle});
    console.log("PIXH actual private Linux resource stage consumed by dedicated private materializer and real native/Next launch; byte boundaries verified; public packaging blocked");

    // Private source-owned rehearsal before compatible startup can generate caches.
    const ownedSdkStartup=await rehearseOwnedSdkExecutionClone({assemblyInput,overlay,directory:executionDirectory,before,sdkDirectory,ownedSources,isolated:join(scratch,"owned-sdk-isolated"),compatibleStage:pixhResourceStage,attributionDirectory,verifiedAttribution,readCommitted,npmSourceHandle,verifiedPackagedNative,packagedDirectory,compatibleManifestSha256:packagedLauncher.packageManifestSha256});
    console.log("Exact private owned SDK app state and observed source module graph admitted; clone baseline restored");
    const dynamicModules=await verifyOverlayDynamicModules({runtime:execution.runtime,nodePath:execution.nodePath,isolated:join(scratch,"module-isolated"),overlayLayoutSha256:overlay.evidence.overlayLayoutSha256});
    console.log("Independent exact SDK/runtime overlay module imports verified; starting production Next workbench");
    const probe=await runtimeProbe(execution.runtime,isolated,{executable:execution.nodePath,assetChecks,verifySessionStartup:true});
    const combinedWorkbench=await verifyCombinedWorkbench({...execution,verifiedNative,verifiedNode});
    console.log("Independent actual combined native/Next WebView returned verified closed receipt; auditing byte boundaries");
    const executionClone=await auditExecutionClone({assemblyInput,directory:executionDirectory,before,overlay});
    const sdkAfter=await verifyRuntimePackagePayload({directory:sdkDirectory,runtime:runtimeReceipt,source,run,lock});
    if(!isDeepStrictEqual(verifiedSdkPackages,sdkAfter))throw new Error("standalone-payload-runtime-package-artifact-mutation");
    // Prove exact byte boundary both before launch and after cleanup of the
    // child. A hidden mutation or extra resource file must not go unnoticed.
    if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("standalone-payload-assembly-mutation");
    if(probe.identity!=="verified-own-child"||probe.compiledIndependentUpdate!=="denied-stable-feed"||probe.servedAssets?.length!==2||probe.appSessionStartup?.status!=="verified-real-compatible-app-session-startup")throw new Error("standalone-payload-loopback-proof");
    await rm(scratch,{recursive:true,force:false});scratch=null;
    return {schemaVersion:1,status:"verified-actual-standalone-bytes-loopback-runtime",scope:"partial-Next-runtime-not-app",source,candidateRun:trace.candidateRun,platform:trace.platform,architecture:trace.architecture,
      ...actual,developmentAssembly:{...before,verifiedLoopbackStartup:true,verifiedUnchangedAfterStartup:true,combinedWorkbench,executionClone,runtimeOverlay:{...overlay.evidence,artifactUnchangedAfterExecution:true},dynamicModules,developmentPackage,packagedLauncher,pixhResourceStage},staticPublicManifestSha256:verifiedAssets.manifestSha256,nodeManifestSha256:verifiedNode.manifestSha256,nodeSha256:verifiedNode.binary.sha256,
      actualStandaloneBytesVerified:true,runtimeStartupVerified:true,identity:probe.identity,compiledIndependentUpdate:probe.compiledIndependentUpdate,servedAssets:probe.servedAssets,appSessionStartup:probe.appSessionStartup,ownedSdkSourcePrerequisites:ownedSources,ownedSdkDependencyClosure:ownedDependencies,ownedSdkStartup,
      payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  }catch(error){
    const safe=typeof error?.message==="string"&&/^(?:standalone-payload|development-assembly)-[a-z-]{1,65}$/.test(error.message)?error.message:"standalone-payload-unreadable-or-probe-failed";
    return blocked(safe);
  }finally{if(scratch)await rm(scratch,{recursive:true,force:true});}
}
