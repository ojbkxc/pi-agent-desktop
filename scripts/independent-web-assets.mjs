/** Actual independent web asset bytes only. No app installer/brand/signing,
 * stable resource mutations, arbitrary input directories or final license claim. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import { copyFile,lstat,mkdir,readFile,readdir,realpath,writeFile } from "node:fs/promises";
import { dirname,join,resolve,sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {verifyWindowsPortableRows} from "./independent-windows-native-preassembly.mjs";
import { sourceGitEnvironment } from "./independent-release-inventory.mjs";
import { createCommittedBlobReader } from "./independent-preassembly-evidence.mjs";
import { sameCandidateRun } from "./independent-evidence-run.mjs";
import { scanPayload } from "./packaged-payload.mjs";

const project=fileURLToPath(new URL("../",import.meta.url));
const compare=(a,b)=>a<b?-1:a>b?1:0;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const sha=/^[a-f0-9]{64}$/;
const commit=/^[a-f0-9]{40,64}$/;
const safe=path=>typeof path==="string"&&path.length<=4096&&path.split("/").every(part=>part&&!part.startsWith(".")&&!/[\\\p{Cc}]/u.test(part)&&!/^(credentials|auth)\.json$/i.test(part));
const validBuildId=id=>typeof id==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(id);
const maxFiles=10000,maxBytes=256*1024*1024,maxFile=16*1024*1024;
const summary=files=>({files:files.length,bytes:files.reduce((n,x)=>n+x.bytes,0)});
const metadata=bytes=>({bytes:bytes.length,sha256:digest(bytes)});
const same=(a,b)=>a&&b&&a.bytes===b.bytes&&a.sha256===b.sha256;
const invalid=code=>({schemaVersion:1,status:"invalid-web-asset-payload",code,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"});
const fields=["schemaVersion","scope","source","candidateRun","platform","architecture","buildId","buildIdEvidence","files","bytes","scan","releaseStatus","licenseStatus"].sort();
const exact=(obj,keys)=>obj&&typeof obj==="object"&&!Array.isArray(obj)&&isDeepStrictEqual(Object.keys(obj).sort(),keys);

async function ordinary(root,path,directory=false){
  if(!safe(path))throw new Error("unsafe web asset path");
  const file=resolve(root,path);
  if(!file.startsWith(root+sep)||await realpath(file)!==file)throw new Error("redirected web asset");
  const info=await lstat(file);
  if(directory?!info.isDirectory():!info.isFile())throw new Error("nonordinary web asset");
  return file;
}
async function walk(root,rel=""){
  const dir=rel?await ordinary(root,rel,true):root;
  const paths=[];
  for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>compare(a.name,b.name))){
    const path=rel?`${rel}/${entry.name}`:entry.name;
    if(!safe(path)||entry.isSymbolicLink())throw new Error("unsafe asset layout");
    if(entry.isDirectory())paths.push(...await walk(root,path));
    else if(entry.isFile())paths.push(path);
    else throw new Error("nonordinary asset");
    if(paths.length>maxFiles)throw new Error("asset file limit");
  }
  return paths.sort(compare);
}
async function boundedBytes(file){
  const st=await lstat(file);
  if(!st.isFile()||st.size>maxFile||(process.platform==="win32"&&st.nlink!==1))throw new Error("asset size limit");
  const bytes=await readFile(file);
  if(bytes.length!==st.size)throw new Error("asset changed during read");
  return bytes;
}
export function committedPublicProof(source){
  if(source?.status!=="clean"||!commit.test(source.commitSha)||!commit.test(source.treeSha))throw new Error("unavailable committed source");
  const result=spawnSync("git",["ls-tree","-r","-z",source.treeSha,"--","public/"],{cwd:project,env:sourceGitEnvironment(),encoding:"utf8",maxBuffer:4*1024*1024});
  if(result.status!==0)throw new Error("public source list unavailable");
  const paths=result.stdout.split("\0").filter(Boolean).map(row=>{
    const item=/^(100644|100755) blob [a-f0-9]{40,64}\t(public\/.+)$/.exec(row);
    if(!item||!safe(item[2]))throw new Error("nonordinary committed public asset");
    return item[2].slice("public/".length);
  }).sort(compare);
  if(!paths.length||paths.length>maxFiles||new Set(paths).size!==paths.length)throw new Error("invalid public asset list");
  return {paths,readCommitted:createCommittedBlobReader(source)};
}
function buildIdProof(trace,bytes){
  const proof=trace.files.find(row=>row.path===".next-desktop/BUILD_ID"&&row.origin==="next-generated-build-copy");
  const buildId=bytes.toString("utf8").trim();
  if(!validBuildId(buildId)||![buildId,`${buildId}\n`,`${buildId}\r\n`].some(text=>Buffer.from(text).equals(bytes))||!same(proof,metadata(bytes)))throw new Error("trace build identity mismatch");
  return {buildId,evidence:metadata(bytes)};
}
function rowFor(kind,path,bytes){
  const transport=`${kind}/${path}`;
  return {path:transport,destination:kind==="next-static"?`resources/server/.next-desktop/static/${path}`:`resources/server/public/${path}`,origin:kind==="next-static"?"next-generated-static":"committed-public-source",...metadata(bytes)};
}
function essentials(rows,buildId){
  const statics=rows.filter(x=>x.origin==="next-generated-static");
  return statics.some(x=>x.path.startsWith("next-static/chunks/")&&x.path.endsWith(".js")&&x.bytes>0)
    &&statics.some(x=>x.path.startsWith(`next-static/${buildId}/`)&&x.bytes>0)
    &&rows.some(x=>x.origin==="committed-public-source"&&x.bytes>0);
}

// Called inside the existing exact Next producer before its generated tree is
// removed. Transport names deliberately avoid hidden .next directories.
export async function stageIndependentWebAssets({root=project,destination,source,trace,run,publicProof=committedPublicProof(source),expectedPlatform="linux"}){
  root=await realpath(root);
  const staticDir=join(root,".next-desktop","static"),publicDir=join(root,"public");
  if(await realpath(staticDir)!==staticDir||await realpath(publicDir)!==publicDir)throw new Error("redirected asset source");
  const buildFile=join(root,".next-desktop","BUILD_ID");
  if(await realpath(buildFile)!==buildFile)throw new Error("redirected build identity");
  const build=buildIdProof(trace,await boundedBytes(buildFile));
  const sourcePaths=await walk(publicDir);
  if(!isDeepStrictEqual(sourcePaths,publicProof.paths))throw new Error("public source set mismatch");
  if(!sameCandidateRun(trace.candidateRun,run)||!isDeepStrictEqual(trace.source,source)||trace.runtimePreflight?.status!=="verified"||!["linux","darwin","win32"].includes(expectedPlatform)||trace.platform!==expectedPlatform||trace.architecture!=="x64")throw new Error("trace evidence prerequisite");
  await mkdir(destination);await mkdir(join(destination,"next-static"));await mkdir(join(destination,"public"));
  const files=[];let total=0;
  for(const [kind,src,paths] of [["next-static",staticDir,await walk(staticDir)],["public",publicDir,sourcePaths]]){
    for(const path of paths){
      const original=await ordinary(src,path),bytes=await boundedBytes(original);
      if(kind==="public"&&!same(metadata(bytes),metadata(publicProof.readCommitted(`public/${path}`))))throw new Error("public blob bytes mismatch");
      const row=rowFor(kind,path,bytes);total+=bytes.length;
      if(files.length>=maxFiles||total>maxBytes)throw new Error("asset total bound");
      const target=join(destination,row.path);await mkdir(dirname(target),{recursive:true});
      await copyFile(original,target,constants.COPYFILE_EXCL);
      if(!same(row,metadata(await boundedBytes(target))))throw new Error("asset stage bytes mismatch");
      files.push(row);
    }
  }
  files.sort((a,b)=>compare(a.path,b.path));
  if(expectedPlatform==="win32")verifyWindowsPortableRows(files);
  if(!essentials(files,build.buildId))throw new Error("essential web assets missing");
  const scan=await scanPayload(destination);
  if(scan.findings.length||scan.files!==files.length)throw new Error("web asset scan rejected");
  const manifest={schemaVersion:1,scope:"actual-independent-static-public-bytes-not-app",source,candidateRun:run,platform:trace.platform,architecture:trace.architecture,
    buildId:build.buildId,buildIdEvidence:build.evidence,files,bytes:total,scan:{files:scan.files,prohibited:0},releaseStatus:"blocked",licenseStatus:"unverified"};
  const bytes=Buffer.from(`${JSON.stringify(manifest,null,2)}\n`);
  await writeFile(join(destination,"manifest.json"),bytes,{flag:"wx"});
  return {manifestSha256:digest(bytes),buildId:build.buildId,files:files.length,bytes:total};
}

// Independently downloads and verifies actual bytes, never trusting path or
// count claims in the producer receipt. No extraction, execution or app staging.
export async function verifyIndependentWebAssets({directory,trace,source,run,publicProof=committedPublicProof(source),expectedPlatform="linux"}){
  try{
    const root=resolve(directory);
    if(await realpath(root)!==root||!isDeepStrictEqual((await readdir(root)).sort(compare),["manifest.json","next-static","public"]))return invalid("web-asset-layout");
    const manifestBytes=await boundedBytes(await ordinary(root,"manifest.json")),manifest=JSON.parse(manifestBytes);
    if(!exact(manifest,fields)||manifest.schemaVersion!==1||manifest.scope!=="actual-independent-static-public-bytes-not-app"||manifest.releaseStatus!=="blocked"||manifest.licenseStatus!=="unverified"
      ||!["linux","darwin","win32"].includes(expectedPlatform)||manifest.platform!==expectedPlatform||trace.platform!==expectedPlatform||manifest.architecture!=="x64"||manifest.architecture!==trace.architecture||!isDeepStrictEqual(manifest.source,source)||!isDeepStrictEqual(trace.source,source)
      ||!sameCandidateRun(manifest.candidateRun,run)||!isDeepStrictEqual(manifest.candidateRun,trace.candidateRun))return invalid("web-asset-source-or-scope");
    const binding=trace.webAssets;
    if(!exact(binding,["buildId","bytes","files","manifestSha256"])||!sha.test(binding.manifestSha256)||digest(manifestBytes)!==binding.manifestSha256||binding.buildId!==manifest.buildId
      ||!validBuildId(manifest.buildId)||![manifest.buildId,`${manifest.buildId}\n`,`${manifest.buildId}\r\n`].some(text=>same(metadata(Buffer.from(text)),manifest.buildIdEvidence))||!same(trace.files.find(x=>x.path===".next-desktop/BUILD_ID"&&x.origin==="next-generated-build-copy"),manifest.buildIdEvidence))return invalid("web-asset-trace-binding");
    const paths=await walk(root);
    const actual=paths.filter(path=>path!=="manifest.json");
    if(!actual.length||actual.length>maxFiles||actual.some(path=>!path.startsWith("next-static/")&&!path.startsWith("public/")))return invalid("web-asset-file-set");
    if(!isDeepStrictEqual(actual.filter(p=>p.startsWith("public/")).map(p=>p.slice(7)),publicProof.paths))return invalid("web-asset-public-source-set");
    const files=[];let total=0;
    for(const path of actual){
      const kind=path.split("/")[0],name=path.slice(kind.length+1);
      const bytes=await boundedBytes(await ordinary(root,path));total+=bytes.length;
      if(total>maxBytes)return invalid("web-asset-total-bound");
      if(kind==="public"&&!same(metadata(bytes),metadata(publicProof.readCommitted(path))))return invalid("web-asset-public-blob-mismatch");
      files.push(rowFor(kind,name,bytes));
    }
    files.sort((a,b)=>compare(a.path,b.path));
    if(expectedPlatform==="win32")verifyWindowsPortableRows(files);
    if(!isDeepStrictEqual(files,manifest.files)||files.length!==binding.files||total!==binding.bytes||total!==manifest.bytes||!essentials(files,manifest.buildId))return invalid("web-asset-byte-or-inventory-mismatch");
    // Scan actual folders, not the manifest, which is separate evidence.
    for(const name of ["next-static","public"]){
      const scan=await scanPayload(join(root,name));
      if(scan.findings.length||scan.files!==files.filter(row=>row.path.startsWith(name+"/")).length)return invalid("web-asset-content-scan");
    }
    if(!isDeepStrictEqual(manifest.scan,{files:files.length,prohibited:0}))return invalid("web-asset-scan-proof");
    return {schemaVersion:1,status:"verified-actual-static-public-byte-readback",scope:manifest.scope,source,candidateRun:manifest.candidateRun,manifestSha256:binding.manifestSha256,buildId:manifest.buildId,
      static:summary(files.filter(x=>x.origin==="next-generated-static")),public:summary(files.filter(x=>x.origin==="committed-public-source")),partialAssetPayloadVerified:true,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  }catch{return invalid("unreadable-or-malformed-web-assets");}
}
