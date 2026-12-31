import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile,lstat,mkdtemp,rm} from "node:fs/promises";
import {runInNewContext} from "node:vm";
import {spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {seedCombinedSession,combinedDiagnosticPhases,packagedDiagnosticPhases,packagedColdDiagnosticPhases} from "./independent-combined-workbench.mjs";
import {rehearsalEnvironment} from "./independent-standalone-probe.mjs";
import {prepareIndependentStorage} from "./independent-dev.mjs";
import {launcherManifest,materializerReceipt,classifySyntheticTranscriptEvolution,expectedPackagedVariant,nativeTerminationDiagnostic} from "./independent-packaged-workbench.mjs";
import {verifyPackagedCargoGraph,checkPackagedConfig,packagedCapabilities} from "./independent-packaged-native.mjs";

test("failure diagnostics separate process termination, pipe closure, and exact cold receipt",()=>{
  const c={exitCode:null,signalCode:null,stdout:{readableEnded:true},stderr:{readableEnded:false}};
  const d=(child,outcome=null,m=[])=>nativeTerminationDiagnostic(child,outcome,m);
  assert.deepEqual(d(c),{process:"running",processExit:"unknown",processSignal:null,close:"not-observed",closeExit:"unknown",closeSignal:null,stdoutEnded:true,stderrEnded:false,coldReceipt:"none"});
  assert.equal(d({...c,exitCode:0}).process,"exited");assert.equal(d({...c,exitCode:0}).close,"not-observed");
  assert.equal(d({...c,exitCode:3},{code:3,signal:null}).closeExit,"nonzero");
  const signal=d({...c,signalCode:"SIGABRT"},{code:null,signal:"SIGABRT"},["app-restored"]);
  assert.equal(signal.processSignal,"SIGABRT");assert.equal(signal.close,"signalled");assert.equal(signal.coldReceipt,"app-restored");
  assert.equal(d(c,{code:null,signal:"spawn-error"}).close,"spawn-error");
  assert.doesNotMatch(JSON.stringify(d({...c,signalCode:"sensitive"},{code:null,signal:"sensitive"},["sensitive"])),/sensitive/);
});

const makeRow=(mode=0o600)=>({bytes:64,sha256:"a".repeat(64),mode});
const rows=()=>new Map([["resources/server/server.js",makeRow()],["resources/node/node",makeRow(0o700)],["bin/pi-agent-independent-dev",makeRow(0o700)],["resources/server/independent-standalone-network.cjs",makeRow()],["resources/node/node_modules/npm/package.json",makeRow()],["resources/node/node_modules/npm/bin/npm-cli.js",makeRow()],["resources/node/node_modules/npm/bin/npx-cli.js",makeRow()],["resources/notices/source-attribution-manifest.json",makeRow()],["resources/notices/texts/"+"a".repeat(64)+".txt",makeRow()]]);
test("exact Rust launcher manifest is deterministic, requires both executable modes and guard, never installer",()=>{
  const map=rows(),m=JSON.parse(launcherManifest(map));
  assert.equal(m.scope,"independent-packaged-launch-rehearsal");
  assert.equal(m.releaseStatus,"blocked");
  assert.equal(m.installerVerified,false);assert.equal(m.signedVerified,false);assert.equal(m.updateFeedConfigured,false);
  assert.deepEqual(m.inventory.map(x=>x.path),[...map.keys()].sort());
  assert.deepEqual(launcherManifest(new Map([...map].reverse())),launcherManifest(map));
  for(const key of map.keys()){const broken=rows();broken.delete(key);assert.throws(()=>launcherManifest(broken),/manifest-bound/);}
  assert.throws(()=>launcherManifest(rows().set("resources/server/server.js",makeRow(0o666))),/manifest-bound/);
  assert.throws(()=>launcherManifest(rows().set("resources/node/node",makeRow(0o600))),/manifest-bound/);
  assert.throws(()=>launcherManifest(rows().set("resources/notices/source-attribution-manifest.json",makeRow(0o700))),/manifest-bound/);
  assert.throws(()=>launcherManifest(rows().set("resources/notices/arbitrary.txt",makeRow())),/manifest-bound/);
});
test("actual compiler metadata must resolve only the exact dedicated root feature, not team-store",()=>{
  const meta={packages:[{id:"desktop",name:"pi-agent-desktop",version:"0.9.4"},{id:"launcher",name:"independent-launcher",version:"0.1.0"},{id:"store",name:"team-store",version:"0.1.0"}],
    resolve:{root:"desktop",nodes:[{id:"desktop",features:["independent-packaged-launch-rehearsal"]},{id:"launcher",features:[]}]}};
  assert.equal(verifyPackagedCargoGraph(meta).packages,2);
  const mixed=structuredClone(meta);mixed.resolve.nodes[0].features.push("independent-query-probe");
  assert.throws(()=>verifyPackagedCargoGraph(mixed),/features/);
  const store=structuredClone(meta);store.resolve.nodes.push({id:"store",features:[]});
  assert.throws(()=>verifyPackagedCargoGraph(store),/features/);
  const missing=structuredClone(meta);missing.resolve.nodes.pop();assert.throws(()=>verifyPackagedCargoGraph(missing),/features/);
});
test("packaged receipt observer reads actual production UI, never rewrites document title or uses debug authority",async()=>{
  const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
  const native=await readFile(new URL("../src-tauri/src/combined_workbench_probe.rs",import.meta.url),"utf8");
  for(const required of ["get_desktop_api_token","/api/sessions","/api/updates?refresh=1",".sidebar-project-tree",".chat-input-textarea","combined-assistant","report_independent_packaged_workbench_receipt","report_independent_packaged_workbench_phase","real-independent-packaged-workbench","quit_app"])assert.ok(observer.includes(required),required);
  assert.doesNotMatch(observer,/document\.title\s*=|report_independent_combined_|innerHTML|createElement|submit\(/);
  assert.match(native,/packaged_window_admitted\(&webview, true\)/);
  assert.match(native,/serialized\.len\(\) > 1024/);
  assert.match(native,/phase\.len\(\) > 64/);
  assert.match(native,/read_lock_pid/);
});
test("only the exact dedicated launcher capability grants the two fixed receipt IPC commands",async()=>{
  const json=async path=>JSON.parse(await readFile(new URL("../src-tauri/"+path,import.meta.url),"utf8"));
  const overlay=await json("tauri.independent.packaged-rehearsal.conf.json");
  assert.equal(checkPackagedConfig(overlay),true);
  assert.deepEqual(overlay.app.security.capabilities,packagedCapabilities);
  for(const file of ["tauri.conf.json","tauri.independent.dev.conf.json","tauri.independent.nonprobe.conf.json"]){
    const config=await json(file);
    assert.ok(!config.app.security.capabilities.includes("independent-packaged-workbench-receipt"));
    assert.throws(()=>checkPackagedConfig(config),/receipt-capability/);
  }
  const cap=await json("capabilities/independent-packaged-workbench-receipt.json");
  assert.deepEqual(cap.windows,["main"]);assert.deepEqual(cap.remote.urls,["http://127.0.0.1:30142/*"]);
  assert.deepEqual(cap.permissions,["allow-report-independent-packaged-workbench-receipt","allow-report-independent-packaged-workbench-phase"]);
  const permission=await readFile(new URL("../src-tauri/permissions/independent-packaged-workbench-receipt.toml",import.meta.url),"utf8");
  assert.deepEqual([...permission.matchAll(/commands\.allow\s*=\s*\["([^"]+)"\]/g)].map(match=>match[1]),["report_independent_packaged_workbench_receipt","report_independent_packaged_workbench_phase"]);
  const build=await readFile(new URL("../src-tauri/build.rs",import.meta.url),"utf8");
  assert.match(build,/\(packaged_feature \|\| windows_workbench_feature\) != packaged_capability/);
  assert.match(build,/PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL_BUILD[\s\S]*?\|\| packaged_feature\s*\|\|/);
  const title=await readFile(new URL("../lib/document-title.ts",import.meta.url),"utf8");
  assert.match(title,/new MutationObserver\(sync\)/);
  assert.match(title,/doc\.title = title/);

});

test("native private materializer receipts bind operation, byte inventory and manifest, not an installer",()=>{
  const manifestSha256="c".repeat(64);
  assert.deepEqual(materializerReceipt({operation:"install",manifestSha256,files:5,bytes:128}),{
    schemaVersion:1,scope:"private-independent-development-materializer",status:"installed",manifestSha256,files:5,bytes:128});
  assert.deepEqual(materializerReceipt({operation:"remove",manifestSha256}),{
    schemaVersion:1,scope:"private-independent-development-materializer",status:"removed",manifestSha256});
  for(const op of ["upgrade","uninstall-anywhere",""])assert.throws(()=>materializerReceipt({operation:op,manifestSha256}),/receipt-arguments/);
  assert.throws(()=>materializerReceipt({operation:"install",manifestSha256,files:0,bytes:128}),/receipt-arguments/);
});
test("native CLI is feature-only, fixed paired source path, and cannot take a destination argument",async()=>{
  const native=await readFile(new URL("../src-tauri/src/lib.rs",import.meta.url),"utf8");
  const install=await readFile(new URL("../src-tauri/crates/independent-launcher/src/install.rs",import.meta.url),"utf8");
  const candidate=await readFile(new URL("./independent-packaged-workbench.mjs",import.meta.url),"utf8");
  assert.match(native,/cfg\(feature = "independent-packaged-launch-rehearsal"\)/);
  assert.match(native,/independent_launcher::install::run_materializer_current_process\(\)/);
  assert.match(install,/args.len\(\) != 2/);
  assert.match(install,/strip_prefix\(SOURCE_PREFIX\)/);
  assert.match(install,/format!\("\{TARGET_PREFIX\}\{suffix\}"\)/);
  assert.match(candidate,/await invoke\("remove",\{refusal:"unadmitted-file-set"\}\)/);
  assert.match(candidate,/runtimeOutputDeletedToPass:false/);
});

test("runtime transcript proof accepts only exact append-only pinned SDK missing-thinking metadata",()=>{
  const before=Buffer.from('{"type":"session"}\n{"type":"message","id":"combined-assistant"}\n');
  const record={type:"thinking_level_change",id:"1234abcd",parentId:"combined-assistant",timestamp:"2026-01-01T00:00:00.000Z",thinkingLevel:"off"};
  const result=after=>classifySyntheticTranscriptEvolution({before,after,beforeMode:0o600,afterMode:0o600});
  const append=row=>Buffer.concat([before,Buffer.from(JSON.stringify(row)+"\n")]);
  assert.equal(result(before).status,"unchanged");
  assert.equal(result(append(record)).status,"sdk-initial-thinking-metadata-appended");
  for(const row of [{...record,type:"message"},{...record,type:"model_change"},{...record,parentId:"wrong"},{...record,thinkingLevel:"high"},{...record,id:"arbitrary"},{...record,extra:true}]){
    assert.equal(result(append(row)).status,"refused");
  }
  assert.equal(result(Buffer.concat([append(record),Buffer.from(JSON.stringify(record)+"\n")])).status,"refused");
  assert.equal(result(Buffer.from("changed existing bytes\n")).status,"refused");
  assert.equal(classifySyntheticTranscriptEvolution({before,after:before,beforeMode:0o600,afterMode:0o644}).status,"refused");
});
test("actual pinned SDK restores exactly one missing thinking record when selected idle session initializes",{skip:process.platform!=="linux",timeout:45000},async()=>{
  const root=await mkdtemp(join(tmpdir(),"pixh-sdk-metadata-rehearsal-"));
  try{
    const profile=join(root,".pi-agent-independent-development");
    const env=rehearsalEnvironment(process.env,profile);
    env.PI_INDEPENDENT_STRICT_LOOPBACK="1";
    await prepareIndependentStorage(profile,env);await seedCombinedSession(env.PI_CODING_AGENT_DIR);
    const path=join(env.PI_CODING_AGENT_DIR,"sessions","combined-workbench-fixture","2026-01-01T00-00-00.000Z_independent-combined-workbench-fixture.jsonl");
    const before=await readFile(path),beforeMode=(await lstat(path)).mode&0o777;
    const worker=`
      import {SessionManager,createAgentSession} from "@earendil-works/pi-coding-agent";
      import {join} from "node:path";
      try{
        const agentDir=process.env.PI_CODING_AGENT_DIR;
        const file=join(agentDir,"sessions","combined-workbench-fixture","2026-01-01T00-00-00.000Z_independent-combined-workbench-fixture.jsonl");
        const manager=SessionManager.open(file);
        const result=await createAgentSession({cwd:manager.getCwd(),agentDir,sessionManager:manager,noTools:"all"});
        await result.session.dispose();
        console.log("PINNED_SDK_IDLE_SESSION_INITIALIZED");
        process.exit(0);
      }catch{console.log("PINNED_SDK_IDLE_SESSION_FAILED");process.exit(2);}
    `;
    const result=spawnSync(process.execPath,["--input-type=module","-e",worker],{cwd:fileURLToPath(new URL("../",import.meta.url)),env,
      encoding:"utf8",timeout:35000,killSignal:"SIGKILL",maxBuffer:1024*1024});
    assert.equal(result.status,0,"isolated SDK idle initialization must exit without a provider request");
    assert.ok(result.stdout.includes("PINNED_SDK_IDLE_SESSION_INITIALIZED"));
    const after=await readFile(path),afterMode=(await lstat(path)).mode&0o777;
    assert.equal(classifySyntheticTranscriptEvolution({before,after,beforeMode,afterMode}).status,"sdk-initial-thinking-metadata-appended");
  }finally{await rm(root,{recursive:true,force:true,maxRetries:5});}
});

// Exercise the exact private observer predicates, not a mocked successful
// native launch. The hosted candidate still has to observe the actual UI.
test("owned observer refuses malformed, active, wrong and late fixed session evidence",async()=>{
 const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8"),start=observer.indexOf("function fixedIdleState"),end=observer.indexOf("const visible",start);
 const {fixedIdleState,stillSelected}=runInNewContext(observer.slice(start,end)+"\n;({fixedIdleState,stillSelected})");
 const session="independent-combined-workbench-fixture",state={sessionId:session,ownedNativeQueueCaptureObserved:true,isRunning:false,isAgentRunActive:false,isStreaming:false,isPromptRunning:false,isCompacting:false,isBashRunning:false,pendingMessageCount:0,queuedMessages:{steering:[],followUp:[],pending:[]}},live={running:true,state};
 assert.equal(fixedIdleState(live,session),true);assert.equal(fixedIdleState({running:true,state:{...state,ownedNativeQueueCaptureObserved:false}},session),false);
 for(const bad of [null,{running:false,state},{running:true,state:{...state,sessionId:"other"}},{running:true,state:{...state,ownedNativeQueueCaptureObserved:"true"}},{running:true,state:{...state,isAgentRunActive:true}},{running:true,state:{...state,pendingMessageCount:1}},{running:true,state:{...state,queuedMessages:{steering:[],followUp:["other"],pending:[]}}}])assert.equal(fixedIdleState(bad,session),undefined);
 const href="http://127.0.0.1:30142/?session="+session,row={isConnected:true,getClientRects:()=>[1],getAttribute:()=>"true"};
 assert.equal(stillSelected(href,session,row),true);assert.equal(stillSelected(href.replace(session,"other"),session,row),false);assert.equal(stillSelected(href,session,{...row,isConnected:false}),false);
 assert.equal(expectedPackagedVariant(1,1,["owned"],true),true);assert.equal(expectedPackagedVariant(1,1,["compatible"],false),true);
 for(const markers of [[],["compatible"],["owned","owned"],["owned\n"],["bogus"]])assert.equal(expectedPackagedVariant(1,1,markers,true),false);
 assert.equal(expectedPackagedVariant(0,1,["owned"],true),false);
 const fullObserver=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
 assert.match(fullObserver,/Object\.keys\(live\)\.length===1&&live\.running===false/);
 assert.match(fullObserver,/if\(await identity\(\)!==instance\|\|!stillSelected\(location\.href,session,row\)\)\{checkpoint\("session-state-rejected"\);return;\}\s*await pause\(\);\s*continue;/);
});

test("packaged diagnostic phases have exact bounded cold visibility classes",async()=>{
  const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
  assert.deepEqual([...new Set([...observer.matchAll(/checkpoint\("([^"]+)"\)/g)].map(m=>m[1]))].sort(),[...packagedDiagnosticPhases].sort());
  assert.deepEqual(packagedDiagnosticPhases.filter(p=>!combinedDiagnosticPhases.includes(p)).sort(),["session-state-rejected","session-state-verified",...packagedColdDiagnosticPhases].sort());
  const expected=["cold-history-api-verified",...Array.from({length:4},(_,i)=>["entry-missing","content-missing","content-hidden","content-multiple","rendered-text-exact","text-contains","text-mismatch","ok"].map(kind=>"cold-ui-"+i+"-"+kind)).flat()];
  assert.deepEqual(packagedColdDiagnosticPhases,expected);assert.ok(packagedDiagnosticPhases.length<=64);
  const native=await readFile(new URL("../src-tauri/src/combined_workbench_probe.rs",import.meta.url),"utf8");
  for(const phase of expected)assert.ok(native.includes(JSON.stringify(phase)),phase);
  assert.equal(new Set(packagedDiagnosticPhases).size,packagedDiagnosticPhases.length);
});

test("pinned Next route-cache promotes six files only when disk flush is enabled",async()=>{
 const {createRequire}=await import("node:module"),{createHash}=await import("node:crypto"),{mkdir,writeFile,readdir}=await import("node:fs/promises"),{relative}=await import("node:path");const require=createRequire(import.meta.url);
 const {getRouteCacheKey}=require("next/dist/server/lib/route-cache-key"),{nodeFs}=require("next/dist/server/lib/node-fs-methods"),{default:Cache}=require("next/dist/server/lib/incremental-cache/file-system-cache");assert.equal(require("next/package.json").version,"16.4.6");
 const wanted=["7c21a2a88228af7f6ca7f56a8ae8638d3b0c48ac87111bbfdf15ee25ff64d721","7979e88412d994bd86fb4f3ecd06fa8ea0ee40e7bfd2aeb1a1c34b41c4cdf887","5de8e660986c3818551bb6427d5fd3722e57c52ee897d78fc1d86aa35f115e14","439e36333a14f4585bc01f19e68a6f6a5a23896bcf3bc84f247b17ff4ce34abf","cfd05afd6867b5fed07d3c9d25ab82adcc9af9f99a32ba065b393f6c6a941c28","b0e1ea1956e45e4aa5daa4f2bbb5ba54870319b6afa37d55673ca0cb1717191d"].sort();
 async function walk(root,dir=root){let out=[];for(const item of await readdir(dir,{withFileTypes:true})){const p=join(dir,item.name);if(item.isDirectory())out.push(...await walk(root,p));else out.push(relative(root,p).split("\\").join("/"));}return out.sort();}
 const root=await mkdtemp(join(tmpdir(),"pixh-next-route-cache-"));try{
  const owner={kind:"APP_PAGE",sourceRoute:"/page"},key=getRouteCacheKey("/",owner),segments=["/_tree","/_full","/__PAGE__"];
  for(const flushToDisk of [true,false]){
   const stage=join(root,flushToDisk?"disk":"memory"),server=join(stage,"resources/server/.next-desktop/server"),app=join(server,"app");await mkdir(join(app,"index.segments"),{recursive:true});await writeFile(join(app,"index.html"),"<html>fixed</html>");await writeFile(join(app,"index.rsc"),"fixed rsc");await writeFile(join(app,"index.meta"),JSON.stringify({routeCache:{key,owner,isFallback:false},segmentPaths:segments}));for(const p of segments)await writeFile(join(app,"index.segments",p+".segment.rsc"),"fixed segment");
   const before=await walk(stage);let reads=0;const fs={...nodeFs,readFile:async(...a)=>{reads++;return nodeFs.readFile(...a);}};const cache=new Cache({fs,serverDistDir:server,flushToDisk,maxMemoryCacheSize:flushToDisk?0:10*1024*1024,revalidatedTags:[]});
   const ctx={kind:"APP_PAGE",isFallback:false,isRoutePPREnabled:false},value=await cache.get(key,ctx);assert.equal(value.value.html,"<html>fixed</html>");assert.equal(value.value.rscData.toString(),"fixed rsc");const after=await walk(stage),added=after.filter(p=>!before.includes(p)),hashes=added.map(p=>createHash("sha256").update(p).digest("hex")).sort();
   if(flushToDisk)assert.deepEqual(hashes,wanted);else{assert.deepEqual(added,[]);const at=reads;const again=await cache.get(key,ctx);assert.equal(again.value.html,value.value.html);assert.equal(reads,at);assert.deepEqual(await walk(stage),before);}
  }
 }finally{await rm(root,{recursive:true,force:true});}
});
test("only an independent desktop build disables Next disk cache persistence",()=>{
 const repoRoot=fileURLToPath(new URL("../",import.meta.url));
 for(const desktop of [false,true])for(const independent of [false,true]){
  const env={PATH:process.env.PATH??"",PI_WEB_DESKTOP_BUILD:desktop?"1":"0",PI_AGENT_INDEPENDENT_DEV:independent?"1":"0"};
  if(process.platform==="win32")for(const key of ["SystemRoot","WINDIR","ComSpec"])if(process.env[key])env[key]=process.env[key];
  const result=spawnSync(process.execPath,["--input-type=module","-e",'import config from "./next.config.ts";console.log(JSON.stringify(config.experimental.isrFlushToDisk??null))'],{cwd:repoRoot,env,encoding:"utf8",timeout:15000,maxBuffer:8192});
  assert.equal(result.status,0);assert.equal(JSON.parse(result.stdout.trim()),desktop&&independent?false:null);
 }
});
