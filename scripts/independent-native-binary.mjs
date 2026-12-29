/** Exact already-exercised native debug probe bytes; not a release binary,
 * not executable in the assembled candidate, never an installer. */
import { createHash } from "node:crypto";
import { constants,createReadStream } from "node:fs";
import { chmod,copyFile,lstat,mkdir,open,readFile,readdir,realpath,writeFile } from "node:fs/promises";
import { join,resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { hashNativeSmokeBinary,nativeProbeFeatures } from "./independent-native-evidence.mjs";
import { sameCandidateRun } from "./independent-evidence-run.mjs";

const limit=512*1024*1024,sha=/^[a-f0-9]{64}$/,commit=/^[a-f0-9]{40,64}$/;
const identifier="com.ojbkxc.pi-agent-independent-dev";
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const exact=(obj,keys)=>obj&&typeof obj==="object"&&!Array.isArray(obj)&&isDeepStrictEqual(Object.keys(obj).sort(),keys);
const fileProof=row=>row&&sha.test(row.sha256)&&Number.isSafeInteger(row.bytes)&&row.bytes>0&&row.bytes<=limit;
const same=(a,b)=>fileProof(a)&&fileProof(b)&&a.bytes===b.bytes&&a.sha256===b.sha256;
const rejected=code=>({schemaVersion:1,status:"invalid-native-probe-binary",code,nativeProbeBytesVerified:false,packagedPayloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"});
const fields=["schemaVersion","scope","source","candidateRun","platform","architecture","identifier","buildFeatures","binary","packagedPayloadVerified","signedVerified","releaseStatus","licenseStatus"].sort();

export async function nativeProbeFileEvidence(path){
  if(await realpath(path)!==path)throw new Error("native-probe-binary-redirected");
  const st=await lstat(path);
  if(!st.isFile()||st.size<64||st.size>limit||(st.mode&0o7000)!==0)throw new Error("native-probe-binary-size");
  const fd=await open(path,"r");
  try{
    const header=Buffer.alloc(64),read=await fd.read(header,0,64,0);
    if(read.bytesRead!==64||!header.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46]))||header[4]!==2||header[5]!==1||header.readUInt16LE(18)!==62||![2,3].includes(header.readUInt16LE(16)))throw new Error("native-probe-binary-elf");
  }finally{await fd.close();}
  const h=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;if(bytes>limit)throw new Error("native-probe-binary-bound");h.update(chunk);}
  if(bytes!==st.size)throw new Error("native-probe-binary-changed");
  return {bytes,sha256:h.digest("hex")};
}
function anchor(source,run){
  return source?.status==="clean"&&commit.test(source.commitSha)&&commit.test(source.treeSha)&&sameCandidateRun(run,run);
}
export async function stageNativeProbeBinary({binary,destination,binarySha256,source,run}){
  // This helper must use the existing smoke's owned path. The CLI only calls
  // it after both actual WebView launches returned exact positive/opt-out evidence.
  if(process.platform!=="linux"||process.arch!=="x64"||!anchor(source,run)||await hashNativeSmokeBinary(binary)!==binarySha256)throw new Error("native-probe-binary-producer");
  const expected=await nativeProbeFileEvidence(binary);
  if(expected.sha256!==binarySha256)throw new Error("native-probe-binary-changed");
  await mkdir(destination);
  const target=join(destination,"native-dev-shell");
  await copyFile(binary,target,constants.COPYFILE_EXCL);
  await chmod(target,0o600);
  if(!same(await nativeProbeFileEvidence(target),expected))throw new Error("native-probe-binary-copy-mismatch");
  const manifest={schemaVersion:1,scope:"actual-native-development-probe-binary-not-release",source,candidateRun:run,platform:"linux",architecture:"x64",identifier,buildFeatures:nativeProbeFeatures,binary:expected,packagedPayloadVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const bytes=Buffer.from(`${JSON.stringify(manifest,null,2)}\n`);
  await writeFile(join(destination,"manifest.json"),bytes,{flag:"wx"});
  return {manifestSha256:digest(bytes),binarySha256:expected.sha256,bytes:expected.bytes};
}
export async function verifyNativeProbeBinary({directory,native,source,run}){
  try{
    if(process.platform!=="linux"||process.arch!=="x64"||!anchor(source,run)||native?.scope!=="verified-linux-native-development-webview-not-installer"
      ||native.identifier!==identifier||native.platform!=="linux"||native.architecture!=="x64"||!isDeepStrictEqual(native.buildFeatures,nativeProbeFeatures)
      ||native.v2Verified!==true||native.capabilityVerified!==true||native.sessionUiVerified!==true||native.packagedPayloadVerified!==false||native.signedVerified!==false||native.releaseStatus!=="blocked"||native.licenseStatus!=="unverified"
      ||!isDeepStrictEqual(native.source,source)||!sameCandidateRun(native.candidateRun,run))return rejected("native-probe-binary-receipt");
    const root=resolve(directory),manifestPath=join(root,"manifest.json"),target=join(root,"native-dev-shell");
    if(await realpath(root)!==root||await realpath(manifestPath)!==manifestPath||!isDeepStrictEqual((await readdir(root)).sort(),["manifest.json","native-dev-shell"]))return rejected("native-probe-binary-layout");
    const st=await lstat(manifestPath);
    if(!st.isFile()||st.size<1||st.size>65536)return rejected("native-probe-binary-manifest");
    const bytes=await readFile(manifestPath),manifest=JSON.parse(bytes),binding=native.binaryPayload;
    if(!exact(manifest,fields)||manifest.schemaVersion!==1||manifest.scope!=="actual-native-development-probe-binary-not-release"||manifest.identifier!==identifier||manifest.platform!=="linux"||manifest.architecture!=="x64"
      ||!isDeepStrictEqual(manifest.buildFeatures,nativeProbeFeatures)||!isDeepStrictEqual(manifest.source,source)||!isDeepStrictEqual(manifest.candidateRun,native.candidateRun)
      ||manifest.packagedPayloadVerified!==false||manifest.signedVerified!==false||manifest.releaseStatus!=="blocked"||manifest.licenseStatus!=="unverified"
      ||!exact(manifest.binary,["bytes","sha256"])||!fileProof(manifest.binary)||!exact(binding,["binarySha256","bytes","manifestSha256"])
      ||binding.manifestSha256!==digest(bytes)||binding.binarySha256!==native.binarySha256||binding.binarySha256!==manifest.binary.sha256||binding.bytes!==manifest.binary.bytes)return rejected("native-probe-binary-binding");
    if(!same(await nativeProbeFileEvidence(target),manifest.binary))return rejected("native-probe-binary-digest");
    return {schemaVersion:1,status:"verified-actual-native-development-probe-bytes",scope:manifest.scope,source,candidateRun:native.candidateRun,identifier,platform:"linux",architecture:"x64",buildFeatures:nativeProbeFeatures,
      manifestSha256:binding.manifestSha256,binary:manifest.binary,nativeProbeBytesVerified:true,previousRealWebViewProbeVerified:true,nativeExecutionInAssembly:false,packagedPayloadVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  }catch(error){
    return rejected(typeof error?.message==="string"&&/^native-probe-binary-[a-z-]{1,30}$/.test(error.message)?error.message:"native-probe-binary-unreadable");
  }
}
