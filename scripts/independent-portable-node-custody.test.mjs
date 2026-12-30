import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {copyFile,mkdtemp,mkdir,readFile,realpath,rm,stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {custodyTarget,verifyPortableNodeCustody,fixturePath,parseCustodyDiagnostics} from "./independent-portable-node-custody.mjs";
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
test("portable custody is architecture-specific and both real preassembly gates use extracted bytes",async()=>{
  assert.equal(custodyTarget("win32","x64"),"x86_64-pc-windows-msvc");
  assert.equal(custodyTarget("darwin","x64"),"x86_64-apple-darwin");
  assert.throws(()=>custodyTarget("darwin","arm64"),/platform/);
  assert.throws(()=>custodyTarget("freebsd","x64"),/platform/);
  for(const name of ["windows-native","macos-intel"]){
    const script=await readFile(new URL("./independent-"+name+"-preassembly.mjs",import.meta.url),"utf8");
    assert.match(script,/execution\.nativeCustody=await verifyPortableNodeCustody\(\{root,nodePath:join\(extracted,nodeRel\),nodeProof:node/);
    assert.match(script,/sourceProof:before\.inputs\.find\(row=>row\.path===custodyFixturePath\)/);
  }
  const source=await readFile(new URL("../"+fixturePath,import.meta.url),"utf8");
  assert.match(source,/AssignProcessToJobObject/);
  assert.match(source,/flags: 0x2000/);
  assert.match(source,/detached:process\.platform==='win32',windowsHide:process\.platform!=='win32'/);
  assert.match(source,/cmd\.creation_flags\(0x00000008\)/);
  assert.match(source,/cmd\.process_group\(0\)/);
  assert.match(source,/stop-descendant/);
  assert.match(source,/scope\.empty\(\)/);
  assert.match(source,/struct ProcessIdList/);
  assert.match(source,/scope\.exact_members\(&\[child\.0\.id\(\), descendant\]\)/);
  assert.match(source,/scope\.exact_members\(&\[\]\)/);
  assert.match(source,/CreateProcessW\(/);
  assert.match(source,/0x00000004/); // CREATE_SUSPENDED
  assert.ok(source.indexOf("Scope::admit_handle(process.0.process)")<source.indexOf("ResumeThread(process.0.thread)"));
  const host=await readFile(new URL("./independent-portable-node-custody.mjs",import.meta.url),"utf8");
  assert.match(host,/RUNNER_ENVIRONMENT!=="github-hosted"/);
  assert.match(host,/createNonprobeFixture/);
  assert.match(host,/GetFolderPath\("ApplicationData"\)/);
  assert.match(host,/GetFolderPath\("LocalApplicationData"\)/);
  assert.match(host,/for\(const path of known\)await missing\(path\)/);
  const app=await readFile(new URL("../src-tauri/src/lib.rs",import.meta.url),"utf8");
  assert.match(app,/AppDirectoriesOverride::Root\(profile\)/);
  assert.ok(app.indexOf("AppDirectoriesOverride::Root(profile)")<app.indexOf("let builder = tauri::Builder::default()"));
  const policy=await readFile(new URL("../src-tauri/src/windows_rehearsal_profile.rs",import.meta.url),"utf8");
  assert.match(policy,/file_attributes\(\) & 0x400/);
  assert.match(policy,/fs::create_dir\(&native\)/);
});
test("actual local extracted Node is contained, descendants reaped and loopback listener closed",{
  skip:process.env.PI_TEST_PORTABLE_NODE_CUSTODY!=="1",
  timeout:120000,
},async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),"pixh-portable-custody-test-")));
  try{
    await mkdir(join(root,"extracted"));
    const nodePath=join(root,"extracted","node");
    await copyFile(process.execPath,nodePath);
    const fixtureBytes=await readFile(new URL("../"+fixturePath,import.meta.url));
    const nodeProof={bytes:(await stat(nodePath)).size,sha256:sha(await readFile(nodePath))};
    const args={root,nodePath,nodeProof,sourceProof:{bytes:fixtureBytes.length,sha256:sha(fixtureBytes)},compilerEnvironment:process.env,nodeVersion:process.versions.node};
    await assert.rejects(verifyPortableNodeCustody({...args,sourceProof:{bytes:0,sha256:"0".repeat(64)}}),/source-fixture/);
    await assert.rejects(verifyPortableNodeCustody({...args,nodeProof:{...nodeProof,sha256:"0".repeat(64)}}),/source-node/);
    const result=await verifyPortableNodeCustody(args);
    assert.equal(result.actualContainedDescendantReaped,true);
    assert.equal(result.actualNativeChildTerminatedAndReaped,true);
    assert.equal(result.containmentEmpty,true);
    assert.equal(result.loopbackListenerClosed,true);
    assert.equal(result.negativeScopeRefusals,4);
    assert.equal(result.appOwnedLauncherVerified,false);
    assert.equal(result.fullNextSdkVerified,false);
    assert.equal(result.webViewVerified,false);
  }finally{await rm(root,{recursive:true,force:true});}
});

test("custody diagnostic parser emits only fixed stage and bounded Win32 operation/code, never raw paths",()=>{
  const parsed=parseCustodyDiagnostics("secret arbitrary path\nPIXH_CUSTODY_WIN32 assign-job 5\nPIXH_CUSTODY_WIN32 unexpected-secret 99\nPIXH_CUSTODY_WIN32 query-job 9999999999\nPIXH_CUSTODY_STAGE descendant-reaped\nPIXH_NATIVE_CUSTODY_REFUSED");
  assert.deepEqual(parsed,{stage:"descendant-reaped",win32:[{operation:"assign-job",code:5}]});
  assert.deepEqual(parseCustodyDiagnostics("PIXH_CUSTODY_STAGE token-secret"),{stage:"scope-or-unreported",win32:[]});
  assert.deepEqual(parseCustodyDiagnostics("PIXH_CUSTODY_MEMBERS 2 1 1 1 0\nPIXH_CUSTODY_STAGE descendant-membership"),{
    stage:"descendant-membership",win32:[],members:{expected:2,assigned:1,reported:1,active:1,expectedPresent:false}});
  assert.deepEqual(parseCustodyDiagnostics("PIXH_CUSTODY_MEMBERS 5 9999999999 1 1 0"),{stage:"scope-or-unreported",win32:[]});
  assert.deepEqual(parseCustodyDiagnostics("PIXH_CUSTODY_EXTRA system-conhost\nPIXH_CUSTODY_EXTRA C:\\secret\\conhost.exe\nPIXH_CUSTODY_EXTRA other"),{stage:"scope-or-unreported",win32:[],extraRoles:["system-conhost","other"]});
  assert.equal(parseCustodyDiagnostics("PIXH_CUSTODY_EXTRA same-node\n".repeat(10)).extraRoles.length,8);
});
