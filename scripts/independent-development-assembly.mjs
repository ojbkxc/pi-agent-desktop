/** One disposable, fixed development candidate byte boundary. The native
 * debug/probe binary is retained as NON-executable evidence, never launched
 * here. Only the already-pinned Node executable starts the partial server. */
import { createHash } from "node:crypto";
import { constants,createReadStream } from "node:fs";
import { chmod,copyFile,lstat,mkdir,readFile,readdir,realpath } from "node:fs/promises";
import { dirname,join,resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { nativeProbeFileEvidence } from "./independent-native-binary.mjs";
import { sameCandidateRun } from "./independent-evidence-run.mjs";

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
  if(!st.isFile()||st.size>maxFile||(st.mode&0o7000)!==0)throw new Error("development-assembly-file-bound");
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
