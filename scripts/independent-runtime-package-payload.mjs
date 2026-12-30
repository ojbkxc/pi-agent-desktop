/** Transport actual twice-staged SDK/closure package bytes, not another receipt.
 * The separately pinned Node executable is intentionally not duplicated. This
 * is an input artifact, never an installed or assembled application. */
import { createHash } from "node:crypto";
import { constants,createReadStream } from "node:fs";
import { copyFile,lstat,mkdir,readFile,readdir,realpath,writeFile,statfs } from "node:fs/promises";
import { dirname,join,resolve,sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameCandidateRun } from "./independent-evidence-run.mjs";
import { SDK_BUNDLE_ENTRY } from "./sdk-bundle.mjs";
import { scanPayload } from "./packaged-payload.mjs";
import { proveOwnedSdkSourcePrerequisites } from "./owned-sdk-source-prerequisites.mjs";
import { proveOwnedSdkDependencyClosure } from "./owned-sdk-dependency-closure.mjs";

const packagePrefix="resources/server/node_modules/";
const sdkSource="node_modules/@earendil-works/pi-coding-agent/package.json";
const maxFiles=40000,maxBytes=512*1024*1024,maxManifest=32*1024*1024,maxSdkManifest=1024*1024;
const sha=/^[a-f0-9]{64}$/,gitSha=/^[a-f0-9]{40,64}$/;
const forbidden=/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i;
const safe=path=>typeof path==="string"&&path.length<=4096&&path.split("/").every(p=>p&&p!=="."&&p!==".."&&!/[\\\p{Cc}]/u.test(p)&&!forbidden.test(p));
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const compare=(a,b)=>a<b?-1:a>b?1:0;
const proof=row=>row&&Number.isSafeInteger(row.bytes)&&row.bytes>=0&&row.bytes<=maxBytes&&sha.test(row.sha256);
const same=(a,b)=>proof(a)&&proof(b)&&a.bytes===b.bytes&&a.sha256===b.sha256;
const invalid=code=>({schemaVersion:1,status:"invalid-runtime-package-payload",code,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"});
const fail=code=>new Error("runtime-packages-"+code);

async function ordinary(path,file=true){
  if(await realpath(path)!==path)throw fail("redirected");
  const st=await lstat(path);
  if(file?(!st.isFile()||st.nlink!==1||(st.mode&0o7000)!==0):!st.isDirectory())throw fail("nonordinary");
  return st;
}
async function hashFile(path){
  const st=await ordinary(path);
  if(st.size>maxBytes)throw fail("file-bound");
  const hash=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;if(bytes>maxBytes)throw fail("file-bound");hash.update(chunk);}
  if(bytes!==st.size)throw fail("file-changed");
  return {bytes,sha256:hash.digest("hex")};
}
async function boundedRead(path,max){
  const st=await ordinary(path);
  if(st.size<1||st.size>max)throw fail("bounded-read");
  const bytes=await readFile(path);
  if(bytes.length!==st.size)throw fail("read-changed");
  return bytes;
}
async function walk(dir,rel=""){
  await ordinary(dir,false);
  const result=[];
  for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>compare(a.name,b.name))){
    const path=rel?rel+"/"+entry.name:entry.name;
    if(!safe(path)||entry.isSymbolicLink())throw fail("unsafe-path");
    if(entry.isDirectory()){
      const nested=await walk(join(dir,entry.name),path);
      if(!nested.length)throw fail("unexpected-empty-directory");
      result.push(...nested);
    }else if(entry.isFile())result.push(path);
    else throw fail("nonordinary");
    if(result.length>maxFiles)throw fail("file-count");
  }
  return result.sort(compare);
}
function admitted({runtime,source,run,lock}){
  if(source?.status!=="clean"||!gitSha.test(source.commitSha)||!gitSha.test(source.treeSha)||!isDeepStrictEqual(runtime.source,source)||
    !sameCandidateRun(runtime.candidateRun,run)||runtime.recipe!=="actual-desktop-runtime-inputs"||runtime.reproductionStatus!=="verified-two-source-stages"||
    runtime.releaseStatus!=="blocked"||runtime.licenseStatus!=="unverified"||runtime.platform!=="linux"||runtime.architecture!=="x64"||
    !Array.isArray(runtime.files)||runtime.files.length>maxFiles||!Array.isArray(runtime.packages)||runtime.packages.length<1||runtime.packages.length>1000)throw fail("scope");
  const packages=new Map();
  for(const row of runtime.packages){
    if(!safe(row.path)||!safe(row.sourcePath)||!row.sourcePath.startsWith("node_modules/")||packages.has(row.path)||typeof row.version!=="string"||row.version!==lock.packages?.[row.sourcePath]?.version)throw fail("lock-identity");
    packages.set(row.path,row);
  }
  const sorted=[...packages.keys()].sort((a,b)=>b.length-a.length);
  const files=[],seen=new Set(),used=new Set();let bytes=0,nodeCount=0,manifestCount=0;
  for(const row of runtime.files){
    if(!safe(row.path)||seen.has(row.path)||!safe(row.sourcePath)||!proof(row.original)||!proof(row.staged))throw fail("file-receipt");
    seen.add(row.path);
    if(row.path==="resources/node/node"){
      if(row.sourcePath!=="node-distribution/executable"||row.transform!==null||!same(row.original,row.staged))throw fail("node-receipt");
      nodeCount++;continue;
    }
    if(!row.path.startsWith(packagePrefix))throw fail("package-root");
    const rel=row.path.slice(packagePrefix.length),key=sorted.find(p=>rel.startsWith(p+"/")),pkg=packages.get(key);
    if(!pkg||row.sourcePath!==pkg.sourcePath+"/"+rel.slice(key.length+1))throw fail("package-provenance");
    if(row.transform==="sdk-bundle-entry-rewrite"){
      if(row.sourcePath!==sdkSource||row.path!==packagePrefix+"@earendil-works/pi-coding-agent/package.json")throw fail("unexpected-transform");
      manifestCount++;
    }else if(row.transform!==null||!same(row.original,row.staged))throw fail("unexpected-transform");
    files.push(row);used.add(key);bytes+=row.staged.bytes;
    if(bytes>maxBytes)throw fail("total-bound");
  }
  if(nodeCount!==1||manifestCount!==1||files.length<1||used.size!==packages.size||runtime.bytes!==bytes+runtime.files.find(r=>r.path==="resources/node/node").staged.bytes)throw fail("incomplete");
  files.sort((a,b)=>compare(a.path,b.path));
  // Every admitted package must have its own actual manifest.
  for(const key of packages.keys())if(!seen.has(packagePrefix+key+"/package.json"))throw fail("missing-package-manifest");
  let ownedSdkSourcePrerequisites;
  if(runtime.ownedSdkSourcePrerequisites!==undefined){
    ownedSdkSourcePrerequisites=proveOwnedSdkSourcePrerequisites(runtime.files,lock);
    if(!isDeepStrictEqual(runtime.ownedSdkSourcePrerequisites,ownedSdkSourcePrerequisites))throw fail("owned-source-prerequisites");
  }
  let ownedSdkDependencyClosure;
  if(runtime.ownedSdkDependencyClosure!==undefined){
    ownedSdkDependencyClosure=proveOwnedSdkDependencyClosure(runtime.packages,runtime.files,lock);
    if(!isDeepStrictEqual(runtime.ownedSdkDependencyClosure,ownedSdkDependencyClosure))throw fail("owned-dependency-closure");
  }
  return {files,bytes,packages,inventorySha256:digest(Buffer.from(JSON.stringify(files))),sdk:files.find(row=>row.transform==="sdk-bundle-entry-rewrite"),ownedSdkSourcePrerequisites,ownedSdkDependencyClosure};
}
function rewriteSdk(original){
  const value=JSON.parse(original);
  const root=value.exports?.["."];
  if(!root||typeof root!=="object"||Array.isArray(root)||typeof root.import!=="string")throw fail("sdk-original-manifest");
  const conditions={...root};delete conditions.types;
  value.exports["."]={...conditions,import:SDK_BUNDLE_ENTRY};value.main=SDK_BUNDLE_ENTRY;delete value.types;delete value.typings;
  return Buffer.from(JSON.stringify(value,null,2)+"\n");
}
function metadata(plan,{source,runtime}){
  return {schemaVersion:1,scope:"actual-admitted-sdk-runtime-package-bytes-not-app",source,candidateRun:runtime.candidateRun,platform:runtime.platform,architecture:runtime.architecture,
    files:plan.files.length,bytes:plan.bytes,packages:plan.packages.size,inventorySha256:plan.inventorySha256,
    sdkOriginal:plan.sdk.original,sdkStaged:plan.sdk.staged,nodeTransport:"separate-pinned-node-artifact",
    ...(plan.ownedSdkSourcePrerequisites?{ownedSdkSourcePrerequisites:plan.ownedSdkSourcePrerequisites}:{}),
    ...(plan.ownedSdkDependencyClosure?{ownedSdkDependencyClosure:plan.ownedSdkDependencyClosure}:{}),
    payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
}
async function verifyFiles(root,plan,lock){
  if(!isDeepStrictEqual(await readdir(root).then(x=>x.sort()),["manifest.json","payload","sdk-original-package.json"]))throw fail("layout");
  const payload=join(root,"payload"),paths=await walk(payload);
  if(!isDeepStrictEqual(paths,plan.files.map(row=>row.path)))throw fail("file-set");
  for(let i=0;i<plan.files.length;i+=16)await Promise.all(plan.files.slice(i,i+16).map(async row=>{
    if(!same(await hashFile(join(payload,row.path)),row.staged))throw fail("byte-mismatch");
  }));
  const original=await boundedRead(join(root,"sdk-original-package.json"),maxSdkManifest);
  const transformed=await boundedRead(join(payload,plan.sdk.path),maxSdkManifest);
  if(!same({bytes:original.length,sha256:digest(original)},plan.sdk.original)||!rewriteSdk(original).equals(transformed))throw fail("sdk-rewrite-mismatch");
  for(const [key,pkg] of plan.packages){
    const meta=JSON.parse(await boundedRead(join(payload,packagePrefix,key,"package.json"),maxSdkManifest));
    const expected=lock.packages[pkg.sourcePath],name=expected.name||pkg.sourcePath.split("node_modules/").at(-1);
    if(meta.name!==name||meta.version!==pkg.version)throw fail("manifest-lock-mismatch");
    if(plan.ownedSdkDependencyClosure&&["dependencies","optionalDependencies","peerDependencies","peerDependenciesMeta"].some(field=>!isDeepStrictEqual(meta[field]??{},expected[field]??{})))throw fail("owned-dependency-manifest-edges");
  }
  const scan=await scanPayload(root);
  if(scan.findings.length||scan.files!==plan.files.length+2)throw fail("scan");
}
export async function stageRuntimePackagePayload({stagedRoot,originalRoot,destination,runtime,source,run,lock}){
  const plan=admitted({runtime,source,run,lock});
  const stage=resolve(stagedRoot),original=resolve(originalRoot),target=resolve(destination);
  await ordinary(stage,false);await ordinary(original,false);
  if(await realpath(dirname(target))!==dirname(target)||target===stage||target.startsWith(stage+sep)||target.startsWith(original+sep))throw fail("destination");
  const free=await statfs(dirname(target));
  if(BigInt(free.bavail)*BigInt(free.bsize)<BigInt(plan.bytes)+BigInt(maxManifest+maxSdkManifest+32*1024*1024))throw fail("disk-bound");
  await mkdir(target,{mode:0o700});
  for(let i=0;i<plan.files.length;i+=16)await Promise.all(plan.files.slice(i,i+16).map(async row=>{
    const src=join(stage,row.path),dst=join(target,"payload",row.path);
    if(!same(await hashFile(src),row.staged))throw fail("stage-byte-mismatch");
    await mkdir(dirname(dst),{recursive:true,mode:0o700});
    await copyFile(src,dst,constants.COPYFILE_EXCL);
  }));
  const sdk=await boundedRead(join(original,sdkSource),maxSdkManifest);
  await writeFile(join(target,"sdk-original-package.json"),sdk,{flag:"wx",mode:0o600});
  const manifest=metadata(plan,{source,runtime}),bytes=Buffer.from(JSON.stringify(manifest,null,2)+"\n");
  await writeFile(join(target,"manifest.json"),bytes,{flag:"wx",mode:0o600});
  await verifyFiles(target,plan,lock);
  return {manifestSha256:digest(bytes),files:plan.files.length,bytes:plan.bytes,inventorySha256:plan.inventorySha256};
}
export async function verifyRuntimePackagePayload({directory,runtime,source,run,lock}){
  try{
    const plan=admitted({runtime,source,run,lock}),root=resolve(directory);
    await ordinary(root,false);
    const bytes=await boundedRead(join(root,"manifest.json"),maxManifest),manifest=JSON.parse(bytes);
    const expected=metadata(plan,{source,runtime}),summary={manifestSha256:digest(bytes),files:plan.files.length,bytes:plan.bytes,inventorySha256:plan.inventorySha256};
    if(!isDeepStrictEqual(manifest,expected)||!isDeepStrictEqual(runtime.sdkPackagePayload,summary))throw fail("manifest-binding");
    await verifyFiles(root,plan,lock);
    return {schemaVersion:1,status:"verified-actual-sdk-runtime-package-byte-readback",source,candidateRun:runtime.candidateRun,platform:runtime.platform,architecture:runtime.architecture,
      ...summary,packages:plan.packages.size,originalSdkManifestVerified:true,exactSdkRewriteVerified:true,prohibitedContentFindings:0,
      ...(plan.ownedSdkSourcePrerequisites?{ownedSdkSourcePrerequisites:plan.ownedSdkSourcePrerequisites}:{}),
    ...(plan.ownedSdkDependencyClosure?{ownedSdkDependencyClosure:plan.ownedSdkDependencyClosure}:{}),
      mergedIntoExecutableAssembly:false,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  }catch(error){
    return invalid(typeof error?.message==="string"&&/^runtime-packages-[a-z-]{1,50}$/.test(error.message)?error.message:"runtime-packages-unreadable");
  }
}
