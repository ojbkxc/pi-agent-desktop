/** Actual Node executable evidence only. Independently match the runner's
 * pinned Node before executing any artifact bytes; no app/provider/installer. */
import { createHash } from "node:crypto";
import { constants,createReadStream } from "node:fs";
import { chmod,copyFile,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rm,writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join,resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameCandidateRun } from "./independent-evidence-run.mjs";

const limit=256*1024*1024;
const sha=/^[a-f0-9]{64}$/;
const commit=/^[a-f0-9]{40,64}$/;
export const pinnedNodeVersion="22.19.0";
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const exact=(obj,keys)=>obj&&typeof obj==="object"&&!Array.isArray(obj)&&isDeepStrictEqual(Object.keys(obj).sort(),keys);
const fileProof=row=>row&&sha.test(row.sha256)&&Number.isSafeInteger(row.bytes)&&row.bytes>0&&row.bytes<=limit;
const same=(a,b)=>fileProof(a)&&fileProof(b)&&a.bytes===b.bytes&&a.sha256===b.sha256;
const rejected=code=>({schemaVersion:1,status:"invalid-node-binary-evidence",code,actualNodeExecutableVerified:false,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"});
const manifestFields=["schemaVersion","scope","source","candidateRun","platform","architecture","version","binary","releaseStatus","licenseStatus"].sort();

async function executableEvidence(path){
  if(await realpath(path)!==path)throw new Error("redirected Node executable");
  const st=await lstat(path);
  if(!st.isFile()||st.size<64||st.size>limit)throw new Error("invalid Node executable size");
  const fd=await open(path,"r");
  try{
    const header=Buffer.alloc(64);
    const result=await fd.read(header,0,header.length,0);
    // Linux x64 ELF executable (PIE is ET_DYN). No cross-arch or script
    // substitutes can be admitted as the runtime.
    if(result.bytesRead!==64||!header.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46]))||header[4]!==2||header[5]!==1||header.readUInt16LE(18)!==62||![2,3].includes(header.readUInt16LE(16)))throw new Error("invalid Node ELF target");
  }finally{await fd.close();}
  const hash=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;if(bytes>limit)throw new Error("Node executable exceeded bound");hash.update(chunk);}
  if(bytes!==st.size)throw new Error("Node executable changed while reading");
  return {bytes,sha256:hash.digest("hex")};
}
function runtimeProof(runtime,source,run,version){
  if(runtime?.scope!=="verified-partial-runtime-input-staging-not-app-payload"||runtime.releaseStatus!=="blocked"||runtime.licenseStatus!=="unverified"
    ||runtime.platform!=="linux"||runtime.architecture!=="x64"||runtime.reproductionStatus!=="verified-two-source-stages"
    ||runtime.runtime?.node?.version!==version||!isDeepStrictEqual(runtime.source,source)||source?.status!=="clean"||!commit.test(source.commitSha)||!commit.test(source.treeSha)
    ||!sameCandidateRun(runtime.candidateRun,run))throw new Error("Node runtime receipt prerequisites");
  const files=runtime.files.filter(row=>row.path==="resources/node/node");
  if(files.length!==1||files[0].sourcePath!=="node-distribution/executable"||files[0].transform!==null||!same(files[0].original,files[0].staged))throw new Error("Node runtime row missing");
  return files[0].staged;
}
export async function stageIndependentNodeBinary({stagedRoot,destination,runtime,source,run,expectedVersion=pinnedNodeVersion}){
  if(process.platform!=="linux"||process.arch!=="x64"||process.versions.node!==expectedVersion)throw new Error("wrong Node build host/version");
  const expected=runtimeProof(runtime,source,run,expectedVersion);
  const root=resolve(stagedRoot),binary=join(root,"resources/node/node");
  if(await realpath(root)!==root||!same(await executableEvidence(binary),expected))throw new Error("Node stage/receipt mismatch");
  // The producer's actual runtime input must also match its live Node binary.
  if(!same(await executableEvidence(await realpath(process.execPath)),expected))throw new Error("Node source executable mismatch");
  await mkdir(destination);
  const target=join(destination,"node");
  await copyFile(binary,target,constants.COPYFILE_EXCL);
  if(!same(await executableEvidence(target),expected))throw new Error("Node artifact copy mismatch");
  const manifest={schemaVersion:1,scope:"actual-independent-node-binary-not-app",source,candidateRun:runtime.candidateRun,platform:"linux",architecture:"x64",version:expectedVersion,binary:expected,releaseStatus:"blocked",licenseStatus:"unverified"};
  const bytes=Buffer.from(`${JSON.stringify(manifest,null,2)}\n`);
  await writeFile(join(destination,"manifest.json"),bytes,{flag:"wx"});
  return {manifestSha256:digest(bytes),binarySha256:expected.sha256,bytes:expected.bytes,version:expectedVersion};
}
const challenge="pi-independent-node-executable-proof-v1";
const probe=`
  import { createHash } from 'node:crypto';
  import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
  import { join } from 'node:path';
  const marker=${JSON.stringify(challenge)};
  const file=join(process.cwd(),'probe.txt');
  writeFileSync(file,marker,{flag:'wx',mode:0o600});
  const bytes=readFileSync(file);unlinkSync(file);
  console.log(JSON.stringify({platform:process.platform,architecture:process.arch,version:process.versions.node,
    executable:process.execPath,abi:process.versions.modules,challengeSha256:createHash('sha256').update(bytes).digest('hex')}));
`;

