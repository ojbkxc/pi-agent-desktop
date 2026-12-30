import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { lstat,mkdir,mkdtemp,readFile,rm,symlink,writeFile } from "node:fs/promises";
import { dirname,join } from "node:path";
import { tmpdir } from "node:os";
import { stageNativeProbeBinary,verifyNativeProbeBinary } from "./independent-native-binary.mjs";
import { nativeEvidenceInputs,nativeSmokeEvidence } from "./independent-native-evidence.mjs";
const linux=process.platform==="linux"&&process.arch==="x64",source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"};
const sha=b=>createHash("sha256").update(b).digest("hex");
function syntheticELF(){
  const b=Buffer.alloc(96);
  b.set([0x7f,0x45,0x4c,0x46,2,1,1]);b.writeUInt16LE(2,16);b.writeUInt16LE(62,18);b.write("fixture only, never executed",64);return b;
}
test("actual byte artifact from fixed owned smoke path is bound to evidence and read back; synthetic ELF fixture not run",{skip:!linux},async t=>{
  const parent=await mkdtemp(join(tmpdir(),"pi-independent-native-smoke-"));t.after(()=>rm(parent,{recursive:true,force:true}));
  const binary=join(parent,".pi-agent-independent-development/cargo-target/debug/pi-agent-desktop"),destination=join(parent,"artifact");
  await mkdir(dirname(binary),{recursive:true});
  const bytes=syntheticELF();await writeFile(binary,bytes,{mode:0o700});
  const binaryPayload=await stageNativeProbeBinary({binary,destination,binarySha256:sha(bytes),source,run});
  // The full smoke receipt now requires a distinct no-probe artifact binding.
  // This unit test exercises the *probe* ELF byte transport only; its other
  // receipt fields are synthetic metadata, not proof of another real binary.
  const nonprobePayload={manifestSha256:sha("synthetic distinct nonprobe manifest"),binarySha256:sha("synthetic distinct nonprobe binary"),bytes:100};
  const input={v2Verified:true,capabilityVerified:true,sessionUiVerified:true,binarySha256:sha(bytes),binaryPayload,nonprobePayload,platform:"linux",architecture:"x64",run,inventory:{source,sourceStatus:"recorded",inputs:nativeEvidenceInputs.map(path=>({path,bytes:1,sha256:sha(bytes)}))}};
  assert.throws(()=>nativeSmokeEvidence({...input,nonprobePayload:undefined}),/native smoke evidence prerequisites failed/);
  assert.throws(()=>nativeSmokeEvidence({...input,nonprobePayload:{...nonprobePayload,binarySha256:sha(bytes)}}),/native smoke evidence prerequisites failed/);
  const native=nativeSmokeEvidence(input);
  assert.deepEqual(native.nonprobePayload,nonprobePayload);
  const result=await verifyNativeProbeBinary({directory:destination,native,source,run});
  assert.equal(result.status,"verified-actual-native-development-probe-bytes");
  assert.deepEqual(await readFile(join(destination,"native-dev-shell")),bytes);
  assert.equal((await lstat(join(destination,"native-dev-shell"))).mode&0o777,0o600);
  assert.equal(result.nativeExecutionInAssembly,false);assert.equal(result.packagedPayloadVerified,false);assert.equal(result.signedVerified,false);
  assert.equal((await verifyNativeProbeBinary({directory:destination,native,source,run:{runId:"456",attempt:"1"}})).code,"native-probe-binary-receipt");
  assert.equal((await verifyNativeProbeBinary({directory:destination,native:{...native,binaryPayload:{...binaryPayload,bytes:97}},source,run})).code,"native-probe-binary-binding");
  const body=Buffer.from(bytes);body[80]^=1;await writeFile(join(destination,"native-dev-shell"),body);
  assert.equal((await verifyNativeProbeBinary({directory:destination,native,source,run})).code,"native-probe-binary-digest");
  await rm(join(destination,"native-dev-shell"));await symlink(binary,join(destination,"native-dev-shell"));
  assert.equal((await verifyNativeProbeBinary({directory:destination,native,source,run})).code,"native-probe-binary-redirected");
});
test("native producer rejects non-ELF / external source even if its hash matches",{skip:!linux},async t=>{
  const parent=await mkdtemp(join(tmpdir(),"pi-independent-native-smoke-"));t.after(()=>rm(parent,{recursive:true,force:true}));
  const binary=join(parent,".pi-agent-independent-development/cargo-target/debug/pi-agent-desktop");
  await mkdir(dirname(binary),{recursive:true});const bytes=Buffer.alloc(64);await writeFile(binary,bytes);
  await assert.rejects(stageNativeProbeBinary({binary,destination:join(parent,"artifact"),binarySha256:sha(bytes),source,run}),/native-probe-binary-elf/);
  const outside=join(parent,"outside");await writeFile(outside,syntheticELF());
  await assert.rejects(stageNativeProbeBinary({binary:outside,destination:join(parent,"other"),binarySha256:sha(syntheticELF()),source,run}),/not in owned temp root/);
});
