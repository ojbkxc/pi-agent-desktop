/** One disposable, fixed development candidate byte boundary. The native
 * debug/probe binary is retained as NON-executable evidence, never launched
 * here. Only the already-pinned Node executable starts the partial server. */
import { createHash } from "node:crypto";
import { constants,createReadStream } from "node:fs";
import { chmod,copyFile,lstat,mkdir,readFile,readdir,realpath,rename,rm,writeFile } from "node:fs/promises";
import { basename,dirname,join,resolve,sep } from "node:path";
import { tmpdir } from "node:os";
import { rehearseOwnedPackagedWorkbench,rehearseOwnedDirectoryMaterialization,rehearseOwnedInstalledPrompt } from "./independent-packaged-workbench.mjs";
import { rehearsePixhResourceStage,admitPixhRuntimeSource,mappedResourcePath } from "./pixh-resource-stage.mjs";
import { pixhPlatformResources } from "./pixh-resource-layout.mjs";
import { isDeepStrictEqual } from "node:util";
import { deniedProbeCommands,nonprobeCapabilities,rehearseRelocatedNonprobe } from "./independent-native-nonprobe.mjs";
import { nativeProbeFileEvidence } from "./independent-native-binary.mjs";
import { scanPayload } from "./packaged-payload.mjs";
import { sameCandidateRun } from "./independent-evidence-run.mjs";
import { runtimeProbe,classifyRuntimeProbeFailure } from "./independent-standalone-probe.mjs";
import { patchOwnedQueueSdk,PINNED_AGENT_SESSION_SHA256 } from "./fixtures/pinned-owned-queue-sdk-overlay.mjs";
import { patchOwnedNativeQueueSdk,OVERLAY_NATIVE_AGENT_SESSION_SHA256 } from "./fixtures/pinned-owned-native-queue-sdk-overlay.mjs";
import { patchOwnedNativeQueueCore,PINNED_CORE_SHA256,OVERLAY_CORE_SHA256 } from "./fixtures/pinned-owned-native-queue-core-overlay.mjs";


export const developmentLayout=Object.freeze({native:"development-only/native-probe/pi-agent-desktop",node:"resources/node/node",server:"resources/server"});
const maxFiles=50000,maxBytes=1536*1024*1024,maxFile=512*1024*1024,sha=/^[a-f0-9]{64}$/;
const forbidden=/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i;
const safe=path=>typeof path==="string"&&path.length<=4096&&path.split("/").every(p=>p&&p!=="."&&p!==".."&&!/[\\\p{Cc}]/u.test(p)&&!forbidden.test(p));
const same=(a,b)=>a&&b&&a.bytes===b.bytes&&a.sha256===b.sha256&&sha.test(a.sha256)&&Number.isSafeInteger(a.bytes)&&a.bytes>=0&&a.bytes<=maxFile;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const compare=(a,b)=>a<b?-1:a>b?1:0;

async function fileProof(path){
  if(await realpath(path)!==path)throw new Error("development-assembly-redirected-file");
  const st=await lstat(path);
  if(!st.isFile()||st.nlink!==1||st.size>maxFile||(st.mode&0o7000)!==0)throw new Error("development-assembly-file-bound");
  const h=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;if(bytes>maxFile)throw new Error("development-assembly-file-bound");h.update(chunk);}
  if(bytes!==st.size)throw new Error("development-assembly-file-changed");
  return {bytes,sha256:h.digest("hex"),mode:st.mode&0o777};
}
async function walk(root,rel=""){
  const dir=rel?resolve(root,rel):root;
  if(await realpath(dir)!==dir)throw new Error("development-assembly-redirected-dir");
  const paths=[];
  for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>compare(a.name,b.name))){
    const path=rel?`${rel}/${entry.name}`:entry.name;
    if(!safe(path)||entry.isSymbolicLink())throw new Error("development-assembly-unsafe-path");
    if(entry.isDirectory())paths.push(...await walk(root,path));
    else if(entry.isFile())paths.push(path);
    else throw new Error("development-assembly-nonordinary");
    if(paths.length>maxFiles)throw new Error("development-assembly-file-count");
  }
  return paths.sort(compare);
}
function validateProofs({source,run,verifiedNative,verifiedNode}){
  if(!isDeepStrictEqual(verifiedNative?.source,source)||!sameCandidateRun(verifiedNative.candidateRun,run)||verifiedNative.nativeProbeBytesVerified!==true
    ||verifiedNative.previousRealWebViewProbeVerified!==true||verifiedNative.nativeExecutionInAssembly!==false||verifiedNative.identifier!=="com.ojbkxc.pi-agent-independent-dev"
    ||verifiedNative.packagedPayloadVerified!==false||verifiedNative.signedVerified!==false||verifiedNative.releaseStatus!=="blocked"||verifiedNative.licenseStatus!=="unverified"
    ||!isDeepStrictEqual(verifiedNode?.source,source)||!sameCandidateRun(verifiedNode.candidateRun,run)||verifiedNode.actualNodeExecutableVerified!==true
    ||verifiedNode.trustedPinnedDistributionMatched!==true||verifiedNode.offlineBuiltinProbeVerified!==true||verifiedNode.payloadVerified!==false||verifiedNode.releaseStatus!=="blocked"
    ||!same(verifiedNode.binary,verifiedNode.binary)||!same(verifiedNative.binary,verifiedNative.binary))throw new Error("development-assembly-proof-prerequisite");
}
export async function stageDevelopmentExecutables({directory,nativeDirectory,executable,source,run,verifiedNative,verifiedNode}){
  validateProofs({source,run,verifiedNative,verifiedNode});
  const root=resolve(directory),native=join(resolve(nativeDirectory),"native-dev-shell");
  if(await realpath(root)!==root||process.platform!=="linux"||!same(await nativeProbeFileEvidence(native),verifiedNative.binary)||!same(await fileProof(executable),verifiedNode.binary))throw new Error("development-assembly-executable-source");
  const nodePath=join(root,developmentLayout.node),nativePath=join(root,developmentLayout.native);
  for(const [original,target,expected,mode] of [[native,nativePath,verifiedNative.binary,0o600],[executable,nodePath,verifiedNode.binary,0o700]]){
    await mkdir(dirname(target),{recursive:true});
    // No existing binary is overwritten. In this layout the synthetic native
    // probe's mode deliberately denies execution; not a real desktop package.
    await copyFile(original,target,constants.COPYFILE_EXCL);
    await chmod(target,mode);
    const value=await fileProof(target);
    if(!same(value,expected)||value.mode!==mode)throw new Error("development-assembly-executable-copy");
  }
  return {nodePath,nativePath};
}
// Independently recompute the exact assembled file set and digest, including
// executable modes and actual overlapping traced/static/public asset bytes.
export async function verifyDevelopmentAssembly({directory,assetsDirectory,trace,source,run,verifiedAssets,verifiedNative,verifiedNode}){
  validateProofs({source,run,verifiedNative,verifiedNode});
  const root=resolve(directory),assetManifest=join(resolve(assetsDirectory),"manifest.json");
  if(await realpath(root)!==root||await realpath(assetManifest)!==assetManifest||!isDeepStrictEqual(trace.source,source)||!sameCandidateRun(trace.candidateRun,run)
    ||!isDeepStrictEqual(verifiedAssets?.source,source)||verifiedAssets.partialAssetPayloadVerified!==true||verifiedAssets.manifestSha256!==trace.webAssets?.manifestSha256)throw new Error("development-assembly-asset-prerequisite");
  const info=await lstat(assetManifest);
  if(!info.isFile()||info.size<1||info.size>32*1024*1024)throw new Error("development-assembly-asset-manifest");
  const bytes=await readFile(assetManifest),manifest=JSON.parse(bytes);
  if(digest(bytes)!==verifiedAssets.manifestSha256||!Array.isArray(manifest.files)||manifest.files.length!==trace.webAssets.files)throw new Error("development-assembly-asset-binding");
  const expected=new Map();
  const add=(path,row,component)=>{
    if(!safe(path)||!same(row,row))throw new Error("development-assembly-admission");
    const old=expected.get(path);
    if(old&&!same(old,row))throw new Error("development-assembly-collision");
    if(old)old.components.push(component);
    else expected.set(path,{path,bytes:row.bytes,sha256:row.sha256,components:[component]});
  };
  for(const row of trace.files)add(`${developmentLayout.server}/${row.path}`,row,"standalone");
  for(const row of manifest.files){
    if(!row.destination?.startsWith("resources/server/.next-desktop/static/")&&!row.destination?.startsWith("resources/server/public/"))throw new Error("development-assembly-asset-target");
    add(row.destination,row,"static-public");
  }
  add(developmentLayout.native,verifiedNative.binary,"native-probe");
  add(developmentLayout.node,verifiedNode.binary,"node");
  const paths=await walk(root);
  if(!isDeepStrictEqual(paths,[...expected.keys()].sort(compare)))throw new Error("development-assembly-file-set");
  const files=[];let total=0;
  for(const path of paths){
    const row=expected.get(path),actual=await fileProof(join(root,path));total+=actual.bytes;
    if(total>maxBytes||!same(actual,row)||(path===developmentLayout.native&&actual.mode!==0o600)||(path===developmentLayout.node&&actual.mode!==0o700))throw new Error("development-assembly-byte-or-mode-mismatch");
    files.push({...row,mode:actual.mode});
  }
  return {schemaVersion:1,status:"verified-partial-development-assembly-byte-boundary",scope:"not-desktop-app-or-installer",source,readbackRun:run,identifier:verifiedNative.identifier,
    layout:developmentLayout,files:files.length,bytes:total,layoutInventorySha256:digest(Buffer.from(JSON.stringify(files))),
    nativeProbeSha256:verifiedNative.binary.sha256,nodeSha256:verifiedNode.binary.sha256,standaloneManifestSha256:trace.standalonePayload.manifestSha256,
    staticPublicManifestSha256:verifiedAssets.manifestSha256,nativeExecutionInAssembly:false,nativeProbeNonExecutable:true,nodeOwnerExecutable:true,payloadVerified:false,installerVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
}

// Runtime execution is a separate disposable copy, not the admitted candidate.
// COPYFILE_FICLONE may optimize the storage, but inode identity must differ
// and both trees must pass the independently computed exact byte/mode proof.
export async function cloneDevelopmentAssembly({assemblyInput,destination,before}){
  const source=resolve(assemblyInput.directory),target=resolve(destination);
  if(source===target||target.startsWith(source+sep)||source.startsWith(target+sep)||await realpath(dirname(target))!==dirname(target))throw new Error("development-assembly-execution-clone-scope");
  if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("development-assembly-source-before-clone");
  await mkdir(target,{mode:0o700});
  const paths=await walk(source);
  for(let i=0;i<paths.length;i+=16)await Promise.all(paths.slice(i,i+16).map(async path=>{
    const src=join(source,path),dst=join(target,path),initial=await lstat(src);
    await mkdir(dirname(dst),{recursive:true,mode:0o700});
    await copyFile(src,dst,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
    await chmod(dst,initial.mode&0o777);
    const copied=await lstat(dst);
    if(copied.nlink!==1||(copied.dev===initial.dev&&copied.ino===initial.ino))throw new Error("development-assembly-execution-clone-alias");
  }));
  if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly({...assemblyInput,directory:target})))throw new Error("development-assembly-execution-clone-mismatch");
  return {nodePath:join(target,developmentLayout.node),nativePath:join(target,developmentLayout.native),runtime:join(target,developmentLayout.server)};
}
const outputKind=path=>path.startsWith("resources/server/.next-desktop/cache/")?"next-cache"
  :path.startsWith("resources/server/node_modules/.cache/")?"dependency-cache"
  :path.startsWith("resources/server/")?"other-isolated-server-output":"outside-server";
