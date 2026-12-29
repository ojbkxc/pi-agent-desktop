import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile,lstat,mkdir,mkdtemp,open,readFile,realpath,rm,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pinnedNodeVersion,stageIndependentNodeBinary,verifyIndependentNodeBinary } from "./independent-node-binary.mjs";
const sha=b=>createHash("sha256").update(b).digest("hex");
const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"};
const linuxX64=process.platform==="linux"&&process.arch==="x64";
async function evidence(path){
  const h=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){h.update(chunk);bytes+=chunk.length;}
  return {bytes,sha256:h.digest("hex")};
}
function receipt(binary,version=process.versions.node){
  return {scope:"verified-partial-runtime-input-staging-not-app-payload",source,candidateRun:run,platform:"linux",architecture:"x64",reproductionStatus:"verified-two-source-stages",releaseStatus:"blocked",licenseStatus:"unverified",
    runtime:{node:{version}},files:[{path:"resources/node/node",sourcePath:"node-distribution/executable",original:binary,staged:binary,transform:null}]};
}
test("real local Node executable stages actual bytes and independently runs fixed offline proof; never treats local version as pinned CI", {skip:!linuxX64},async t=>{
  assert.equal(pinnedNodeVersion,"22.19.0");
  const dir=await mkdtemp(join(tmpdir(),"independent-node-test-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const stagedRoot=join(dir,"runtime"),directory=join(dir,"payload");
  await mkdir(join(stagedRoot,"resources/node"),{recursive:true});
  const actual=await realpath(process.execPath);
  const row=await evidence(actual);
  await copyFile(actual,join(stagedRoot,"resources/node/node"));
  const expectedVersion=process.versions.node;
  const runtime=receipt(row,expectedVersion),input={runtime,source,run,expectedVersion};
  runtime.nodeBinaryPayload=await stageIndependentNodeBinary({stagedRoot,destination:directory,...input});
  const downloaded=join(directory,"node"),beforeMode=(await lstat(downloaded)).mode;
  let dependentExecutable;
  const verified=await verifyIndependentNodeBinary({directory,...input,onVerifiedExecutable:async(executable,proof)=>{
    dependentExecutable=executable;
    assert.equal(proof.actualNodeExecutableVerified,true);assert.notEqual(executable,downloaded);
    assert.deepEqual(await evidence(executable),row);
  }});
  assert.ok(dependentExecutable);
  await assert.rejects(lstat(dependentExecutable),error=>error.code==="ENOENT");
  assert.equal(verified.status,"verified-actual-node-binary-offline-execution");
  assert.deepEqual(verified.binary,row);
  assert.equal(verified.version,expectedVersion);
  assert.equal(verified.abi,process.versions.modules);
  assert.equal(verified.actualNodeExecutableVerified,true);assert.equal(verified.offlineBuiltinProbeVerified,true);
  assert.equal(verified.payloadVerified,false);assert.equal(verified.releaseStatus,"blocked");
  assert.equal((await lstat(downloaded)).mode,beforeMode,"downloaded binary not chmod'd");
  assert.equal((await verifyIndependentNodeBinary({directory,...input,run:{runId:"456",attempt:"1"}})).status,"invalid-node-binary-evidence");
  if(expectedVersion!==pinnedNodeVersion)assert.equal((await verifyIndependentNodeBinary({directory,runtime,source,run})).code,"node-readback-host-version");
  const fd=await open(downloaded,"r+");
  try{const b=Buffer.alloc(1);await fd.read(b,0,1,4096);b[0]^=1;await fd.write(b,0,1,4096);}finally{await fd.close();}
  assert.equal((await verifyIndependentNodeBinary({directory,...input,onVerifiedExecutable:()=>{assert.fail("tampered binary must not reach hook");}})).code,"node-artifact-binary-mismatch");
  // Even a self-consistent altered manifest and runtime row cannot make
  // changed bytes executable: the fresh setup-node distribution is separate.
  const changed=await evidence(downloaded),forged=receipt(changed,expectedVersion);
  const manifest=JSON.parse(await readFile(join(directory,"manifest.json"),"utf8"));manifest.binary=changed;
  const bytes=Buffer.from(JSON.stringify(manifest));
  await writeFile(join(directory,"manifest.json"),bytes);
  forged.nodeBinaryPayload={manifestSha256:sha(bytes),binarySha256:changed.sha256,bytes:changed.bytes,version:expectedVersion};
  assert.equal((await verifyIndependentNodeBinary({directory,runtime:forged,source,run,expectedVersion})).code,"node-pinned-distribution-mismatch");
  console.log(JSON.stringify({fixture:"actual-local-node-not-pinned-CI",version:verified.version,binary:verified.binary,offlineBuiltinProbeVerified:true}));
});
test("receipt-only or fake layout never counts as a runnable Node payload", {skip:!linuxX64},async t=>{
  const directory=await mkdtemp(join(tmpdir(),"independent-node-empty-test-"));t.after(()=>rm(directory,{recursive:true,force:true}));
  const binary={bytes:128,sha256:"c".repeat(64)},runtime=receipt(binary),expectedVersion=process.versions.node;
  const manifest={schemaVersion:1,scope:"actual-independent-node-binary-not-app",source,candidateRun:run,platform:"linux",architecture:"x64",version:expectedVersion,binary,releaseStatus:"blocked",licenseStatus:"unverified"};
  const bytes=Buffer.from(JSON.stringify(manifest));
  await writeFile(join(directory,"manifest.json"),bytes);
  runtime.nodeBinaryPayload={manifestSha256:sha(bytes),binarySha256:binary.sha256,bytes:binary.bytes,version:expectedVersion};
  assert.equal((await verifyIndependentNodeBinary({directory,runtime,source,run,expectedVersion})).code,"node-artifact-layout");
  await writeFile(join(directory,"node"),"not an ELF");
  assert.equal((await verifyIndependentNodeBinary({directory,runtime,source,run,expectedVersion})).code,"node-pinned-distribution-mismatch");
});