export async function verifyIndependentNodeBinary({directory,runtime,source,run,expectedVersion=pinnedNodeVersion,onVerifiedExecutable}){
  let scratch;
  try{
    if(process.platform!=="linux"||process.arch!=="x64"||process.versions.node!==expectedVersion)return rejected("node-readback-host-version");
    const expected=runtimeProof(runtime,source,run,expectedVersion);
    const root=resolve(directory),manifestPath=join(root,"manifest.json"),binary=join(root,"node");
    if(await realpath(root)!==root||await realpath(manifestPath)!==manifestPath||!isDeepStrictEqual((await readdir(root)).sort(),["manifest.json","node"]))return rejected("node-artifact-layout");
    const info=await lstat(manifestPath);
    if(!info.isFile()||info.size<1||info.size>65536)return rejected("node-artifact-manifest-size");
    const bytes=await readFile(manifestPath),manifest=JSON.parse(bytes);
    if(!exact(manifest,manifestFields)||manifest.schemaVersion!==1||manifest.scope!=="actual-independent-node-binary-not-app"||manifest.releaseStatus!=="blocked"||manifest.licenseStatus!=="unverified"
      ||manifest.platform!=="linux"||manifest.architecture!=="x64"||manifest.version!==expectedVersion||!isDeepStrictEqual(manifest.source,source)
      ||!isDeepStrictEqual(manifest.candidateRun,runtime.candidateRun)||!sameCandidateRun(manifest.candidateRun,run)||!exact(manifest.binary,["bytes","sha256"])||!same(manifest.binary,expected))return rejected("node-artifact-source-or-scope");
    const binding=runtime.nodeBinaryPayload;
    if(!exact(binding,["binarySha256","bytes","manifestSha256","version"])||!sha.test(binding.manifestSha256)||binding.manifestSha256!==digest(bytes)||binding.binarySha256!==expected.sha256||binding.bytes!==expected.bytes||binding.version!==expectedVersion)return rejected("node-artifact-binding-mismatch");
    // The trusted setup-node executable is an independent digest anchor. DO
    // NOT execute a downloaded binary merely because its own receipt agrees.
    const trusted=await executableEvidence(await realpath(process.execPath));
    if(!same(trusted,expected))return rejected("node-pinned-distribution-mismatch");
    let actual;
    try{actual=await executableEvidence(binary);}catch{return rejected("node-artifact-binary-format");}
    if(!same(actual,expected))return rejected("node-artifact-binary-mismatch");
    scratch=await mkdtemp(join(await realpath(tmpdir()),"independent-node-byte-probe-"));
    const executable=join(scratch,"node");
    await copyFile(binary,executable,constants.COPYFILE_EXCL);
    if(!same(await executableEvidence(executable),trusted))return rejected("node-private-executable-copy-mismatch");
    await chmod(executable,0o700);
    const result=spawnSync(executable,["--no-addons","--input-type=module","--eval",probe],{cwd:scratch,
      env:{HOME:scratch,TMPDIR:scratch,LANG:"C",TZ:"UTC"},encoding:"utf8",maxBuffer:65536,timeout:10000,killSignal:"SIGKILL"});
    if(result.status!==0||result.signal||result.error||result.stderr!=="")return rejected("node-offline-execution-failed");
    const output=JSON.parse(result.stdout);
    if(!exact(output,["abi","architecture","challengeSha256","executable","platform","version"])||output.executable!==executable||output.platform!=="linux"||output.architecture!=="x64"||output.version!==expectedVersion||output.abi!==process.versions.modules
      ||output.challengeSha256!==digest(Buffer.from(challenge))||!isDeepStrictEqual(await readdir(scratch),["node"])||!same(await executableEvidence(executable),trusted))return rejected("node-offline-execution-proof-mismatch");
    // Cleanup before reporting success. No private path or environment value
    // is returned; original downloaded bytes are never chmod'd or executed.
    const evidence={schemaVersion:1,status:"verified-actual-node-binary-offline-execution",scope:manifest.scope,source,candidateRun:manifest.candidateRun,manifestSha256:binding.manifestSha256,
      platform:"linux",architecture:"x64",version:expectedVersion,abi:output.abi,binary:expected,trustedPinnedDistributionMatched:true,actualNodeExecutableVerified:true,offlineBuiltinProbeVerified:true,
      payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
    // The only production caller of this optional internal hook is the fixed
    // same-run standalone readback. It receives a verified private executable
    // after the independent pinned-distribution and offline-probe checks.
    if(onVerifiedExecutable){
      await onVerifiedExecutable(executable,evidence);
      if(!same(await executableEvidence(executable),trusted)||!isDeepStrictEqual(await readdir(scratch),["node"]))return rejected("node-dependent-probe-mutated-executable");
    }
    await rm(scratch,{recursive:true,force:false});scratch=null;
    return evidence;
  }catch{return rejected("unreadable-or-malformed-node-artifact");}
  finally{if(scratch)await rm(scratch,{recursive:true,force:true});}
}