const pathSignature=path=>({category:outputKind(path),pathSha256:digest(Buffer.from(path))});
function reportPathDifferences(missing,added,changed){
  // No path text, process output or file content is emitted. The stable
  // category and path digest allow comparison across retries.
  console.error(JSON.stringify({phase:"execution-clone-path-audit",missing:missing.length,added:added.length,changed:changed.length,
    missingPaths:missing.slice(0,8).map(pathSignature),addedPaths:added.slice(0,8).map(pathSignature),changedPaths:changed.slice(0,8).map(pathSignature)}));
}
// Only the immutable original counts as admitted payload. The private runtime
// copy may generate ordinary bounded server output, but all existing admitted
// bytes/modes must still match. Every newly generated file is inventoried and
// scanned, not silently filtered from the actual packaged proof; no output is
// selected or copied back into the candidate.
export async function auditExecutionClone({assemblyInput,directory,before,overlay}){
  const source=resolve(assemblyInput.directory),target=resolve(directory);
  if(source===target||target.startsWith(source+sep)||source.startsWith(target+sep))throw new Error("development-assembly-execution-clone-scope");
  if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("development-assembly-immutable-source-mutation");
  const issued=overlay?issuedOverlays.get(overlay):null;
  if(overlay&&(!issued||issued.directory!==target||issued.evidence.baseLayoutSha256!==before.layoutInventorySha256))throw new Error("development-assembly-overlay-proof-invalid");
  const expected=issued?.expected??new Map();
  if(!issued){
    const paths=await walk(source);
    for(let i=0;i<paths.length;i+=16)await Promise.all(paths.slice(i,i+16).map(async path=>expected.set(path,await fileProof(join(source,path)))));
  }
  return auditOwnedExecutionFiles({target,expected,layoutSha256:issued?.evidence.overlayLayoutSha256??before.layoutInventorySha256});
}
async function auditOwnedExecutionFiles({target,expected,layoutSha256}){
  const originalPaths=[...expected.keys()].sort(compare),executionPaths=await walk(target),originalSet=new Set(originalPaths),executionSet=new Set(executionPaths);
  const missing=originalPaths.filter(path=>!executionSet.has(path)),added=executionPaths.filter(path=>!originalSet.has(path)),changed=[];
  for(let i=0;i<originalPaths.length;i+=16){
    const batch=originalPaths.slice(i,i+16).filter(path=>executionSet.has(path));
    const matches=await Promise.all(batch.map(async path=>isDeepStrictEqual(expected.get(path),await fileProof(join(target,path)))));
    for(let j=0;j<batch.length;j++)if(!matches[j])changed.push(batch[j]);
  }
  if(missing.length||changed.length||added.some(path=>outputKind(path)==="outside-server")||added.length>2048){
    reportPathDifferences(missing,added,changed);
    throw new Error("development-assembly-execution-clone-mutation");
  }
  // Cache/output must not introduce new externally served static/public files
  // or new executable-mode material. All eligible outputs remain ephemeral.
  let addedBytes=0;const output=[];
  for(const path of added){
    const actual=await fileProof(join(target,path));
    if((actual.mode&0o111)!==0||path.startsWith("resources/server/.next-desktop/static/")||path.startsWith("resources/server/public/")){
      reportPathDifferences(missing,added,[path]);
      throw new Error("development-assembly-execution-clone-unexpected-output");
    }
    addedBytes+=actual.bytes;
    if(addedBytes>128*1024*1024)throw new Error("development-assembly-execution-clone-output-bound");
    output.push({...pathSignature(path),...actual});
  }
  // The existing admitted files are already independently proved unchanged;
  // scan exactly the newly generated paths (including traversal ancestors),
  // not unrelated embedded parser literals in the unchanged native probe.
  const admittedOutput=new Set();
  for(const path of added){
    let current=path;
    while(current!=="."){admittedOutput.add(current);current=dirname(current);}
  }
  const scan=await scanPayload(target,{readFile:async path=>{
    // The exact owned output remains ordinary and within its proven size
    // when inspected; only then is it handed to the existing scanner.
    const relative=path.slice(target.length+1),row=output.find(x=>x.pathSha256===digest(Buffer.from(relative)));
    if(!row||!isDeepStrictEqual(await fileProof(path),{bytes:row.bytes,sha256:row.sha256,mode:row.mode}))throw new Error("development-assembly-execution-clone-output-changed");
    const bytes=await readFile(path);
    if(bytes.length!==row.bytes||digest(bytes)!==row.sha256)throw new Error("development-assembly-execution-clone-output-changed");
    return bytes;
  },readdir:async(dir,options)=>{
    const prefix=dir===target?"":dir.slice(target.length+1)+"/";
    return (await readdir(dir,options)).filter(entry=>admittedOutput.has(prefix+entry.name));
  }});
  if(scan.findings.length||scan.files!==added.length)throw new Error("development-assembly-execution-clone-prohibited-output");
  if(added.length)reportPathDifferences(missing,added,changed);
  return {schemaVersion:1,scope:"disposable-execution-copy-not-admitted-payload",preLaunchLayoutSha256:layoutSha256,
    admittedSourceUnchanged:true,admittedExecutionFilesUnchanged:true,generatedFiles:output.length,generatedBytes:addedBytes,
    outputInventorySha256:digest(Buffer.from(JSON.stringify(output))),categories:Object.fromEntries(["next-cache","dependency-cache","other-isolated-server-output"].map(category=>[category,output.filter(row=>row.category===category).length])),
    prohibitedContentFindings:0,generatedOutputAdmittedAsPayload:false};
}

