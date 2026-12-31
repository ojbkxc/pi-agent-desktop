import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {lstat,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {parseMachO64X64,macExecutionEvidence,macNativeSdkArgs,macTarInventory,privateMacParentPlist,privateMacHelperPlist,extractPrivateMacTar,macNativePythonInvocation,plist,macProfileDiagnostic,macOfflineVersionEnv} from "./independent-macos-intel-preassembly.mjs";
test("offline Mac version probes suppress the compile cache even when the CLI explicitly enables it",{skip:process.platform==="win32"||Number(process.versions.node.split(".")[0])<22},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"pixh-cli-cache-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const home=join(dir,"home"),temp=join(home,"tmp"),fixture=join(dir,"module.cjs");
  await mkdir(temp,{recursive:true});await writeFile(fixture,"module.exports=42;");
  const base={HOME:home,TMPDIR:temp,NODE_DISABLE_COMPILE_CACHE:"0"};
  const env=macOfflineVersionEnv(base);assert.equal(base.NODE_DISABLE_COMPILE_CACHE,"0");
  const child=spawnSync(process.execPath,["-e",
    'const m=require("node:module");if(m.enableCompileCache().status!==m.constants.compileCacheStatus.DISABLED||require(process.argv[1])!==42)process.exit(1)',fixture],{cwd:dir,env,encoding:"utf8",timeout:10000});
  assert.equal(child.status,0,child.stderr);assert.equal(child.signal,null);assert.deepEqual(await readdir(temp),[]);
});
function macho(){
  const b=Buffer.alloc(72);b.writeUInt32LE(0xfeedfacf,0);b.writeUInt32LE(0x01000007,4);b.writeUInt32LE(2,12);
  b.writeUInt32LE(2,16);b.writeUInt32LE(40,20);b.writeUInt32LE(0x32,32);b.writeUInt32LE(24,36);b.writeUInt32LE(1,40);
  b.writeUInt32LE(11<<16,44);b.writeUInt32LE((26<<16)+(2<<8),48);
  b.writeUInt32LE(0x1d,56);b.writeUInt32LE(16,60);b.writeUInt32LE(1000,64);b.writeUInt32LE(512,68);return b;
}
test("Mach-O parser requires thin executable Intel x64 and exact bounded SDK metadata; signature directory is not signature verification",()=>{
  assert.deepEqual(parseMachO64X64(macho()),{format:"thin-Mach-O-64",architecture:"x86_64",fileType:"executable",minimumOs:"11.0.0",sdk:"26.2.0",codeSignatureTablePresent:true,signatureVerified:false,notarizationVerified:false});
  for(const mutate of [b=>b.writeUInt32LE(0x0100000c,4),b=>b.writeUInt32LE(0xcafebabe,0),b=>b.writeUInt32LE(1,12),b=>b.writeUInt32LE(2,40),b=>b.writeUInt32LE(64,36),b=>b.writeUInt32LE(0,68)]){
    const b=macho();mutate(b);assert.throws(()=>parseMachO64X64(b),/macos-intel-preassembly-mach-o/);
  }
});
test("SDK26 actual x64 runner receipt distinguishes Rosetta and unknown translation without claiming physical Intel hardware",()=>{
  const base={platform:"darwin",architecture:"x64",node:"22.19.0",sdk:"26.2"};
  assert.equal(macExecutionEvidence({...base,translated:"1"}).rosetta,"translated");
  assert.equal(macExecutionEvidence({...base,translated:""}).rosetta,"not-reported");
  assert.equal(macExecutionEvidence({...base,translated:"0"}).physicalIntelHardwareVerified,false);
  for(const change of [{sdk:"15.6"},{architecture:"arm64"},{platform:"linux"},{node:"24.0.0"},{translated:"unknown"}])assert.throws(()=>macExecutionEvidence({...base,translated:"1",...change}),/runner-sdk-architecture/);
});
test("private helper uses same independent development ID as parent, never reserved public ID; archive rows reject links and off-root paths",()=>{
  assert.equal(privateMacParentPlist.CFBundleIdentifier,"com.ojbkxc.pi-agent-independent-dev");
  assert.equal(privateMacHelperPlist.CFBundleIdentifier,privateMacParentPlist.CFBundleIdentifier);
  assert.equal(privateMacHelperPlist.CFBundleExecutable,"node");assert.equal(privateMacHelperPlist.LSBackgroundOnly,true);
  const row=path=>({path,bytes:1,sha256:createHash("sha256").update("x").digest("hex"),mode:0o600});
  assert.ok(macTarInventory([row("PIXH Development Rehearsal.app/Contents/Info.plist")]).some(x=>x.path==="PIXH Development Rehearsal.app"&&x.mode===0o700));
  assert.throws(()=>macTarInventory([row("other.app/Contents/file")]),/archive-row/);
  assert.throws(()=>macTarInventory([row("PIXH Development Rehearsal.app/Contents/../file")]),/inventory-row/);
});
test("actual macOS26 x64 CI gate and archive custody use no public installer/signing/WebView claim",()=>{
  const y=readFileSync(new URL("../.github/workflows/independent-macos.yml",import.meta.url),"utf8");
  const job=y.slice(y.indexOf("  macos-intel-native-preassembly:"));
  assert.match(job,/runs-on: macos-26-intel\s*\n/);assert.match(job,/architecture: x64/);assert.match(job,/targets: x86_64-apple-darwin/);
  assert.match(job,/cargo fetch --manifest-path src-tauri\/Cargo.toml --locked --target x86_64-apple-darwin/);
  assert.match(job,/node scripts\/independent-macos-intel-preassembly\.mjs/);
  assert.ok(job.indexOf("node scripts/independent-macos-intel-preassembly.mjs")<job.indexOf("npm ci"));
  assert.match(job,/node scripts\/independent-standalone-trace\.mjs --macos-intel-private/);
  assert.match(job,/independent-macos-intel-standalone-payload-/);
  assert.doesNotMatch(job,/tauri build|signing_private_key|publish-release|notarytool/i);
  const script=readFileSync(new URL("./independent-macos-intel-preassembly.mjs",import.meta.url),"utf8");
  assert.match(script,/\/usr\/bin\/arch.*sysctl\.proc_translated/);assert.match(script,/tar\.getmembers\(\)/);assert.match(script,/os\.O_EXCL\|os\.O_NOFOLLOW/);
  assert.match(script,/actualNativeMacWebViewLaunched:false/);assert.match(script,/appOwnedMacServerLaunched:false/);
});

