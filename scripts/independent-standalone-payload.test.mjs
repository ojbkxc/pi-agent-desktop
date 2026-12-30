import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import { mkdir,mkdtemp,readFile,rm,symlink,writeFile } from "node:fs/promises";
import { dirname,join } from "node:path";
import { tmpdir } from "node:os";
import { stageStandalonePayload,prepareStandalonePayloadReadback,overlayVerifiedWebAssets,verifyStandalonePayloadReadback,corroborateStandaloneRuntimeInputs } from "./independent-standalone-payload.mjs";
import { stageIndependentWebAssets,verifyIndependentWebAssets } from "./independent-web-assets.mjs";
import { runtimeProbe,validateRuntimeProbeOptions,classifyRuntimeProbeFailure,parseWindowsStandaloneDiagnostics,parseWindowsStartupEvidence,countWindowsIdentityFailure } from "./independent-standalone-probe.mjs";
import { createServer } from "node:http";
const hash=b=>({bytes:b.length,sha256:createHash("sha256").update(b).digest("hex")});
const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"};
const linux=process.platform==="linux"&&process.arch==="x64";
async function fixture(t,platform="linux"){
  const dir=await mkdtemp(join(tmpdir(),"independent-standalone-small-fixture-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,"build"),standalone=join(root,".next-desktop/standalone"),directory=join(dir,"payload"),assetsDirectory=join(dir,"assets"),destination=join(dir,"private-server");
  const put=async(base,path,value)=>{const file=join(base,path);await mkdir(dirname(file),{recursive:true});await writeFile(file,value);};
  const server=Buffer.from(`
    const http=require("node:http"),fs=require("node:fs");
    const server=http.createServer((req,res)=>{
      if(req.url==="/api/desktop/identity"){res.writeHead(204,{"x-pi-desktop-instance":process.env.PI_DESKTOP_INSTANCE_ID});res.end();}
      else if(req.url==="/api/updates?refresh=1"&&req.headers["x-pi-desktop-token"]===process.env.PI_DESKTOP_API_TOKEN){res.writeHead(403,{"content-type":"application/json"});res.end(JSON.stringify({error:"Independent development has no configured release feed"}));}
      else if(req.url==="/_next/static/chunks/app.js"){res.end(fs.readFileSync(".next-desktop/static/chunks/app.js"));}
      else if(req.url==="/provider-icons.svg"){res.end(fs.readFileSync("public/provider-icons.svg"));}
      else{res.writeHead(404);res.end();}
    });
    server.listen(Number(process.env.PORT),"127.0.0.1");
  `);
  const data={
    "server.js":server,
    "package.json":Buffer.from('{"type":"commonjs"}'),
    ".next-desktop/BUILD_ID":Buffer.from("fixture-build"),
    ".next-desktop/server/app.js":Buffer.from("compiled-fixture-not-Next"),
    "node_modules/dependency/package.json":Buffer.from('{"name":"dependency","version":"1.0.0"}'),
    "node_modules/dependency/index.js":Buffer.from("module.exports={};")
  };
  for(const [path,bytes] of Object.entries(data))await put(standalone,path,bytes);
  const publicBytes=Buffer.from("<svg>committed fixture icon</svg>"),staticBytes=Buffer.from("console.log('static fixture');");
  await put(root,".next-desktop/BUILD_ID",data[".next-desktop/BUILD_ID"]);
  await put(root,".next-desktop/static/chunks/app.js",staticBytes);
  await put(root,".next-desktop/static/fixture-build/_buildManifest.js","self.__BUILD_MANIFEST={}");
  await put(root,"public/provider-icons.svg",publicBytes);
  const files=Object.keys(data).sort().map(path=>({path,origin:path==="server.js"?"next-generated-standalone-entry":path.startsWith(".next-desktop/")?"next-generated-build-copy":path.startsWith("node_modules/")?"locked-local-package-copy":"tracked-project-source-copy",sourcePath:path==="server.js"?null:path,...hash(data[path])}));
  const trace={schemaVersion:1,source,candidateRun:run,scope:"verified-next-standalone-trace-not-final-payload",platform,architecture:"x64",files,bytes:files.reduce((sum,row)=>sum+row.bytes,0),packages:[{path:"node_modules/dependency",name:"dependency",version:"1.0.0"}],scan:{files:files.length,prohibited:0},releaseStatus:"blocked",licenseStatus:"unverified"};
  const lock={packages:{"node_modules/dependency":{name:"dependency",version:"1.0.0"}}};
  const publicProof={paths:["provider-icons.svg"],readCommitted:p=>{assert.equal(p,"public/provider-icons.svg");return publicBytes;}};
  const readCommitted=p=>{assert.equal(p,"package.json");return data[p];};
  const stage=async()=>{
    // Producer captures before startup; fixture then declares its synthetic
    // preflight for exercising only the independent byte-reader contract.
    trace.standalonePayload=await stageStandalonePayload({standalone,destination:directory,trace,source,run,expectedPlatform:platform});
    trace.runtimePreflight={status:"verified",identity:"verified-own-child",compiledIndependentUpdate:"denied-stable-feed"};
    trace.webAssets=await stageIndependentWebAssets({root,destination:assetsDirectory,source,trace,run,publicProof,expectedPlatform:platform});
  };
  const readback=extra=>prepareStandalonePayloadReadback({directory,destination,trace,source,run,lock,readCommitted,...extra});
  const assets=extra=>verifyIndependentWebAssets({directory:assetsDirectory,trace,source,run,publicProof,...extra});
  return {dir,root,standalone,directory,assetsDirectory,destination,trace,lock,data,publicBytes,staticBytes,stage,readback,assets};
}
test("full small fixture actual files roundtrip and serve independently checked static/public bytes over real loopback", {skip:!linux}, async t=>{
  const f=await fixture(t);await f.stage();
  const actual=await f.readback();
  assert.equal(actual.files,Object.keys(f.data).length);assert.equal(actual.bytes,f.trace.bytes);
  assert.deepEqual(await readFile(join(f.destination,"server.js")),f.data["server.js"]);
  const verifiedAssets=await f.assets();
  const assetChecks=await overlayVerifiedWebAssets({directory:f.assetsDirectory,destination:f.destination,trace:f.trace,verifiedAssets});
  assert.deepEqual(await readFile(join(f.destination,".next-desktop/static/chunks/app.js")),f.staticBytes);
  assert.deepEqual(await readFile(join(f.destination,"public/provider-icons.svg")),f.publicBytes);
  const result=await runtimeProbe(f.destination,join(f.dir,"isolated"),{assetChecks});
  assert.equal(result.identity,"verified-own-child");assert.equal(result.compiledIndependentUpdate,"denied-stable-feed");
  assert.deepEqual(result.servedAssets,[{kind:"static",...hash(f.staticBytes)},{kind:"public",...hash(f.publicBytes)}]);
  console.log(JSON.stringify({fixture:"small real HTTP process not Next build",actualFiles:actual.files,servedAssets:result.servedAssets}));
});
test("HTTP identity and static fixture cannot satisfy actual creation/state startup proof",{skip:!linux},async t=>{
  const f=await fixture(t);await f.stage();await f.readback();
  const verifiedAssets=await f.assets();
  const assetChecks=await overlayVerifiedWebAssets({directory:f.assetsDirectory,destination:f.destination,trace:f.trace,verifiedAssets});
  const reports=[],previous=console.error;console.error=(line)=>reports.push(line);
  try{await assert.rejects(runtimeProbe(f.destination,join(f.dir,"startup-isolated"),{assetChecks,verifySessionStartup:true}),/standalone-payload-app-session-start-rejected/);}
  finally{console.error=previous;}
  const report=reports.map(line=>JSON.parse(line)).find(x=>x.phase==="standalone-runtime-failure");
  assert.equal(report.mode,"compatible-startup");assert.equal(report.stage,"startup-default-create");
  assert.equal(report.code,"standalone-payload-app-session-start-rejected");
});
test("actual early-exiting child is diagnosed by fixed stage/code, never raw process output",{skip:!linux},async t=>{
  const f=await fixture(t);await mkdir(f.destination,{recursive:true});
  await writeFile(join(f.destination,"server.js"),'console.error("SYNTHETIC-HIDDEN-DIAGNOSTIC MODULE_NOT_FOUND");process.exit(7);');
  const reports=[],previous=console.error;console.error=line=>reports.push(line);
  try{await assert.rejects(runtimeProbe(f.destination,join(f.dir,"exit-isolated")),/standalone-payload-runtime-child-exited/);}
  finally{console.error=previous;}
  const report=reports.map(line=>JSON.parse(line)).find(x=>x.phase==="standalone-runtime-failure");
  assert.equal(report.stage,"identity");assert.equal(report.childExitCode,7);
  assert.ok(report.childDiagnostics.includes("module-missing"));
  assert.doesNotMatch(JSON.stringify(reports),/SYNTHETIC-HIDDEN-DIAGNOSTIC|\/tmp\//);
});
test("owned prompt failure retains its original error through trap cleanup and never starts cold readback",{skip:!linux},async t=>{
  const f=await fixture(t);await mkdir(f.destination,{recursive:true});
  // An exact owned-prompt path reaches the outer finally even when the child
  // never completes: on pinned Node the fixture exits explicitly, and on a
  // different Node version the existing closure preload itself refuses.
  await writeFile(join(f.destination,"server.js"),"process.exit(7);");
  const reports=[],previous=console.error;console.error=line=>reports.push(line);
  try{await assert.rejects(runtimeProbe(f.destination,join(f.dir,"owned-prompt-isolated"),{verifySessionStartup:true,ownedClosure:true,ownedPromptFixture:true}),/standalone-payload-runtime-child-exited/);}
  finally{console.error=previous;}
  const failures=reports.map(line=>JSON.parse(line)).filter(x=>x.phase==="standalone-runtime-failure");
  assert.equal(failures.length,1);assert.equal(failures[0].mode,"owned-prompt");assert.equal(failures[0].stage,"identity");
  assert.equal(failures[0].code,"standalone-payload-runtime-child-exited");
});
test("actual socket timeout has a bounded code and arbitrary message/code are never logged",async t=>{
  const server=createServer((_req,_res)=>{});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  let failure;
  try{await fetch("http://127.0.0.1:"+server.address().port,{signal:AbortSignal.timeout(50)});}catch(error){failure=error;}
  assert.deepEqual(classifyRuntimeProbeFailure(failure),{kind:"timeout",code:"standalone-payload-runtime-timeout"});
  for(const error of [new Error("standalone-payload-hidden-private-message"),{code:"constructor",message:"SYNTHETIC PRIVATE"}]){
    assert.deepEqual(classifyRuntimeProbeFailure(error),{kind:"unexpected",code:"standalone-payload-runtime-unexpected"});
  }
});
test("actual readback refuses receipt-only, missing/extra/tampered files, untrusted lock and wrong source", {skip:!linux},async t=>{
  const f=await fixture(t);await f.stage();
  const extra=join(f.directory,"standalone","extra.js");
  await writeFile(extra,"extra");await assert.rejects(f.readback(),/file-set/);await rm(extra);
  const path=join(f.directory,"standalone","server.js");
  await writeFile(path,"changed");await assert.rejects(f.readback(),/digest-mismatch/);await rm(f.destination,{recursive:true,force:true});
  await writeFile(path,f.data["server.js"]);
  await assert.rejects(f.readback({lock:{packages:{}}}),/lock-identity/);
  await assert.rejects(f.readback({source:{...source,treeSha:"c".repeat(40)}}),/trace-prerequisite/);
  await assert.rejects(f.readback({readCommitted:()=>Buffer.from("changed")}),/committed-blob/);
  await rm(f.destination,{recursive:true,force:true});
  await rm(path);await assert.rejects(f.readback(),/file-set/);
});
test("downloaded symlink and static collision fail closed; arbitrary Node executable is not admitted", {skip:!linux},async t=>{
  const f=await fixture(t);await f.stage();
  const path=join(f.directory,"standalone","server.js");
  await rm(path);await symlink(join(f.standalone,"server.js"),path);
  await assert.rejects(f.readback(),/redirected/);
  await rm(path);await writeFile(path,f.data["server.js"]);await f.readback();
  await mkdir(join(f.destination,"public"),{recursive:true});
  await writeFile(join(f.destination,"public/provider-icons.svg"),"conflicting actual bytes");
  const verifiedAssets=await f.assets();
  await assert.rejects(overlayVerifiedWebAssets({directory:f.assetsDirectory,destination:f.destination,trace:f.trace,verifiedAssets}),/asset-collision/);
  const rejected=await verifyStandalonePayloadReadback({directory:f.directory,assetsDirectory:f.assetsDirectory,trace:f.trace,source,run,lock:f.lock,verifiedAssets,verifiedNode:{actualNodeExecutableVerified:true,offlineBuiltinProbeVerified:true,trustedPinnedDistributionMatched:true,source,candidateRun:run},executable:process.execPath});
  assert.equal(rejected.code,"standalone-payload-verified-node-required");
});

test("independent runtime producer original bytes corroborate shared lock sources before server execution",()=>{
  const row={path:"node_modules/fixture/index.js",sourcePath:"node_modules/fixture/index.js",origin:"locked-local-package-copy",...hash(Buffer.from("same original"))};
  const trace={files:[row]};
  const runtime={scope:"verified-partial-runtime-input-staging-not-app-payload",source,candidateRun:run,reproductionStatus:"verified-two-source-stages",releaseStatus:"blocked",licenseStatus:"unverified",
    files:[{sourcePath:row.sourcePath,original:hash(Buffer.from("same original")),staged:hash(Buffer.from("rewritten"))}]};
  assert.equal(corroborateStandaloneRuntimeInputs(runtime,trace,source,run),1);
  assert.throws(()=>corroborateStandaloneRuntimeInputs({...runtime,files:[{...runtime.files[0],original:hash(Buffer.from("different"))}]},trace,source,run),/original-mismatch/);
  assert.throws(()=>corroborateStandaloneRuntimeInputs({...runtime,files:[]},trace,source,run),/shared-source-missing/);
});

test("Mac platform-declared byte fixture requires explicit matching readback; Linux default rejects it",async t=>{
  const f=await fixture(t,"darwin");await f.stage();
  await assert.rejects(f.readback(),/trace-prerequisite/);
  assert.notEqual((await f.assets()).status,"verified-actual-static-public-byte-readback");
  const actual=await f.readback({expectedPlatform:"darwin"});
  assert.equal(actual.files,Object.keys(f.data).length);
  const assets=await f.assets({expectedPlatform:"darwin"});
  assert.equal(assets.status,"verified-actual-static-public-byte-readback");
  assert.equal((await overlayVerifiedWebAssets({directory:f.assetsDirectory,destination:f.destination,trace:f.trace,verifiedAssets:assets})).length,2);
  // This checks exact platform/byte admission, not actual Darwin execution.
  await assert.rejects(f.readback({expectedPlatform:"win32"}),/trace-prerequisite/);
});

test("Windows platform-declared exact byte fixture rejects default Linux/Mac and admits only explicit win32",async t=>{
  const f=await fixture(t,"win32");await f.stage();
  await assert.rejects(f.readback(),/trace-prerequisite/);
  await assert.rejects(f.readback({expectedPlatform:"darwin"}),/trace-prerequisite/);
  assert.notEqual((await f.assets()).status,"verified-actual-static-public-byte-readback");
  const actual=await f.readback({expectedPlatform:"win32"});
  assert.equal(actual.files,Object.keys(f.data).length);
  const assets=await f.assets({expectedPlatform:"win32"});
  assert.equal(assets.status,"verified-actual-static-public-byte-readback");
  assert.equal((await overlayVerifiedWebAssets({directory:f.assetsDirectory,destination:f.destination,trace:f.trace,verifiedAssets:assets})).length,2);
});

test("Windows native standalone diagnostics expose only fixed phases and u32 exit/API codes",()=>{
  const lines=["secret path","PIXH_STANDALONE_STAGE child-exited","PIXH_STANDALONE_EXIT 3221225477","PIXH_CUSTODY_WIN32 standalone-wait 5","PIXH_STANDALONE_STAGE /private/path","PIXH_CUSTODY_WIN32 unknown 5","PIXH_STANDALONE_EXIT 9999999999"];
  assert.deepEqual(parseWindowsStandaloneDiagnostics(lines.join("\n")),{stages:["child-exited"],win32:[{operation:"standalone-wait",code:5}],serverExitCode:3221225477});
  assert.deepEqual(parseWindowsStandaloneDiagnostics("PIXH_STANDALONE_STAGE stop-deadline\nPIXH_STANDALONE_STAGE reap"),{stages:["stop-deadline","reap"],win32:[]});
  assert.deepEqual(parseWindowsStandaloneDiagnostics("PIXH_STANDALONE_STAGE private-user\nPIXH_STANDALONE_EXIT -1"),{stages:[],win32:[]});
  assert.equal(parseWindowsStandaloneDiagnostics(Array(10).fill("PIXH_CUSTODY_WIN32 standalone-wait 5").join("\n")).win32.length,8);
  assert.deepEqual(parseWindowsStandaloneDiagnostics("PIXH_STANDALONE_STAGE scope-path\nPIXH_STANDALONE_EXIT 5",true),{stages:["scope-path"],win32:[]});
  assert.deepEqual(parseWindowsStandaloneDiagnostics("x".repeat(8192)+"\nPIXH_STANDALONE_EXIT 5"),{stages:[],win32:[]});
  assert.deepEqual(parseWindowsStandaloneDiagnostics("PIXH_STANDALONE_CPU under-5s\nPIXH_STANDALONE_STAGE stop-deadline\n"),{stages:["stop-deadline"],win32:[],cpuBucket:"under-5s"});
  assert.equal(parseWindowsStandaloneDiagnostics("PIXH_STANDALONE_CPU 123456\nPIXH_STANDALONE_STAGE stop-deadline").cpuBucket,undefined);
  assert.equal(parseWindowsStandaloneDiagnostics("PIXH_STANDALONE_CPU under-5s\nPIXH_STANDALONE_STAGE child-exited").cpuBucket,undefined);
  assert.equal(parseWindowsStandaloneDiagnostics("PIXH_STANDALONE_CPU under-5s\nPIXH_STANDALONE_CPU at-least-30s\nPIXH_STANDALONE_STAGE stop-deadline").cpuBucket,undefined);
});

test("Windows startup diagnostics expose only fixed markers and bounded identity error counts",()=>{
 assert.deepEqual(parseWindowsStartupEvidence(Buffer.from("preload-start\nlisten-called\nexpected-loopback-listening\n")),{status:"observed",stages:["preload-start","listen-called","expected-loopback-listening"]});
 const all=["preload-start","listen-called","expected-loopback-listening","connection-accepted","request-received","response-finished","event-loop-immediate","event-loop-tick-1s","event-loop-tick-10s","different-listener","uncaught","process-exit","instrumentation-import-begin","instrumentation-import-end","instrumentation-register-begin","instrumentation-register-end","instrumentation-register-return","after-register-microtask","background-jobs-import-begin","background-jobs-import-end","network-proxy-done"];
 assert.deepEqual(parseWindowsStartupEvidence(Buffer.from(all.join("\n")+"\n")),{status:"observed",stages:all});
 assert.deepEqual(parseWindowsStartupEvidence(Buffer.from(all.join("\n")+"\nprivate-header\n")),{status:"invalid"});
 for(const value of ["secret path\n","preload-start\nlisten-called","preload-start\npreload-start\n","preload-start\nhttp://127.0.0.1/private\n", "x".repeat(1025)])assert.deepEqual(parseWindowsStartupEvidence(Buffer.from(value)),{status:"invalid"});
 const counts={};countWindowsIdentityFailure(counts,{cause:{code:"ECONNREFUSED"}});countWindowsIdentityFailure(counts,{name:"TimeoutError"});countWindowsIdentityFailure(counts,new Error("private token/path"));
 assert.deepEqual(counts,{"connection-refused":1,timeout:1,unexpected:1});
 for(let i=0;i<200;i++)countWindowsIdentityFailure(counts,{cause:{code:"UND_ERR_CONNECT_TIMEOUT"}});
 assert.equal(Object.values(counts).reduce((a,b)=>a+b,0),120);
});
test("Windows marker scope rejects foreign roots/binary/argv and actual synthetic listener is observed",()=>{
 const program=String.raw`
 const assert=require('node:assert/strict'); const net=require('node:net');
 const {windowsStartupScope,observeWindowsStartup,installWindowsInstrumentationMarker}=require(process.argv[1]);
 const path=require('node:path').win32,base='C:\\scratch\\independent-standalone-abc123',checkout='C:\\checkout';
 const cwd=path.join(checkout,'.next-desktop','standalone'),executable=path.join(base,'node-x64.exe');
 const env={PIXH_NATIVE_CUSTODY_FIXTURE:'1',PIXH_WINDOWS_STANDALONE_CUSTODY:'1',PIXH_WINDOWS_STANDALONE_BUILD_ROOT:checkout,PI_INDEPENDENT_DATA_ROOT:base};
 const scope={platform:'win32',executable,cwd,argv:[executable,path.join(cwd,'server.js')],env,canonical:p=>p};
 assert.equal(windowsStartupScope(scope),base);
 const readback=path.join(base,'private-byte-readback'),home=path.join(base,'private-portable-runtime-home');
 assert.equal(windowsStartupScope({...scope,cwd:readback,argv:[executable,path.join(readback,'server.js')],env:{...env,PI_INDEPENDENT_DATA_ROOT:home}}),home);
 for(const change of [{platform:'linux'},{executable:'C:\\foreign\\node-x64.exe'},{argv:[executable,'C:\\foreign\\server.js']},{env:{...env,PIXH_WINDOWS_STANDALONE_CUSTODY:'0'}},{env:{...env,PI_INDEPENDENT_DATA_ROOT:'C:\\foreign'}},{canonical:()=>null},{cwd:readback,argv:[executable,path.join(readback,'server.js')]}])assert.equal(windowsStartupScope({...scope,...change}),null);
 const phases=[],target={};const key=Symbol.for('pixh.private.windows-standalone-startup');
 assert.equal(installWindowsInstrumentationMarker(stage=>phases.push(stage),target),true);
 assert.equal(installWindowsInstrumentationMarker(()=>{throw Error('must not replace');},target),false);
 const descriptor=Object.getOwnPropertyDescriptor(target,key);
 assert.equal(descriptor.enumerable,false);assert.equal(descriptor.writable,false);assert.equal(descriptor.configurable,false);
 for(const phase of ['instrumentation-import-begin','instrumentation-import-end','instrumentation-register-begin','instrumentation-register-end','instrumentation-register-return','after-register-microtask','background-jobs-import-begin','background-jobs-import-end','network-proxy-done','private path',{secret:'hidden'}])target[key](phase);
 assert.deepEqual(phases,['instrumentation-import-begin','instrumentation-import-end','instrumentation-register-begin','instrumentation-register-end','instrumentation-register-return','after-register-microtask','background-jobs-import-begin','background-jobs-import-end','network-proxy-done']);
 // Actual synthetic loopback listener, no marker file or external network.
 const http=require('node:http');
 const first=net.createServer(); first.listen(0,'127.0.0.1',()=>{
   const port=first.address().port;first.close(()=>{
     const stages=[],timers=[];let unrefs=0;
     observeWindowsStartup(x=>stages.push(x),port,(callback,ms)=>{timers.push({callback,ms});return {unref(){unrefs++;}};});
     const second=http.createServer((_req,res)=>{assert.ok(stages.includes('request-received'));res.end('synthetic');});
     assert.equal(second.listen(port,'127.0.0.1',()=>{
       http.get({host:'127.0.0.1',port,path:'/'},res=>{res.resume();res.on('end',()=>{second.close(()=>{
         assert.deepEqual(timers.map(x=>x.ms),[1000,10000]);assert.equal(unrefs,2);for(const timer of timers)timer.callback();
         assert.ok(stages.includes('event-loop-immediate'));
         assert.deepEqual(stages.filter(x=>x!=='event-loop-immediate'),['listen-called','expected-loopback-listening','connection-accepted','request-received','response-finished','event-loop-tick-1s','event-loop-tick-10s']);
         const before=stages.length,other=http.createServer((_req,out)=>out.end('synthetic'));
         other.listen(0,'127.0.0.1',()=>{http.get({host:'127.0.0.1',port:other.address().port,path:'/'},response=>{response.resume();response.on('end',()=>{other.close(()=>{
           assert.deepEqual(stages.slice(before),['listen-called','different-listener']);assert.equal(timers.length,2);
           console.log('WINDOWS_STARTUP_OBSERVER_FIXTURE_OK');
         });});});});
       });});});
     }),second);
   });
 });`;
 const result=spawnSync(process.execPath,["-e",program,fileURLToPath(new URL("./independent-standalone-network.cjs",import.meta.url))],{encoding:"utf8",timeout:10000,maxBuffer:8192});
 assert.equal(result.status,0);assert.equal(result.stdout.trim(),"WINDOWS_STARTUP_OBSERVER_FIXTURE_OK");
});

test("instrumentation markers are Node-only, doubly opted-in and bracket original calls",async()=>{
 const source=await readFile(new URL("../instrumentation.ts",import.meta.url),"utf8");
 assert.match(source,/if \(process\.env\.NEXT_RUNTIME === "nodejs"\)/);
 assert.match(source,/process\.env\.PIXH_NATIVE_CUSTODY_FIXTURE === "1" && process\.env\.PIXH_WINDOWS_STANDALONE_CUSTODY === "1"/);
 assert.match(source,/Reflect\.get\(globalThis, Symbol\.for\("pixh\.private\.windows-standalone-startup"\)\)/);
 for(const [before,call,after] of [["instrumentation-import-begin",'await import("./instrumentation-node")',"instrumentation-import-end"],["instrumentation-register-begin","registerNodeInstrumentation();","instrumentation-register-end"]]){
  const a=source.indexOf('markPrivateStartup("'+before+'")'),b=source.indexOf(call),c=source.indexOf('markPrivateStartup("'+after+'")');
  assert.ok(a>=0&&a<b&&b<c);
 }
  const logged=source.indexOf('console.error(`[Pi Agent] instrumentation: register took');
  const returned=source.indexOf('markPrivateStartup("instrumentation-register-return")');
  assert.ok(logged>=0&&returned>logged);
});

test("Windows custody probe options allow compatible startup on win32 only and keep owned/restart/non-win32 refused",async t=>{
  assert.equal(validateRuntimeProbeOptions({platform:"win32",windowsCustody:{}}),"windows-standalone");
  assert.equal(validateRuntimeProbeOptions({platform:"win32",windowsCustody:{},verifySessionStartup:true}),"windows-compatible-startup");
  assert.throws(()=>validateRuntimeProbeOptions({platform:"linux",windowsCustody:{}}),/standalone-payload-windows-custody-scope/);
  assert.throws(()=>validateRuntimeProbeOptions({platform:"linux",windowsCustody:{},verifySessionStartup:true}),/standalone-payload-windows-custody-scope/);
  assert.throws(()=>validateRuntimeProbeOptions({platform:"win32",windowsCustody:{},ownedClosure:true,verifySessionStartup:true}),/standalone-payload-windows-custody-scope/);
  assert.throws(()=>validateRuntimeProbeOptions({platform:"win32",windowsCustody:{},ownedPromptFixture:true,ownedClosure:true,verifySessionStartup:true}),/standalone-payload-owned-prompt-options/);
  assert.throws(()=>validateRuntimeProbeOptions({platform:"win32",windowsCustody:{},ownedClosure:true},{}),/standalone-payload-owned-restart-options/);
  if(process.platform!=="win32"){
    const dir=await mkdtemp(join(tmpdir(),"independent-win-custody-scope-"));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    await assert.rejects(runtimeProbe(dir,join(dir,"isolated"),{windowsCustody:{},verifySessionStartup:true}),/standalone-payload-windows-custody-scope/);
  }
});