const issuedOverlays=new WeakMap();
const sdkManifest="resources/server/node_modules/@earendil-works/pi-coding-agent/package.json";
const sdkSource="node_modules/@earendil-works/pi-coding-agent/package.json";
const modulePrefix="resources/server/node_modules/";
// Deterministic union over a private execution clone: only identical bytes
// deduplicate, only the separately proven original SDK manifest may be replaced.
// The immutable source layout and downloaded artifacts are never written.
export async function applyRuntimePackageOverlay({assemblyInput,directory,before,runtimeReceipt,verifiedSdkPackages,sdkDirectory}){
  const source=resolve(assemblyInput.directory),target=resolve(directory),artifact=resolve(sdkDirectory);
  if(source===target||target.startsWith(source+sep)||source.startsWith(target+sep)||artifact===target||artifact.startsWith(target+sep)||target.startsWith(artifact+sep)||
    !isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput))||!isDeepStrictEqual(before,await verifyDevelopmentAssembly({...assemblyInput,directory:target})))throw new Error("development-assembly-overlay-scope");
  if(verifiedSdkPackages?.status!=="verified-actual-sdk-runtime-package-byte-readback"||verifiedSdkPackages.exactSdkRewriteVerified!==true||
    verifiedSdkPackages.originalSdkManifestVerified!==true||verifiedSdkPackages.mergedIntoExecutableAssembly!==false||
    !isDeepStrictEqual(verifiedSdkPackages.source,assemblyInput.source)||!isDeepStrictEqual(verifiedSdkPackages.candidateRun,runtimeReceipt.candidateRun)||
    verifiedSdkPackages.manifestSha256!==runtimeReceipt.sdkPackagePayload?.manifestSha256||
    verifiedSdkPackages.inventorySha256!==runtimeReceipt.sdkPackagePayload?.inventorySha256||
    await realpath(artifact)!==artifact|| (await fileProof(join(artifact,"manifest.json"))).sha256!==verifiedSdkPackages.manifestSha256)throw new Error("development-assembly-overlay-proof-invalid");
  const packageRows=runtimeReceipt.files.filter(row=>row.path!=="resources/node/node").sort((a,b)=>compare(a.path,b.path));
  if(packageRows.length!==verifiedSdkPackages.files||packageRows.reduce((n,row)=>n+row.staged.bytes,0)!==verifiedSdkPackages.bytes||
    digest(Buffer.from(JSON.stringify(packageRows)))!==verifiedSdkPackages.inventorySha256)throw new Error("development-assembly-overlay-inventory");
  const expected=new Map(),basePaths=await walk(source);
  for(let i=0;i<basePaths.length;i+=16)await Promise.all(basePaths.slice(i,i+16).map(async path=>expected.set(path,await fileProof(join(source,path)))));
  const plan=[];let added=0,deduplicated=0,rewritten=0;
  const seen=new Set(),plannedFiles=new Set([...basePaths,...packageRows.map(row=>row.path)]);
  for(const row of packageRows){
    if(!safe(row.path)||!row.path.startsWith(modulePrefix)||seen.has(row.path)||!same(row.staged,row.staged))throw new Error("development-assembly-overlay-path");
    seen.add(row.path);
    for(let parent=dirname(row.path);parent!==".";parent=dirname(parent))if(plannedFiles.has(parent))throw new Error("development-assembly-overlay-file-directory-conflict");
    const old=expected.get(row.path),actual=await fileProof(join(artifact,"payload",row.path));
    if(!same(actual,row.staged))throw new Error("development-assembly-overlay-artifact-mismatch");
    if(old&&same(old,row.staged)){deduplicated++;continue;}
    if(old){
      if(row.path!==sdkManifest||row.sourcePath!==sdkSource||row.transform!=="sdk-bundle-entry-rewrite"||!same(old,row.original)){
        console.error(JSON.stringify({phase:"runtime-overlay-conflict",pathSha256:digest(Buffer.from(row.path)),sameOriginal:same(old,row.original),declaredTransform:row.transform==="sdk-bundle-entry-rewrite"}));
        throw new Error("development-assembly-runtime-overlay-conflict");
      }
      rewritten++;
    }else added++;
    const mode=old?.mode??0o600;
    if((mode&0o111)!==0&&row.path===sdkManifest)throw new Error("development-assembly-overlay-manifest-mode");
    expected.set(row.path,{bytes:row.staged.bytes,sha256:row.staged.sha256,mode});
    plan.push({row,replace:!!old,mode});
  }
  const paths=[...expected.keys()].sort(compare),total=[...expected.values()].reduce((n,row)=>n+row.bytes,0);
  const pathSet=new Set(paths);
  for(const path of paths)for(let parent=dirname(path);parent!==".";parent=dirname(parent))if(pathSet.has(parent))throw new Error("development-assembly-overlay-file-directory-conflict");
  if(paths.length>maxFiles||total>maxBytes||rewritten>1||added+rewritten+deduplicated!==packageRows.length)throw new Error("development-assembly-overlay-bound");
  // Execute only after the entire plan has been validated.
  for(const {row,replace,mode} of plan){
    const src=join(artifact,"payload",row.path),dst=join(target,row.path),tmp=replace?dst+".verified-overlay-tmp":dst;
    await mkdir(dirname(dst),{recursive:true,mode:0o700});
    if(await realpath(dirname(dst))!==dirname(dst))throw new Error("development-assembly-overlay-redirected");
    await copyFile(src,tmp,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
    await chmod(tmp,mode);
    if(replace)await rename(tmp,dst);
  }
  if(!isDeepStrictEqual(await walk(target),paths))throw new Error("development-assembly-overlay-file-set");
  for(let i=0;i<paths.length;i+=16)await Promise.all(paths.slice(i,i+16).map(async path=>{
    if(!isDeepStrictEqual(await fileProof(join(target,path)),expected.get(path)))throw new Error("development-assembly-overlay-byte-mismatch");
  }));
  if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("development-assembly-immutable-source-mutation");
  const evidence={schemaVersion:1,status:"verified-runtime-package-overlay-before-execution",baseLayoutSha256:before.layoutInventorySha256,
    runtimePackageManifestSha256:verifiedSdkPackages.manifestSha256,runtimePackageInventorySha256:verifiedSdkPackages.inventorySha256,
    overlayLayoutSha256:digest(Buffer.from(JSON.stringify(paths.map(path=>({path,...expected.get(path)}))))),files:paths.length,bytes:total,
    added,deduplicated,rewritten,unknownConflicts:0,baseUnchanged:true,packagedPayloadVerified:false,releaseStatus:"blocked"};
  const overlay=Object.freeze({evidence:Object.freeze(evidence)});issuedOverlays.set(overlay,{directory:target,expected,evidence});return overlay;
}