test("actual generic POSIX tar fixture is independently extracted by fixed parser; no macOS/native claim",{skip:process.platform==="win32"},async t=>{
  const root=await mkdtemp(join(tmpdir(),"pixh-generic-tar-test-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,"source"),archive=join(root,"fixture.tar.gz"),extracted=join(root,"selected"),inventoryPath=join(root,"inventory.json");
  const path="PIXH Development Rehearsal.app/Contents/Info.plist",bytes=Buffer.from("synthetic POSIX archive fixture");
  await mkdir(dirname(join(source,path)),{recursive:true,mode:0o700});await writeFile(join(source,path),bytes,{mode:0o600,flag:"wx"});
  const rows=macTarInventory([{path,bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),mode:0o600}]);
  await writeFile(inventoryPath,JSON.stringify(rows));
  const r=spawnSync("/usr/bin/tar",["-czf",archive,"-C",source,"PIXH Development Rehearsal.app"],{env:{PATH:"/usr/bin:/bin",COPYFILE_DISABLE:"1"},encoding:"utf8"});
  assert.equal(r.status,0,r.stderr);
  extractPrivateMacTar({archive,inventoryPath,extracted,cwd:root});
  assert.deepEqual(await readFile(join(extracted,path)),bytes);assert.equal((await lstat(join(extracted,path))).mode&0o777,0o600);
  const changed=structuredClone(rows);changed.find(r=>r.path===path).bytes++;
  await writeFile(inventoryPath,JSON.stringify(changed));
  assert.throws(()=>extractPrivateMacTar({archive,inventoryPath,extracted:join(root,"refused"),cwd:root}),/tar-extract/);
});

test("SDK queries use actual native macOS runner architecture, not x64 Rosetta tool startup",()=>{
  assert.deepEqual(macNativeSdkArgs("ARM64","--show-sdk-version"),["-arm64","/usr/bin/xcrun","--sdk","macosx","--show-sdk-version"]);
  assert.deepEqual(macNativeSdkArgs("X64","--show-sdk-path"),["-x86_64","/usr/bin/xcrun","--sdk","macosx","--show-sdk-path"]);
  assert.throws(()=>macNativeSdkArgs("X86","--show-sdk-version"),/scope/);
  assert.throws(()=>macNativeSdkArgs("ARM64","--find"),/scope/);
});


test("plist and tar use fixed native Python architecture; exact committed plist parses and round-trips",{skip:process.platform==="win32"},t=>{
  const args=["-I","-S","-c","fixed-parser"];
  assert.deepEqual(macNativePythonInvocation("darwin","ARM64",args),{exe:"/usr/bin/arch",args:["-arm64","/usr/bin/python3",...args]});
  assert.deepEqual(macNativePythonInvocation("darwin","X64",args),{exe:"/usr/bin/arch",args:["-x86_64","/usr/bin/python3",...args]});
  assert.throws(()=>macNativePythonInvocation("darwin","UNKNOWN",args),/runner-python-tool-scope/);
  const source=readFileSync(new URL("../desktop/server-helper-Info.plist",import.meta.url));
  assert.equal(plist("template",source).toString(),"TEMPLATE_ADMITTED");
  for(const spec of [privateMacParentPlist,privateMacHelperPlist]){
    const xml=plist("project",JSON.stringify(spec));
    assert.equal(xml.subarray(0,5).toString(),"<?xml");
    assert.deepEqual(JSON.parse(plist("read",xml).toString()),spec);
  }
  const diagnostic=t.mock.method(console,"error",()=>{});
  assert.throws(()=>plist("template",source.toString().replaceAll("com.abcwyc.pi-agent","com.unsafe.other")),/plist-template/);
  assert.equal(diagnostic.mock.callCount(),1);
  assert.deepEqual(JSON.parse(diagnostic.mock.calls[0].arguments[0]),{phase:"macos-intel-plist-template",exitCode:3,signal:null,errorCode:null});
  assert.throws(()=>plist("unknown",source),/plist-operation/);
});

test("Mac native profile diagnostics are bounded fixed classes and do not expose unknown names",()=>{
  assert.deepEqual(macProfileDiagnostic("npm-version","home/.npm/_logs","_cacache","directory",3),{phase:"macos-native-profile",step:"npm-version",parentClass:"npm-logs",entryClass:"npm-cache",kind:"directory",visited:3});
  const value=macProfileDiagnostic("synthetic-secret-phase","/private/unknown-secret-parent","unknown-secret-file","unknown-secret-kind",4097);
  assert.deepEqual(value,{phase:"macos-native-profile",step:"other",parentClass:"other",entryClass:"other",kind:"other",visited:null});
  assert.doesNotMatch(JSON.stringify(value),/secret|private\//);
});
test("Mac native profile snapshots classify each runtime phase without relaxing original baseline",()=>{
  const s=readFileSync(new URL("./independent-macos-intel-preassembly.mjs",import.meta.url),"utf8");
  for(const phrase of ['await profileSnapshot("prepared")','await profileSnapshot("node-version")','await profileSnapshot(cli+"-version")','const before=await profileSnapshot("before-native-refusals")','await profileSnapshot(c.name)','const observed=await profileSnapshot("after-native-refusals")','if(!equal(observed,before)||nativeMode!==0o700','throw fail("unexpected-profile-output")'])assert.ok(s.includes(phrase),phrase);
  assert.ok(s.indexOf('await profileSnapshot("prepared")')<s.indexOf('checkVersion(nodePath,["--require",guard,"-e"'));
});
