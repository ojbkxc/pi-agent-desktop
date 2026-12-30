import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdir,mkdtemp,chmod,writeFile,readFile,rm,symlink,unlink,link,lstat} from "node:fs/promises";
import {dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {readFileSync} from "node:fs";
import {buildOwnedSdkExecutionTransform,deriveOwnedInstalledLayout,deriveOwnedResourceStageInventory,verifyOwnedResourceStageReceipt,developmentLayout} from "./independent-development-assembly.mjs";
import {SDK_BUNDLE_ENTRY} from "./sdk-bundle.mjs";
import {pixhPlatformResources,pixhResourceLayoutSha256} from "./pixh-resource-layout.mjs";
import {rehearsePixhResourceStage,mappedResourcePath,projectPixhHelperMetadata,verifyPixhStageReceipt,admitPixhRuntimeSource} from "./pixh-resource-stage.mjs";
const hash=b=>createHash("sha256").update(b).digest("hex");
const readCommitted=path=>readFileSync(new URL("../"+path,import.meta.url));
const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"};
async function fixture(t){
  const parent=await mkdtemp(join(tmpdir(),"independent-standalone-byte-readback-"));
  t.after(()=>rm(parent,{recursive:true,force:true,maxRetries:5}));
  const execution=join(parent,"disposable-runtime"),attributionDirectory=join(parent,"attribution");
  await mkdir(execution,{mode:0o700});
  await mkdir(join(attributionDirectory,"texts"),{recursive:true,mode:0o700});
  const expected=new Map(),actual=new Map();
  // Tiny synthetic file bytes only; not a real Node executable. The real
  // candidate caller admits the separately verified ELF and full SDK/Next.
  const put=async(path,bytes,mode)=>{
    const full=join(execution,path);
    await mkdir(join(full,".."),{recursive:true,mode:0o700});
    await writeFile(full,bytes,{flag:"wx",mode});
    await chmod(full,mode);
    expected.set(path,{bytes:bytes.length,sha256:hash(bytes),mode});actual.set(path,bytes);
  };
  await put("resources/server/server.js",Buffer.from("synthetic server bytes\n"),0o600);
  await put("resources/server/node_modules/sdk/index.js",Buffer.from("synthetic locked SDK bytes\n"),0o644);
  await put("resources/node/node",Buffer.from("synthetic Node byte fixture, not executable program"),0o700);
  const notice=Buffer.from("synthetic original public notice text\n"),noticeSha=hash(notice),noticePath=`texts/${noticeSha}.txt`;
  await writeFile(join(attributionDirectory,noticePath),notice,{flag:"wx",mode:0o600});
  const manifest={schemaVersion:1,scope:"candidate-original-attribution-texts-not-built-payload",sourceAudit:{source},candidateRun:run,licenseStatus:"unverified",releaseStatus:"blocked",
    files:[{path:noticePath,bytes:notice.length,sha256:noticeSha}]};
  const manifestBytes=Buffer.from(JSON.stringify(manifest)+"\n");
  await writeFile(join(attributionDirectory,"manifest.json"),manifestBytes,{flag:"wx",mode:0o600});
  const verifiedAttribution={artifactStatus:"verified-source-candidate",source,manifestSha256:hash(manifestBytes),textFiles:1,totalBytes:notice.length,licenseStatus:"unverified",releaseStatus:"blocked"};
  const verifySource=async()=>{for(const [path,data] of actual){assert.deepEqual(await readFile(join(execution,path)),data);assert.equal((await lstat(join(execution,path))).mode&0o777,expected.get(path).mode);}};
  return {execution,expected,overlaySha256:"d".repeat(64),source,run,attributionDirectory,verifiedAttribution,readCommitted,verifySource,manifest,manifestBytes,actual};
}

test("real private staging reads back synthetic ordinary Linux bytes and real committed helper plist metadata",{skip:process.platform!=="linux"},async t=>{
  const f=await fixture(t),result=await rehearsePixhResourceStage(f);
  assert.equal(result.status,"verified-actual-pixh-private-resource-stage");
  assert.equal(result.resourceFiles,f.expected.size+2);
  assert.equal(result.runtimeFiles,f.expected.size);
  assert.equal(result.actualNodeSha256,f.expected.get("resources/node/node").sha256);
  assert.equal(result.linuxLayoutSha256,pixhResourceLayoutSha256("linux"));
  assert.equal(result.macLayoutSha256,pixhResourceLayoutSha256("macos"));
  assert.equal(result.macHelperMetadata.identifier,"com.ojbkxc.pixh");
  assert.equal(result.macHelperMetadata.actualPlistParsed,true);
  assert.equal(result.macHelperMetadata.executablePresent,false);
  assert.equal(result.compatibleComponentEvidence.publicComponentManifestProduced,false);
  assert.ok(result.inventory.every(row=>row.stagePath.startsWith("linux-x64/resources/pixh-candidate/")&&row.stagedMode===0o600));
  assert.equal(result.temporaryStageRemoved,true);assert.equal(result.installerVerified,false);assert.equal(result.publicVersionSelected,false);
  await f.verifySource();
  const nativeProbe={binary:{bytes:123}},verifiedNode={binary:f.expected.get("resources/node/node")};
  const overlay={overlayLayoutSha256:f.overlaySha256,files:f.expected.size+1,bytes:[...f.expected.values()].reduce((n,r)=>n+r.bytes,123)};
  const runtime={files:[{path:"resources/node/node",staged:verifiedNode.binary}]},trace={files:[{path:"server.js",...f.expected.get("resources/server/server.js")}]};
  const verify=stage=>verifyPixhStageReceipt({stage,source,run,overlay,nativeProbe,verifiedNode,attribution:f.manifest,verifiedAttribution:f.verifiedAttribution,runtime,trace,readCommitted});
  assert.equal(verify(result),true);
  for(const mutate of [
    s=>s.inventory[0].stagedMode=0o700,s=>s.inventory[0].sha256="0".repeat(64),
    s=>s.macHelperMetadata.identifier="com.abcwyc.pi-agent",s=>s.macHelperMetadata.executablePresent=true,
    s=>s.compatibleComponentEvidence.publicComponentManifestProduced=true,s=>s.npmRuntimeStaged=true,
    s=>s.publicVersionSelected=true,s=>s.linuxLayoutSha256="0".repeat(64),
  ]){const changed=structuredClone(result);mutate(changed);assert.equal(verify(changed),false);}
});
test("reject unadmitted path, source links and attribution mutation without touching original source",{skip:process.platform!=="linux"},async t=>{
  const f=await fixture(t),node=join(f.execution,"resources/node/node"),server=join(f.execution,"resources/server/server.js");
  await assert.rejects(rehearsePixhResourceStage({...f,expected:new Map([...f.expected,["resources/native-probe",f.expected.get("resources/node/node")]])}),/runtime-inventory/);
  await link(node,join(f.execution,"node-alias"));
  await assert.rejects(rehearsePixhResourceStage(f),/ordinary-file/);
  await unlink(join(f.execution,"node-alias"));
  await unlink(server);await symlink(node,server);
  await assert.rejects(rehearsePixhResourceStage({...f,verifySource:async()=>{}}),/redirected-source/);
  await unlink(server);await writeFile(server,f.actual.get("resources/server/server.js"),{mode:0o600});
  const textPath=join(f.attributionDirectory,f.manifest.files[0].path);
  await writeFile(textPath,"changed");
  await assert.rejects(rehearsePixhResourceStage(f),/source-row/);
  await f.verifySource();
});
test("maps only exact projected destinations and parses the committed helper template without any Mac executable",()=>{
  assert.equal(mappedResourcePath("resources/server/server.js",pixhPlatformResources("linux")),"linux-x64/resources/pixh-candidate/server/server.js");
  for(const path of ["resources/server/../other","resources/pixh-candidate/server.js","resources/Pi Agent Server.app/node","resources/node/node.exe/../../outside"])assert.throws(()=>mappedResourcePath(path,pixhPlatformResources("linux")),/destination/);
  const template=readCommitted("desktop/server-helper-Info.plist");
  const plist=projectPixhHelperMetadata(template).toString("utf8");
  assert.match(plist,/com\.ojbkxc\.pixh/);assert.match(plist,/PIXH Server/);
  assert.doesNotMatch(plist,/com\.abcwyc\.pi-agent|Pi Agent Server/);
  assert.throws(()=>projectPixhHelperMetadata(Buffer.from(template.toString("utf8").replaceAll("com.abcwyc.pi-agent","example.wrong"))),/helper-plist/);
});

test("physical stage consumer receives exact mapped non-executable runtime and attribution bytes within custody; post-consumption mutation fails", {skip:process.platform!=="linux"},async t=>{
  const f=await fixture(t);
  let stagePath,seen,expired;
  const result=await rehearsePixhResourceStage({...f,consumeRuntime:async handle=>{
    expired=handle;
    const {paths,binding,verifyStage}=admitPixhRuntimeSource(handle,f.expected);
    assert.throws(()=>admitPixhRuntimeSource({...handle},f.expected),/runtime-consumer-custody/);
    handle.paths.set("resources/server/server.js",join(f.execution,"resources/server/server.js"));
    assert.notEqual(admitPixhRuntimeSource(handle,f.expected).paths.get("resources/server/server.js"),join(f.execution,"resources/server/server.js"));
    seen=binding;
    assert.deepEqual([...paths.keys()].sort(),[...f.expected.keys(),"resources/notices/source-attribution-manifest.json","resources/notices/"+f.manifest.files[0].path].sort());
    assert.equal(binding.scope,"physical-pixh-linux-stage-with-notices");
    assert.equal(binding.noticesInstalled,true);
    assert.equal(binding.publicIdentityActivated,false);
    for(const [destination,path] of paths){
      assert.ok(path.endsWith("/"+mappedResourcePath(destination,pixhPlatformResources("linux"))));
      assert.notEqual(path,join(f.execution,destination));
      const originalPath=destination==="resources/notices/source-attribution-manifest.json"?join(f.attributionDirectory,"manifest.json"):
        destination.startsWith("resources/notices/")?join(f.attributionDirectory,destination.slice("resources/notices/".length)):join(f.execution,destination);
      assert.deepEqual(await readFile(path),await readFile(originalPath));
      const staged=await lstat(path),original=await lstat(originalPath);
      assert.equal(staged.mode&0o777,0o600);
      assert.equal(staged.nlink,1);
      assert.ok(staged.dev!==original.dev||staged.ino!==original.ino);
      stagePath=path;
    }
    await verifyStage();
  }});
  assert.throws(()=>admitPixhRuntimeSource(expired,f.expected),/runtime-consumer-custody/);
  assert.equal(seen.resourceInventorySha256,result.resourceInventorySha256);
  assert.equal(seen.runtimeBytes,result.runtimeBytes);
  assert.equal(seen.runtimeFiles,result.runtimeFiles);
  await assert.rejects(lstat(stagePath),{code:"ENOENT"});
  await assert.rejects(rehearsePixhResourceStage({...f,consumeRuntime:async ({paths})=>{
    await writeFile(paths.get("resources/server/server.js"),"tampered stage");
  }}),/stage-readback/);
  await f.verifySource();
});

// Actual stage copy/custody for the pinned three-file transformation. Fake
// Node/launcher fixture bytes and no source-owned prompt are executed here;
// the hosted candidate supplies that distinct prerequisite before staging.
test("actual owned variant resource stage uses fresh physical custody and leaves compatible bytes restored",{skip:process.platform!=="linux"},async t=>{
 const f=await fixture(t),sdk=new URL("../node_modules/@earendil-works/",import.meta.url),session=await readFile(new URL("pi-coding-agent/dist/core/agent-session.js",sdk)),core=await readFile(new URL("pi-agent-core/dist/agent.js",sdk)),manifest=await readFile(new URL("pi-coding-agent/package.json",sdk));
 const compat=JSON.parse(manifest),conditions={...compat.exports["."]};delete conditions.types;compat.exports["."]={...conditions,import:SDK_BUNDLE_ENTRY};compat.main=SDK_BUNDLE_ENTRY;delete compat.types;delete compat.typings;
 const originals=[Buffer.from(JSON.stringify(compat,null,2)+"\n"),session,core],replacement=buildOwnedSdkExecutionTransform(session,core,manifest),prefix="resources/server/node_modules/@earendil-works/",paths=[prefix+"pi-coding-agent/package.json",prefix+"pi-coding-agent/dist/core/agent-session.js",prefix+"pi-agent-core/dist/agent.js"];
 for(let i=0;i<paths.length;i++){const file=join(f.execution,paths[i]),bytes=originals[i];await mkdir(dirname(file),{recursive:true,mode:0o700});await writeFile(file,bytes,{flag:"wx",mode:0o600});f.actual.set(paths[i],bytes);f.expected.set(paths[i],{bytes:bytes.length,sha256:hash(bytes),mode:0o600});}
 const nativeBytes=Buffer.from("nonexecutable native fixture"),verifiedNative={nativeProbeBytesVerified:true,source,candidateRun:run,binary:{bytes:nativeBytes.length,sha256:hash(nativeBytes)}},base=new Map(f.expected);base.set(developmentLayout.native,{...verifiedNative.binary,mode:0o600});
 const canonical=map=>[...map.keys()].sort().map(path=>({path,...map.get(path)})),overlayEvidence={files:base.size,bytes:[...base.values()].reduce((n,row)=>n+row.bytes,0),overlayLayoutSha256:hash(JSON.stringify(canonical(base)))};
 const compatibleStage=await rehearsePixhResourceStage({...f,overlaySha256:overlayEvidence.overlayLayoutSha256}),plan=deriveOwnedInstalledLayout(base,overlayEvidence,originals,replacement),plannedStage=deriveOwnedResourceStageInventory({compatibleStage,overlayEvidence,verifiedNative,plan});
 let expired,stageFile,actualLiveStageVerified=false;
 try{
   for(let i=0;i<paths.length;i++){await writeFile(join(f.execution,paths[i]),replacement[i]);f.actual.set(paths[i],replacement[i]);f.expected.set(paths[i],plan.changed[i].owned);}
   const physicalStage=await rehearsePixhResourceStage({...f,overlaySha256:plan.ownedLayoutSha256,consumeRuntime:async handle=>{
     expired=handle;const admitted=admitPixhRuntimeSource(handle,f.expected);
     assert.equal(admitted.binding.resourceInventorySha256,plannedStage.resourceInventorySha256);stageFile=admitted.paths.get(paths[0]);
     assert.deepEqual(await readFile(stageFile),replacement[0]);await admitted.verifyStage();actualLiveStageVerified=true;
   }});
   const transcriptSha256=hash("synthetic aggregate-only transcript binding"),owned={changed:plan.changed,ownedLayoutSha256:plan.ownedLayoutSha256,ownedPromptExecution:{appPrompt:{transcriptSha256},coldReadback:{transcriptSha256}},ownedResourceStage:{schemaVersion:1,status:"verified-actual-private-owned-resource-stage",scope:"owned-layout-physical-resources-not-installed",baseLayoutSha256:plan.baseLayoutSha256,ownedLayoutSha256:plan.ownedLayoutSha256,promptTranscriptSha256:transcriptSha256,actualLiveStageVerified,stagedAfterColdReadback:true,productionExecutionAuthorized:false,materializerInvoked:false,physicalStage}};
   assert.equal(verifyOwnedResourceStageReceipt({compatibleStage,overlayEvidence,verifiedNative,owned}),true);
   assert.throws(()=>admitPixhRuntimeSource(expired,f.expected),/runtime-consumer-custody/);await assert.rejects(lstat(stageFile),{code:"ENOENT"});
 }finally{for(let i=0;i<paths.length;i++){await writeFile(join(f.execution,paths[i]),originals[i]);f.actual.set(paths[i],originals[i]);f.expected.set(paths[i],plan.changed[i].before);}}
 await f.verifySource();assert.deepEqual(canonical(base),canonical(new Map([...f.expected,[developmentLayout.native,{...verifiedNative.binary,mode:0o600}]])));
});