// A distribution-shaped development directory rehearsal, not an installer.
// Move the already admitted disposable resource tree instead of duplicating
// hundreds of MiB. The immutable source and downloaded artifacts stay separate.
// The debug probe binary remains in its private execution clone and is never
// admitted into this development package.
const issuedPackages=new WeakMap();
export const developmentPackageLayout=Object.freeze({native:"bin/pi-agent-independent-dev",node:"resources/node/node",server:"resources/server",manifest:"manifest.json"});
async function verifyExactRows(root,expected,manifest){
  const paths=[...expected.keys()].sort(compare);
  if(!isDeepStrictEqual(await walk(root),manifest?[...paths,developmentPackageLayout.manifest].sort(compare):paths))throw new Error("development-assembly-package-file-set");
  for(let i=0;i<paths.length;i+=16)await Promise.all(paths.slice(i,i+16).map(async path=>{
    if(!isDeepStrictEqual(await fileProof(join(root,path)),expected.get(path)))throw new Error("development-assembly-package-byte-mismatch");
  }));
  if(manifest){
    const actual=await fileProof(join(root,developmentPackageLayout.manifest));
    if(actual.mode!==0o600||actual.bytes!==manifest.length||actual.sha256!==digest(manifest))throw new Error("development-assembly-package-manifest");
  }
}
// One coherent source graph, activated only in the exact disposable candidate.
// All admitted original bytes are verified before and after; generated outputs
// are separately audited and removed from that temporary clone, never published.
export function buildOwnedSdkExecutionTransform(originalSession,originalCore,originalManifest){
  if(!Buffer.isBuffer(originalSession)||!Buffer.isBuffer(originalCore)||!Buffer.isBuffer(originalManifest)||
    originalManifest.length>512*1024||digest(originalManifest)!=="ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f")throw Error("development-assembly-owned-sdk-manifest");
  const session=Buffer.from(patchOwnedNativeQueueSdk(patchOwnedQueueSdk(originalSession.toString("utf8")))),core=Buffer.from(patchOwnedNativeQueueCore(originalCore.toString("utf8")));
  if(digest(session)!==OVERLAY_NATIVE_AGENT_SESSION_SHA256||digest(core)!==OVERLAY_CORE_SHA256)throw Error("development-assembly-owned-sdk-transform");
  return [Buffer.from(originalManifest),session,core];
}
const ownedTransformPaths=Object.freeze([sdkManifest,modulePrefix+"@earendil-works/pi-coding-agent/dist/core/agent-session.js",modulePrefix+"@earendil-works/pi-agent-core/dist/agent.js"]);
const ownedBeforePins=Object.freeze(["016810de9087074b501a5b843ba13920e1cf966633672095d136944a26b100f5",PINNED_AGENT_SESSION_SHA256,PINNED_CORE_SHA256]);
const ownedAfterPins=Object.freeze(["ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f",OVERLAY_NATIVE_AGENT_SESSION_SHA256,OVERLAY_CORE_SHA256]);
const layoutInventory=map=>digest(Buffer.from(JSON.stringify([...map.keys()].sort(compare).map(path=>({path,...map.get(path)})))));
/** Deterministic private staging *plan*, not an execution/staging capability.
 * It cannot issue an overlay token, copy bytes, activate a runtime or admit a
 * package. The actual clone still owns artifact/source/run and physical audits.
 */
export function deriveOwnedInstalledLayout(baseRows,baseEvidence,originals,replacement){
  const fail=()=>{throw Error("development-assembly-owned-layout-plan");};
  if(!(baseRows instanceof Map)||baseRows.size<3||baseRows.size>maxFiles||
      !Array.isArray(originals)||originals.length!==3||!Array.isArray(replacement)||replacement.length!==3||
      baseEvidence?.files!==baseRows.size||!sha.test(baseEvidence?.overlayLayoutSha256??""))fail();
  const expected=new Map();let baseBytes=0;
  for(const [path,row] of baseRows){
    if(!safe(path)||!row||!isDeepStrictEqual(Object.keys(row).sort(),["bytes","mode","sha256"])||!same(row,row)||!Number.isSafeInteger(row.mode)||row.mode<0||row.mode>0o777)fail();
    baseBytes+=row.bytes;if(baseBytes>maxBytes)fail();expected.set(path,Object.freeze({bytes:row.bytes,sha256:row.sha256,mode:row.mode}));
  }
  if(baseBytes!==baseEvidence.bytes||layoutInventory(expected)!==baseEvidence.overlayLayoutSha256)fail();
  const changed=ownedTransformPaths.map((path,i)=>{
    const before=expected.get(path),from=originals[i],to=replacement[i];
    if(!before||!Buffer.isBuffer(from)||!Buffer.isBuffer(to)||!from.length||!to.length||from.length>maxFile||to.length>maxFile||
        before.bytes!==from.length||before.sha256!==ownedBeforePins[i]||digest(from)!==before.sha256||digest(to)!==ownedAfterPins[i])fail();
    const owned=Object.freeze({bytes:to.length,sha256:ownedAfterPins[i],mode:before.mode});expected.set(path,owned);
    return Object.freeze({path,before,owned});
  });
  const ownedBytes=baseBytes+changed.reduce((n,row)=>n+row.owned.bytes-row.before.bytes,0),ownedLayoutSha256=layoutInventory(expected);
  if(ownedBytes>maxBytes||ownedBytes<1||ownedLayoutSha256===baseEvidence.overlayLayoutSha256)fail();
  const rows=Object.freeze([...expected.keys()].sort(compare).map(path=>Object.freeze({path,...expected.get(path)})));
  return Object.freeze({schemaVersion:1,scope:"private-owned-layout-plan-not-authority",baseLayoutSha256:baseEvidence.overlayLayoutSha256,ownedLayoutSha256,
    files:rows.length,baseBytes,ownedBytes,changed:Object.freeze(changed),rows,productionExecutionAuthorized:false});
}
/** Reconstruct the private resource-stage delta from the *complete* admitted
 * compatible overlay, including its non-executable native proof row omitted
 * by resource staging. Pure receipt accounting only: no live stage handle,
 * filesystem access, installation, native launch or execution authorization.
 */
export function deriveOwnedResourceStageInventory({compatibleStage,overlayEvidence,verifiedNative,plan}){
  const fail=()=>{throw Error("development-assembly-owned-stage-plan");};
  const s=compatibleStage,base=overlayEvidence,native=verifiedNative;
  const maxStageRows=60000,maxStageBytes=maxBytes+64*1024*1024;
  if(s?.schemaVersion!==1||s.status!=="verified-actual-pixh-private-resource-stage"||s.scope!=="linux-x64-resources-and-macos-plist-only-not-installer"||
      !native?.nativeProbeBytesVerified||!same(native.binary,native.binary)||!isDeepStrictEqual(native.source,s.source)||!sameCandidateRun(native.candidateRun,s.readbackRun)||
      !base||base.overlayLayoutSha256!==s.overlayLayoutSha256||!sha.test(base.overlayLayoutSha256)||
      !Array.isArray(s.inventory)||s.inventory.length!==s.resourceFiles||s.inventory.length>maxStageRows||
      plan?.schemaVersion!==1||plan.scope!=="private-owned-layout-plan-not-authority"||plan.productionExecutionAuthorized!==false||
      plan.baseLayoutSha256!==base.overlayLayoutSha256||plan.baseBytes!==base.bytes||plan.files!==base.files||!Array.isArray(plan.rows)||
      plan.rows.length!==base.files||!Array.isArray(plan.changed)||plan.changed.length!==3)fail();
  const previousBytes=Buffer.from(JSON.stringify(s.inventory)+"\n");
  if(previousBytes.length>32*1024*1024||previousBytes.length!==s.resourceInventoryBytes||digest(previousBytes)!==s.resourceInventorySha256)fail();
  const linux=pixhPlatformResources("linux"),rows=new Map(),destinations=new Set();let previous="",resourceBytes=0,runtimeBytes=0,npmBytes=0;
  for(const row of s.inventory){
    if(!row||!isDeepStrictEqual(Object.keys(row).sort(),["bytes","category","destinationPath","sha256","sourceMode","sourcePath","stagePath","stagedMode"])||
        !safe(row.sourcePath)||!safe(row.destinationPath)||!safe(row.stagePath)||row.stagePath<=previous||destinations.has(row.destinationPath)||
        row.stagePath!==mappedResourcePath(row.destinationPath,linux)||!same(row,row)||!Number.isSafeInteger(row.sourceMode)||row.sourceMode<0||row.sourceMode>0o777||(row.sourceMode&0o7022)!==0||row.stagedMode!==0o600)fail();
    previous=row.stagePath;destinations.add(row.destinationPath);resourceBytes+=row.bytes;if(resourceBytes>maxStageBytes)fail();
    if(row.category==="verified-runtime"){
      if(row.sourcePath!==row.destinationPath||!(row.destinationPath.startsWith("resources/server/")||row.destinationPath===developmentLayout.node))fail();
      rows.set(row.destinationPath,{bytes:row.bytes,sha256:row.sha256,mode:row.sourceMode});runtimeBytes+=row.bytes;
    }else if(row.category==="verified-npm-runtime"){
      if(row.sourcePath!==row.destinationPath||!row.destinationPath.startsWith("resources/node/node_modules/npm/"))fail();npmBytes+=row.bytes;
    }else if(row.category==="verified-attribution"){
      if(!row.sourcePath.startsWith("attribution/")||!row.destinationPath.startsWith("resources/notices/"))fail();
    }else fail();
  }
  if(runtimeBytes+npmBytes>maxBytes||resourceBytes!==s.resourceBytes||runtimeBytes!==s.runtimeBytes||rows.size!==s.runtimeFiles||!rows.has(developmentLayout.node)||!rows.has(developmentLayout.server+"/server.js")||
      rows.get(developmentLayout.node).mode!==0o700||rows.get(developmentLayout.node).sha256!==s.actualNodeSha256)fail();
  rows.set(developmentLayout.native,{bytes:native.binary.bytes,sha256:native.binary.sha256,mode:0o600});
  if(rows.size!==base.files||runtimeBytes+native.binary.bytes!==base.bytes||base.bytes>maxBytes||layoutInventory(rows)!==base.overlayLayoutSha256)fail();
  const replacements=new Map();
  for(let i=0;i<3;i++){
    const change=plan.changed[i],path=ownedTransformPaths[i],before=rows.get(path),owned=change?.owned;
    if(change?.path!==path||!before||!isDeepStrictEqual(change.before,before)||before.sha256!==ownedBeforePins[i]||
        !owned||!isDeepStrictEqual(Object.keys(owned).sort(),["bytes","mode","sha256"])||!same(owned,owned)||owned.bytes<1||owned.mode!==before.mode||owned.sha256!==ownedAfterPins[i])fail();
    rows.set(path,{bytes:owned.bytes,sha256:owned.sha256,mode:owned.mode});replacements.set(path,owned);
  }
  const finalRows=[...rows.keys()].sort(compare).map(path=>({path,...rows.get(path)})),ownedBytes=finalRows.reduce((n,row)=>n+row.bytes,0);
  if(!isDeepStrictEqual(plan.rows,finalRows)||ownedBytes!==plan.ownedBytes||ownedBytes>maxBytes||layoutInventory(rows)!==plan.ownedLayoutSha256||plan.ownedLayoutSha256===base.overlayLayoutSha256)fail();
  const inventory=Object.freeze(s.inventory.map(row=>{const owned=replacements.get(row.destinationPath);return Object.freeze(owned?{...row,bytes:owned.bytes,sha256:owned.sha256}:{...row});}));
  const bytes=Buffer.from(JSON.stringify(inventory)+"\n"),delta=ownedBytes-base.bytes;
  if(bytes.length>32*1024*1024||resourceBytes+delta>maxStageBytes||runtimeBytes+npmBytes+delta>maxBytes)fail();
  return Object.freeze({schemaVersion:1,scope:"private-owned-resource-stage-plan-not-authority",source:Object.freeze({...s.source}),readbackRun:Object.freeze({...s.readbackRun}),
    baseLayoutSha256:base.overlayLayoutSha256,overlayLayoutSha256:plan.ownedLayoutSha256,baseResourceInventorySha256:s.resourceInventorySha256,
    resourceInventorySha256:digest(bytes),resourceInventoryBytes:bytes.length,inventory,resourceFiles:inventory.length,resourceBytes:s.resourceBytes+delta,
    runtimeFiles:s.runtimeFiles,runtimeBytes:s.runtimeBytes+delta,productionExecutionAuthorized:false});
}
/** Compare actual measured stage inventory fields, never manufacture a
 * physical readback receipt. Callers must still establish live stage custody. */
export function verifyOwnedResourceStageInventory(args,measured){
  try{
    const expected=deriveOwnedResourceStageInventory(args);
    return ["source","readbackRun","overlayLayoutSha256","resourceInventorySha256","resourceInventoryBytes","inventory","resourceFiles","resourceBytes","runtimeFiles","runtimeBytes"]
      .every(key=>isDeepStrictEqual(measured?.[key],expected[key]));
  }catch{return false;}
}
/** Reconstruct from the compatible receipt, not from a second asserted
 * full owned row list. This function cannot issue a materializer capability. */
export function reconstructOwnedStagePlan({compatibleStage,overlayEvidence,verifiedNative,owned}){
  if(!Array.isArray(compatibleStage?.inventory)||compatibleStage.inventory.length>60000||!Array.isArray(owned?.changed)||owned.changed.length!==3)throw Error("development-assembly-owned-stage-plan");
  const rows=new Map(compatibleStage.inventory.filter(row=>row.category==="verified-runtime").map(row=>[row.destinationPath,{bytes:row.bytes,sha256:row.sha256,mode:row.sourceMode}]));
  rows.set(developmentLayout.native,{bytes:verifiedNative.binary.bytes,sha256:verifiedNative.binary.sha256,mode:0o600});
  for(const change of owned.changed)rows.set(change.path,change.owned);
  const finalRows=[...rows.keys()].sort(compare).map(path=>({path,...rows.get(path)})),ownedBytes=finalRows.reduce((n,row)=>n+row.bytes,0);
  return {schemaVersion:1,scope:"private-owned-layout-plan-not-authority",baseLayoutSha256:overlayEvidence.overlayLayoutSha256,ownedLayoutSha256:owned.ownedLayoutSha256,
    files:finalRows.length,baseBytes:overlayEvidence.bytes,ownedBytes,rows:finalRows,changed:owned.changed,productionExecutionAuthorized:false};
}
export function verifyOwnedResourceStageReceipt({compatibleStage,overlayEvidence,verifiedNative,owned}){
  try{
    const receipt=owned.ownedResourceStage,physical=receipt?.physicalStage,prompt=owned.ownedPromptExecution;
    if(receipt?.schemaVersion!==1||receipt.status!=="verified-actual-private-owned-resource-stage"||receipt.scope!=="owned-layout-physical-resources-not-installed"||
        receipt.baseLayoutSha256!==overlayEvidence.overlayLayoutSha256||receipt.ownedLayoutSha256!==owned.ownedLayoutSha256||
        receipt.promptTranscriptSha256!==prompt?.appPrompt?.transcriptSha256||receipt.promptTranscriptSha256!==prompt?.coldReadback?.transcriptSha256||
        !sha.test(receipt.promptTranscriptSha256)||receipt.actualLiveStageVerified!==true||receipt.stagedAfterColdReadback!==true||receipt.productionExecutionAuthorized!==false||receipt.materializerInvoked!==!!owned.ownedDirectoryMaterialization||
        !physical||physical.temporaryStageRemoved!==true||physical.exactStageReadbackVerified!==true||physical.immutableSourceUnchanged!==true)return false;
    const changedKeys=new Set(["overlayLayoutSha256","resourceInventorySha256","resourceInventoryBytes","inventory","resourceBytes","runtimeBytes"]);
    if(!isDeepStrictEqual(Object.keys(physical).sort(),Object.keys(compatibleStage).sort())||Object.keys(compatibleStage).some(key=>!changedKeys.has(key)&&!isDeepStrictEqual(physical[key],compatibleStage[key])))return false;
    const plan=reconstructOwnedStagePlan({compatibleStage,overlayEvidence,verifiedNative,owned});
    return verifyOwnedResourceStageInventory({compatibleStage,overlayEvidence,verifiedNative,plan},physical);
  }catch{return false;}
}
export async function rehearseOwnedSdkExecutionClone({assemblyInput,overlay,directory,before,sdkDirectory,ownedSources,isolated,compatibleStage,attributionDirectory,verifiedAttribution,readCommitted,npmSourceHandle,verifiedPackagedNative,packagedDirectory,compatibleManifestSha256}){
  let phase="scope";
  try{
  const issued=issuedOverlays.get(overlay),root=resolve(directory),artifact=resolve(sdkDirectory);
  const runtime=join(root,developmentLayout.server),prefix=developmentLayout.server+"/",parent=dirname(root),tmp=await realpath(tmpdir());
  if(!issued||issued.directory!==root||issued.evidence.baseLayoutSha256!==before.layoutInventorySha256||basename(root)!=="disposable-runtime"||dirname(parent)!==tmp||!basename(parent).startsWith("independent-standalone-byte-readback-")||
    dirname(resolve(isolated))!==parent||basename(isolated)!=="owned-sdk-isolated"||await realpath(root)!==root||await realpath(artifact)!==artifact||artifact===root||artifact.startsWith(root+sep)||root.startsWith(artifact+sep)||!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput))||ownedSources?.scope!=="owned-sdk-unbundled-source-prerequisites-not-executable")throw Error("development-assembly-owned-sdk-scope");
  await verifyExactRows(root,issued.expected);
  const coding="node_modules/@earendil-works/pi-coding-agent/",core="node_modules/@earendil-works/pi-agent-core/",ai="node_modules/@earendil-works/pi-ai/";
  const paths=[coding+"package.json",coding+"dist/core/agent-session.js",core+"dist/agent.js"];
  phase="transform-plan";
  const originalManifest=join(artifact,"sdk-original-package.json"),manifestProof=await fileProof(originalManifest);
  const manifestPin=ownedSources.directPins.find(x=>x.path==="@earendil-works/pi-coding-agent/package.json");
  if(!same(manifestProof,manifestPin)||manifestProof.bytes>512*1024||manifestProof.sha256!=="ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f")throw Error("development-assembly-owned-sdk-manifest");
  const originals=await Promise.all(paths.map(p=>readFile(join(runtime,p))));
  const replacement=buildOwnedSdkExecutionTransform(originals[1],originals[2],await readFile(originalManifest));
  if(digest(replacement[0])!==manifestPin.sha256)throw Error("development-assembly-owned-sdk-transform");
  const plan=deriveOwnedInstalledLayout(issued.expected,issued.evidence,originals,replacement);
  const {changed,ownedLayoutSha256}=plan;
  const expected=new Map(plan.rows.map(({path,...row})=>[path,row]));
  async function replace(i,bytes,previous){
    const dst=join(root,changed[i].path),temp=dst+".owned-sdk-rehearsal-tmp";
    if(await realpath(dirname(dst))!==dirname(dst)||!isDeepStrictEqual(await fileProof(dst),previous))throw Error("development-assembly-owned-sdk-redirect");
    await writeFile(temp,bytes,{flag:"wx",mode:changed[i].before.mode});await chmod(temp,changed[i].before.mode);await rename(temp,dst);
  }
  phase="transform-write";
  for(let i=0;i<paths.length;i++)await replace(i,replacement[i],changed[i].before);
  await verifyExactRows(root,expected);
  if(layoutInventory(expected)!==ownedLayoutSha256)throw Error("development-assembly-owned-layout-plan");
  // Do not restore or reuse an unproven process scope on failure. The caller
  // owns this disposable scratch and the immutable source is separate.
  phase="zero-call-startup";
  const probe=await runtimeProbe(runtime,isolated,{executable:join(root,developmentLayout.node),verifySessionStartup:true,ownedClosure:true});
  // runtimeProbe resolves only after exact child/group exit checks.
  phase="zero-call-audit";
  const generated=await auditOwnedExecutionFiles({target:root,expected,layoutSha256:ownedLayoutSha256});
  const closure=probe.ownedClosure,required=[coding+"dist/index.js",coding+"dist/core/sdk.js",coding+"dist/core/agent-session.js",coding+"dist/core/agent-session-services.js",core+"dist/index.js",core+"dist/agent.js",ai+"dist/index.js"];
  if(probe.identity!=="verified-own-child"||probe.appSessionStartup?.status!=="verified-real-owned-app-session-startup"||probe.appSessionStartup.ownedSdkFactoryVerified!==true||!closure||closure.rejected!==0||!Array.isArray(closure.loaded)||!Array.isArray(closure.resolved)||required.some(path=>!closure.loaded.includes(path))||[...closure.loaded,...closure.resolved].some(path=>!expected.has(prefix+path)||path.includes("/@earendil-works/pi-coding-agent/dist/bundle/")))throw Error("development-assembly-owned-sdk-observed-closure");
  const resolutionRows=[...new Set([...closure.loaded,...closure.resolved])].sort(compare).map(path=>({path,...expected.get(prefix+path)}));
  // Only separately admitted, still exact generated output is removed, after
  // the process is reaped. No source/artifact file can appear here.
  async function removeGenerated(receipt){
    const added=(await walk(root)).filter(path=>!expected.has(path));
    const outputProofs=await Promise.all(added.map(async path=>({path,...await fileProof(join(root,path))})));
    if(outputProofs.length!==receipt.generatedFiles||digest(Buffer.from(JSON.stringify(outputProofs.map(({path,...proof})=>({...pathSignature(path),...proof})))))!==receipt.outputInventorySha256)throw Error("development-assembly-owned-sdk-output-changed");
    for(const {path,...proof} of outputProofs){const file=join(root,path);if(!isDeepStrictEqual(await fileProof(file),proof))throw Error("development-assembly-owned-sdk-output-changed");await rm(file,{force:false});}
    await verifyExactRows(root,expected);
  }
  await removeGenerated(generated);
  // A separate fresh private profile/process, following the original zero-call
  // proof. One fixed loopback synthetic response only, not a public model.
  phase="prompt-and-restart";
  const runProbe=await runtimeProbe(runtime,join(parent,"owned-sdk-prompt-isolated"),{executable:join(root,developmentLayout.node),verifySessionStartup:true,ownedClosure:true,ownedPromptFixture:true});
  phase="prompt-and-restart-audit";
  const runGenerated=await auditOwnedExecutionFiles({target:root,expected,layoutSha256:ownedLayoutSha256});
  const runClosure=runProbe.ownedClosure,runRequired=[...required,ai+"dist/api/openai-completions.js","node_modules/openai/index.mjs"];
  if(runProbe.identity!=="verified-own-child"||runProbe.appSessionStartup?.ownedSdkFactoryVerified!==true||runProbe.ownedPrompt?.status!=="verified-real-owned-app-loopback-prompt"||runClosure?.rejected!==0||!Array.isArray(runClosure.loaded)||!Array.isArray(runClosure.resolved)||runRequired.some(p=>!runClosure.loaded.includes(p))||[...runClosure.loaded,...runClosure.resolved].some(p=>!expected.has(prefix+p)||p.includes("/@earendil-works/pi-coding-agent/dist/bundle/")))throw Error("development-assembly-owned-prompt-closure");
  const runRows=[...new Set([...runClosure.loaded,...runClosure.resolved])].sort(compare).map(path=>({path,...expected.get(prefix+path)}));
  const restart=runProbe.ownedPromptRestart,restartClosure=runProbe.ownedPromptRestartClosure;
  if(restart?.status!=="verified-real-owned-app-cold-readback"||restart.readOnly!==true||restart.transcriptSha256!==runProbe.ownedPrompt.transcriptSha256||
    restart.noAdditionalProviderCalls!==true||restart.firstChildReaped!==true||restart.secondChildReaped!==true||restart.freshInstanceVerified!==true||
    restartClosure?.rejected!==0||!Array.isArray(restartClosure.loaded)||!restartClosure.loaded.length||!Array.isArray(restartClosure.resolved)||!restartClosure.resolved.length||
    [...restartClosure.loaded,...restartClosure.resolved].some(p=>!expected.has(prefix+p)||p.includes("/@earendil-works/pi-coding-agent/dist/bundle/")))throw Error("development-assembly-owned-restart-closure");
  const restartRows=[...new Set([...restartClosure.loaded,...restartClosure.resolved])].sort(compare).map(path=>({path,...expected.get(prefix+path)}));
  phase="owned-resource-stage";
  await removeGenerated(runGenerated);
  // A separate physical stage only after both real processes have been reaped
  // and the source graph, transcript and exact transformed bytes verified.
  // No compatible overlay token is issued for these bytes and no launcher is
  // called; the existing live stage handle is checked and never retained.
  const stageArgs={compatibleStage,overlayEvidence:issued.evidence,verifiedNative:assemblyInput.verifiedNative,plan};
  const plannedStage=deriveOwnedResourceStageInventory(stageArgs),stageRows=new Map([...expected].filter(([path])=>path.startsWith("resources/")));
  const artifactBinary=join(resolve(packagedDirectory),"native-packaged-launcher"),proof=verifiedPackagedNative;
  if(proof?.status!=="verified-actual-packaged-launcher-byte-readback"||proof.identifier!==before.identifier||!isDeepStrictEqual(proof.source,assemblyInput.source)||!sameCandidateRun(proof.candidateRun,assemblyInput.run)||
      proof.installerVerified!==false||proof.signedVerified!==false||proof.releaseStatus!=="blocked"||proof.binary.sha256===before.nativeProbeSha256)throw Error("development-assembly-owned-materializer-proof");
  const verifySource=async()=>{await verifyExactRows(root,expected);if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput))||!same(proof.binary,await nativeProbeFileEvidence(artifactBinary))||
    (await fileProof(join(resolve(packagedDirectory),"manifest.json"))).sha256!==proof.manifestSha256)throw Error("development-assembly-owned-stage-source");};
  let liveStageVerified=false,ownedDirectoryMaterialization,ownedInstalledPrompt;
  const physicalStage=await rehearsePixhResourceStage({execution:root,expected:stageRows,overlaySha256:ownedLayoutSha256,source:assemblyInput.source,run:assemblyInput.run,
    attributionDirectory,verifiedAttribution,readCommitted,npmSourceHandle,verifySource,consumeRuntime:async handle=>{
      const admitted=admitPixhRuntimeSource(handle,stageRows);
      if(admitted.binding.resourceInventorySha256!==plannedStage.resourceInventorySha256)throw Error("development-assembly-owned-stage-plan");
      await admitted.verifyStage();liveStageVerified=true;
      const args={handle,stageRows,plannedStage,source:assemblyInput.source,run:assemblyInput.run,proof,artifactBinary,compatibleManifestSha256,
        transcriptSha256:runProbe.ownedPrompt.transcriptSha256,verifySource,verifyFiles:verifyExactRows,auditFiles:auditOwnedExecutionFiles,fileProof,readCommitted};
      ownedDirectoryMaterialization=await rehearseOwnedDirectoryMaterialization(args);
      ownedInstalledPrompt=await rehearseOwnedInstalledPrompt(args,ownedDirectoryMaterialization);
    }});
  const ownedResourceStage={schemaVersion:1,status:"verified-actual-private-owned-resource-stage",scope:"owned-layout-physical-resources-not-installed",baseLayoutSha256:plan.baseLayoutSha256,ownedLayoutSha256,
    promptTranscriptSha256:runProbe.ownedPrompt.transcriptSha256,actualLiveStageVerified:liveStageVerified,stagedAfterColdReadback:true,productionExecutionAuthorized:false,materializerInvoked:true,physicalStage};
  if(!verifyOwnedResourceStageReceipt({compatibleStage,overlayEvidence:issued.evidence,verifiedNative:assemblyInput.verifiedNative,
    owned:{changed,ownedLayoutSha256,ownedPromptExecution:{appPrompt:runProbe.ownedPrompt,coldReadback:restart},ownedResourceStage,ownedDirectoryMaterialization}}))throw Error("development-assembly-owned-stage-plan");
  console.log("Exact private owned SDK resource stage, installed directory and actual native owned WebView/idle state verified; no production activation");
  console.log("Exact separate private installed-owned actual composer synthetic loopback prompt and cleanup verified; no production activation");
  console.log("Exact same installed-owned directory/profile cold readback verified; no replay or production activation");
  phase="restore";
  for(let i=0;i<paths.length;i++)await replace(i,originals[i],changed[i].owned);
  await verifyExactRows(root,issued.expected);
  if(layoutInventory(issued.expected)!==issued.evidence.overlayLayoutSha256||!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw Error("development-assembly-owned-sdk-restoration");
  return {schemaVersion:1,status:"verified-private-owned-sdk-app-startup",baseLayoutSha256:issued.evidence.overlayLayoutSha256,ownedLayoutSha256,restoredLayoutSha256:layoutInventory(issued.expected),changed,ownedResourceStage,ownedDirectoryMaterialization,ownedInstalledPrompt,appSessionStartup:probe.appSessionStartup,
    observedClosure:{resolvedFiles:closure.resolved.length,loadedFiles:closure.loaded.length,requiredLoaded:required,inventorySha256:digest(Buffer.from(JSON.stringify(resolutionRows))),rejected:0,completeFutureDynamicClosure:false},
    generatedOutputs:{files:generated.generatedFiles,bytes:generated.generatedBytes,inventorySha256:generated.outputInventorySha256,removedAfterReap:true},
    ownedPromptExecution:{schemaVersion:1,status:"verified-private-owned-sdk-loopback-run",ownedLayoutSha256,appPrompt:runProbe.ownedPrompt,coldReadback:restart,
      coldReadbackClosure:{resolvedFiles:restartClosure.resolved.length,loadedFiles:restartClosure.loaded.length,inventorySha256:digest(Buffer.from(JSON.stringify(restartRows))),rejected:0,completeFutureDynamicClosure:false},
      observedClosure:{resolvedFiles:runClosure.resolved.length,loadedFiles:runClosure.loaded.length,requiredLoaded:runRequired,inventorySha256:digest(Buffer.from(JSON.stringify(runRows))),rejected:0,completeFutureDynamicClosure:false},
      generatedOutputs:{files:runGenerated.generatedFiles,bytes:runGenerated.generatedBytes,inventorySha256:runGenerated.outputInventorySha256,removedAfterReap:true},separateFreshProfile:true,productionExecutionAuthorized:false},
    ownedCloneRestored:true,immutableSourceUnchanged:true,productionExecutionAuthorized:false};
  }catch(error){
    console.error(JSON.stringify({phase:"owned-sdk-clone-failure",stage:phase,...classifyRuntimeProbeFailure(error)}));
    throw error;
  }
}

export async function stageDevelopmentPackage({assemblyInput,overlay,executionDirectory,packageDirectory,before,verifiedNonprobeNative,nonprobeDirectory}){
  const issued=issuedOverlays.get(overlay),execution=resolve(executionDirectory),target=resolve(packageDirectory),parent=dirname(target),artifact=resolve(nonprobeDirectory),tmp=await realpath(tmpdir());
  if(!issued||issued.directory!==execution||issued.evidence.baseLayoutSha256!==before.layoutInventorySha256||dirname(execution)!==parent||
    basename(target)!=="development-package"||dirname(parent)!==tmp||!basename(parent).startsWith("independent-standalone-byte-readback-")||
    await realpath(parent)!==parent||await realpath(artifact)!==artifact||!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("development-assembly-package-scope");
  const proof=verifiedNonprobeNative;
  if(proof?.status!=="verified-actual-independent-nonprobe-native-byte-readback"||proof.actualNonprobeBytesVerified!==true||proof.executedInCombinedLayout!==false||
    proof.identifier!==before.identifier||!isDeepStrictEqual(proof.source,assemblyInput.source)||!sameCandidateRun(proof.candidateRun,assemblyInput.run)||
    !isDeepStrictEqual(proof.capabilities,nonprobeCapabilities)||!isDeepStrictEqual(proof.graph?.buildFeatures,[])||proof.graph.teamStoreResolved!==false||
    proof.graph.teamStoreCompilerArtifact!==false||proof.graph.actualBinaryCompilerArtifact!==true||!isDeepStrictEqual(proof.ipc?.deniedCommands,deniedProbeCommands)||
    proof.ipc.actualWebView!==true||proof.ipc.cleanExit!==true||proof.packagedPayloadVerified!==false||proof.signedVerified!==false||proof.releaseStatus!=="blocked"||
    !sha.test(proof.manifestSha256)||!same(proof.binary,proof.binary)||proof.binary.sha256===before.nativeProbeSha256||
    (await fileProof(join(artifact,"manifest.json"))).sha256!==proof.manifestSha256||
    !same(await nativeProbeFileEvidence(join(artifact,"native-nonprobe-dev-shell")),proof.binary))throw new Error("development-assembly-package-nonprobe-proof");
  await verifyExactRows(execution,issued.expected);
  const expected=new Map([...issued.expected].filter(([path])=>path.startsWith("resources/")));
  if(expected.size!==issued.expected.size-1||!issued.expected.has(developmentLayout.native)||!expected.has(developmentLayout.node)||!expected.has(developmentLayout.server+"/server.js"))throw new Error("development-assembly-package-resource-closure");
  expected.set(developmentPackageLayout.native,{...proof.binary,mode:0o700});
  const rows=[...expected.keys()].sort(compare).map(path=>({path,...expected.get(path)}));
  const bytes=rows.reduce((n,row)=>n+row.bytes,0);
  if(rows.length>maxFiles||bytes>maxBytes)throw new Error("development-assembly-package-bound");
  const inventorySha256=digest(Buffer.from(JSON.stringify(rows)));
  const manifest=Buffer.from(JSON.stringify({schemaVersion:1,scope:"development-directory-not-installer",source:assemblyInput.source,readbackRun:assemblyInput.run,
    identifier:before.identifier,layout:developmentPackageLayout,files:rows.length,bytes,inventory:rows,inventorySha256,baseLayoutSha256:before.layoutInventorySha256,
    overlayLayoutSha256:issued.evidence.overlayLayoutSha256,nonprobeManifestSha256:proof.manifestSha256,nonprobeBinarySha256:proof.binary.sha256,
    distributionMode:"external-local-development-server-only",probeBinaryIncluded:false,installerVerified:false,signedVerified:false,updateFeedConfigured:false,releaseStatus:"blocked",licenseStatus:"unverified"},null,2)+"\n");
  if(manifest.length>32*1024*1024)throw new Error("development-assembly-package-manifest-bound");
  let created=false,moved=false;
  try{
    await mkdir(target,{mode:0o700});created=true;
    await rename(join(execution,"resources"),join(target,"resources"));moved=true;
    await mkdir(join(target,"bin"),{mode:0o700});
    const binary=join(target,developmentPackageLayout.native);
    await copyFile(join(artifact,"native-nonprobe-dev-shell"),binary,constants.COPYFILE_EXCL);await chmod(binary,0o700);
    await writeFile(join(target,developmentPackageLayout.manifest),manifest,{flag:"wx",mode:0o600});
    await verifyExactRows(target,expected,manifest);
    const scan=await scanPayload(join(target,"resources"));
    if(scan.findings.length||scan.files!==expected.size-1)throw new Error("development-assembly-package-prohibited-resource");
    // The only file left in the execution clone is the non-executable debug
    // evidence. It has not moved into the development package.
    if(!isDeepStrictEqual(await walk(execution),[developmentLayout.native])||
      !isDeepStrictEqual(await fileProof(join(execution,developmentLayout.native)),issued.expected.get(developmentLayout.native)))throw new Error("development-assembly-package-probe-leak");
    const evidence=Object.freeze({schemaVersion:1,status:"verified-actual-development-package-directory",scope:"development-directory-not-installer",identifier:before.identifier,
      source:assemblyInput.source,readbackRun:assemblyInput.run,baseLayoutSha256:before.layoutInventorySha256,overlayLayoutSha256:issued.evidence.overlayLayoutSha256,
      manifestSha256:digest(manifest),inventorySha256,files:rows.length,bytes,resourceFiles:expected.size-1,resourceBytes:bytes-proof.binary.bytes,
      nonprobeManifestSha256:proof.manifestSha256,nonprobeBinarySha256:proof.binary.sha256,nodeSha256:before.nodeSha256,
      resourcesTransferredWithoutCopy:true,prohibitedResourceFindings:0,probeBinaryIncluded:false,distributionMode:"external-local-development-server-only",
      installerVerified:false,signedVerified:false,updateFeedConfigured:false,packagedLauncherVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"});
    const handle=Object.freeze({evidence});
    issuedPackages.set(handle,{target,execution,expected,manifest,issued,assemblyInput,before,artifact,proof});
    return handle;
  }catch(error){
    if(moved)await rename(join(target,"resources"),join(execution,"resources"));
    if(created)await rm(target,{recursive:true,force:false,maxRetries:5,retryDelay:100});
    throw error;
  }
}
export async function restoreDevelopmentPackage(handle){
  const owned=issuedPackages.get(handle);
  if(!owned)throw new Error("development-assembly-package-custody");
  const {target,execution,expected,manifest,issued,assemblyInput,before,artifact,proof}=owned;
  // Only restore admitted bytes. On mutation this throws; the caller's owned
  // scratch cleanup removes the disposable tree, never the immutable source.
  await verifyExactRows(target,expected,manifest);
  if(!same(await nativeProbeFileEvidence(join(artifact,"native-nonprobe-dev-shell")),proof.binary)||
    (await fileProof(join(artifact,"manifest.json"))).sha256!==proof.manifestSha256)throw new Error("development-assembly-package-artifact-mutation");
  await rename(join(target,"resources"),join(execution,"resources"));
  await verifyExactRows(execution,issued.expected);
  if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("development-assembly-immutable-source-mutation");
  await rm(target,{recursive:true,force:false,maxRetries:5,retryDelay:100});
  issuedPackages.delete(handle);
  return {resourcesReturnedToExecutionClone:true,immutableSourceUnchanged:true,nonprobeArtifactUnchanged:true,temporaryPackageRemoved:true};
}
export async function rehearseDevelopmentPackage(args){
  const handle=await stageDevelopmentPackage(args);
  let ipc,cleanup;
  try{
    ipc=await rehearseRelocatedNonprobe({packageDirectory:args.packageDirectory,verifiedNonprobeNative:args.verifiedNonprobeNative});
  }catch(error){
    const reason=typeof error?.message==="string"&&/^nonprobe-native-[a-z-]{1,40}$/.test(error.message)?error.message:"relocated-native-failed";
    throw new Error("development-assembly-package-"+reason);
  }finally{cleanup=await restoreDevelopmentPackage(handle);}
  if(!ipc?.actualWebView||!ipc.cleanExit||!isDeepStrictEqual(ipc.deniedCommands,deniedProbeCommands))throw new Error("development-assembly-package-relocation-proof");
  return {...handle.evidence,...cleanup,relocatedNativeAclDenialVerified:true,relocatedNativeCleanExit:true,actualInstallationPerformed:false,packagedLauncherVerified:false};
}

// Separate disposable package with a genuine app-owned launcher. No probe
// binary, signature or installer admitted; the immutable source and the
// original execution overlay remain unchanged.
export async function rehearsePackagedLauncher({assemblyInput,overlay,executionDirectory,before,verifiedPackagedNative,packagedDirectory,stagedResourceSource,npmSourceHandle,readCommitted}){
  const issued=issuedOverlays.get(overlay),execution=resolve(executionDirectory),artifact=resolve(packagedDirectory);
  if(!issued||issued.directory!==execution||issued.evidence.baseLayoutSha256!==before.layoutInventorySha256||
    !isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("development-assembly-packaged-scope");
  const proof=verifiedPackagedNative;
  const artifactBinary=join(artifact,"native-packaged-launcher");
  if(proof?.status!=="verified-actual-packaged-launcher-byte-readback"||proof.identifier!==before.identifier||!isDeepStrictEqual(proof.source,assemblyInput.source)||
    !sameCandidateRun(proof.candidateRun,assemblyInput.run)||proof.installerVerified!==false||proof.signedVerified!==false||proof.releaseStatus!=="blocked"||
    proof.binary.sha256===before.nativeProbeSha256||!same(proof.binary,await nativeProbeFileEvidence(artifactBinary))||
    (await fileProof(join(artifact,"manifest.json"))).sha256!==proof.manifestSha256)throw new Error("development-assembly-packaged-artifact");
  await verifyExactRows(execution,issued.expected);
  const expected=new Map([...issued.expected].filter(([path])=>path.startsWith("resources/")));
  if(expected.size!==issued.expected.size-1||!expected.has(developmentLayout.node)||!expected.has(developmentLayout.server+"/server.js"))throw new Error("development-assembly-packaged-resource-closure");
  const stage=admitPixhRuntimeSource(stagedResourceSource,expected);
  await stage.verifyStage();
  return rehearseOwnedPackagedWorkbench({source:assemblyInput.source,run:assemblyInput.run,overlaySha256:issued.evidence.overlayLayoutSha256,
    stagedResourceSource:stage,expected:stage.rows,artifactBinary,proof,npmSourceHandle,readCommitted,
    verifySource:async()=>{await stage.verifyStage();await verifyExactRows(execution,issued.expected);if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput))||
      !same(proof.binary,await nativeProbeFileEvidence(artifactBinary))||(await fileProof(join(artifact,"manifest.json"))).sha256!==proof.manifestSha256)throw new Error("development-assembly-packaged-source-mutation");},
    verifyFiles:verifyExactRows,auditFiles:auditOwnedExecutionFiles,fileProof});
}

// The public resource rehearsal consumes only the already-admitted physical
// overlay (no probe/native binary) and independently verified attribution.
export async function rehearsePixhResources({assemblyInput,overlay,executionDirectory,before,attributionDirectory,verifiedAttribution,readCommitted,verifiedPackagedNative,packagedDirectory,npmSourceHandle}){
  const issued=issuedOverlays.get(overlay),execution=resolve(executionDirectory);
  if(!issued||issued.directory!==execution||issued.evidence.baseLayoutSha256!==before.layoutInventorySha256)
    throw new Error("development-assembly-pixh-stage-overlay-custody");
  const verifySource=async()=>{
    await verifyExactRows(execution,issued.expected);
    if(!isDeepStrictEqual(before,await verifyDevelopmentAssembly(assemblyInput)))throw new Error("development-assembly-pixh-stage-source-mutation");
  };
  await verifySource();
  const expected=new Map([...issued.expected].filter(([path])=>path.startsWith("resources/")));
  if(expected.size!==issued.expected.size-1||!issued.expected.has(developmentLayout.native))throw new Error("development-assembly-pixh-stage-resource-closure");
  let packagedLauncher;
  const pixhResourceStage=await rehearsePixhResourceStage({execution,expected,overlaySha256:issued.evidence.overlayLayoutSha256,source:assemblyInput.source,run:assemblyInput.run,
    attributionDirectory,verifiedAttribution,readCommitted,verifySource,npmSourceHandle,
    consumeRuntime:async stagedResourceSource=>{
      packagedLauncher=await rehearsePackagedLauncher({assemblyInput,overlay,executionDirectory,before,verifiedPackagedNative,packagedDirectory,stagedResourceSource,npmSourceHandle,readCommitted});
    }});
  if(!packagedLauncher)throw new Error("development-assembly-pixh-stage-consumption");
  return {pixhResourceStage,packagedLauncher};
}
