/** Actual native-owned production Next workbench, only in a private CI
 * development directory. No installer, debug ACL, real account or model. */
import {spawn,spawnSync} from "node:child_process";
import {createHash,randomBytes} from "node:crypto";
import {constants} from "node:fs";
import {access,chmod,copyFile,lstat,mkdir,mkdtemp,readFile,realpath,rm,statfs,writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {join,dirname,basename} from "node:path";
import {isDeepStrictEqual as equal} from "node:util";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {independentDataRoot,independentEnvironment,independentIdentifier,independentPort,prepareIndependentStorage} from "./independent-dev.mjs";
import {admitPixhRuntimeSource} from "./pixh-resource-stage.mjs";
import {rehearsePrivateTauriBundle} from "./pixh-private-tauri-bundle.mjs";
import {rehearsePrivateDeb,verifyPrivateDebReceipt} from "./pixh-private-deb.mjs";
import {probeInstalledNpmRuntime} from "./independent-npm-runtime.mjs";
import {seedCombinedSession,packagedDiagnosticPhases,diagnoseCombinedApi} from "./independent-combined-workbench.mjs";
import {createOwnedInstalledPromptTrap,fixturePrompt,fixtureReply} from "./owned-sdk-loopback-fixture.mjs";
import {verifyOwnedInstalledPromptTranscript,installedPromptHistoryIdentity,verifyTrapCounts,countFixtureTranscripts} from "./owned-sdk-app-prompt-proof.mjs";
const guard=fileURLToPath(new URL("./independent-standalone-network.cjs",import.meta.url));
const marker="INDEPENDENT_PACKAGED_WORKBENCH_VERIFIED_V1";
const variantPrefix="INDEPENDENT_PACKAGED_RUNTIME_VARIANT_V2:";
const promptPrefix="INDEPENDENT_PACKAGED_OWNED_PROMPT_V3:";
const restartPrefix="INDEPENDENT_PACKAGED_OWNED_COLD_READBACK_V4:";
const coldNavigationModes=new Set(["observer-selected","app-restored"]);
const admittedMarker="INDEPENDENT_PACKAGED_OBSERVER_ADMITTED_V1";
const phasePrefix="INDEPENDENT_PACKAGED_PHASE_V1:";
const knownPhases=new Set(packagedDiagnosticPhases);
const rootUrl="http://127.0.0.1:30142";
const digest=b=>createHash("sha256").update(b).digest("hex");
const fail=code=>new Error("development-assembly-packaged-"+code);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const npmRoot="resources/node/node_modules/npm/";
const binaryRel="bin/pi-agent-independent-dev",guardRel="resources/server/independent-standalone-network.cjs",noticeRoot="resources/notices/",noticeManifest=noticeRoot+"source-attribution-manifest.json";
export function launcherManifest(expected){
  const npmRows=[...expected].filter(([path])=>path.toLowerCase().startsWith(npmRoot));
  if(npmRows.length<3||npmRows.length>20000||!["package.json","bin/npm-cli.js","bin/npx-cli.js"].every(path=>expected.has(npmRoot+path))||
    npmRows.some(([path,row])=>!path.startsWith(npmRoot)||path.split("/").some(part=>part.toLowerCase()===".npmrc")||row.mode!==0o600||row.bytes>16*1024*1024)||
    npmRows.reduce((n,[,row])=>n+row.bytes,0)>128*1024*1024)throw fail("manifest-bound");
  const noticeRows=[...expected].filter(([path])=>path.toLowerCase().startsWith(noticeRoot));
  if(!expected.has(noticeManifest)||noticeRows.length<2||noticeRows.length>10001||
    noticeRows.some(([path,row])=>row.mode!==0o600||row.bytes<1||row.bytes>8*1024*1024||!(path===noticeManifest||path===noticeRoot+"texts/"+row.sha256+".txt"))||
    noticeRows.filter(([path])=>path!==noticeManifest).reduce((n,[,row])=>n+row.bytes,0)>64*1024*1024)throw fail("manifest-bound");
  const inventory=[...expected].sort(([a],[b])=>cmp(a,b)).map(([path,row])=>({path,...row}));
  if(inventory.length<4||inventory.length>50000||inventory.reduce((n,r)=>n+r.bytes,0)>1536*1024*1024||
    ![binaryRel,"resources/node/node","resources/server/server.js",guardRel].every(path=>expected.has(path))||
    expected.get(binaryRel).mode!==0o700||expected.get("resources/node/node").mode!==0o700||
    inventory.some(r=>!Number.isSafeInteger(r.bytes)||r.bytes<0||r.bytes>512*1024*1024||!/^[a-f0-9]{64}$/.test(r.sha256)||!Number.isSafeInteger(r.mode)||r.mode<0||(r.mode&0o7022)!==0))throw fail("manifest-bound");
  const manifest=Buffer.from(JSON.stringify({schemaVersion:1,scope:"independent-packaged-launch-rehearsal",identifier:independentIdentifier,inventory,installerVerified:false,signedVerified:false,updateFeedConfigured:false,releaseStatus:"blocked"},null,2)+"\n");
  if(manifest.length>32*1024*1024)throw fail("manifest-bound");
  return manifest;
}
async function freePort(){
  const socket=createServer();
  await new Promise((ok,reject)=>{socket.once("error",reject);socket.listen(independentPort,"127.0.0.1",ok);}).catch(()=>{throw fail("port-not-free");});
  await new Promise(ok=>socket.close(ok));
}
function processRows(){
  const result=spawnSync("ps",["-eo","pid=,ppid=,pgid=,sid=,stat="],{encoding:"utf8",maxBuffer:1024*1024});
  if(result.status!==0)throw fail("process-evidence");
  return result.stdout.trim().split("\n").map(line=>line.trim().split(/\s+/)).map(([pid,parent,group,session,state])=>({pid:Number(pid),parent:Number(parent),group:Number(group),session:Number(session),state}));
}
const alive=(group,session)=>group&&session&&processRows().some(row=>row.group===group&&row.session===session&&!row.state.startsWith("Z"));
async function ownChild(appPid,node,runtime){
  for(const row of processRows().filter(r=>r.parent===appPid&&r.session===appPid&&r.group===r.pid&&!r.state.startsWith("Z"))){
    try{if(await realpath("/proc/"+row.pid+"/exe")===node&&await realpath("/proc/"+row.pid+"/cwd")===runtime)return row.pid;}catch{/* child may exit before read */}
  }
  return null;
}
async function waitForQuiescence(pid,session){
  for(let i=0;i<50&&alive(pid,session);i++)await delay(100);
  return !alive(pid,session);
}
function killGroup(pid,session){
  if(pid&&alive(pid,session))try{process.kill(-pid,"SIGKILL");}catch(e){if(e.code!=="ESRCH")throw e;}
}
export function packagedLaunchProof(manifestHash,owned){
  if(!/^[a-f0-9]{64}$/.test(manifestHash??"")||typeof owned!=="boolean")throw fail("launch-proof-scope");
  return {receiptObserver:"dedicated-packaged-read-only-ipc",observerAdmitted:true,actualOwnedChild:true,ownLoopbackIdentity:true,actualProductionAssets:true,actualNativeSidebarComposerHistory:true,syntheticReadOnlySession:true,updateDenied:true,cleanNativeExit:true,ownedChildReaped:true,portReleased:true,lockReleased:true,idleSessionVerified:true,ownedSdkRuntimeObserved:owned,observedManifestSha256:manifestHash};
}
export function packagedPromptLaunchProof(manifestHash,deltas){
  if(!Number.isSafeInteger(deltas)||deltas<2||deltas>512)throw fail("prompt-marker");
  return {...packagedLaunchProof(manifestHash,true),receiptObserver:"dedicated-packaged-synthetic-prompt-ipc",syntheticReadOnlySession:false,initialReadOnlySessionVerified:true,actualComposerSend:true,actualReplyVisible:true,agentSettled:true,promptDone:true,streamedTextDeltas:deltas};
}
export function packagedColdLaunchProof(manifestHash,navigationMode){if(!coldNavigationModes.has(navigationMode))throw fail("cold-navigation-mode");return {...packagedLaunchProof(manifestHash,true),receiptObserver:"dedicated-packaged-synthetic-cold-readback-ipc",navigationMode,noLiveBeforeSelection:navigationMode==="observer-selected",persistedHistoryVerified:true,noComposerSend:true,verifiedMessages:4};}
// Diagnostic only: distinguish native process termination from closure of
// inherited stdout/stderr. Neither is a substitute for the normal exit gate.
export function nativeTerminationDiagnostic(child,outcome,restartMarkers){
  const signalClass=value=>["SIGABRT","SIGSEGV","SIGBUS","SIGKILL","SIGTERM","SIGPIPE","SIGTRAP","SIGILL"].includes(value)?value:value?"other":null;
  const codeClass=value=>value===0?"zero":Number.isInteger(value)?"nonzero":"unknown";
  return {process:child.signalCode?"signalled":Number.isInteger(child.exitCode)?"exited":"running",
    processExit:codeClass(child.exitCode),processSignal:signalClass(child.signalCode),
    close:!outcome?"not-observed":outcome.signal==="spawn-error"?"spawn-error":outcome.signal?"signalled":"exited",
    closeExit:codeClass(outcome?.code),closeSignal:signalClass(outcome?.signal),
    stdoutEnded:child.stdout?.readableEnded===true,stderrEnded:child.stderr?.readableEnded===true,
    coldReceipt:restartMarkers.length===0?"none":restartMarkers.length===1&&coldNavigationModes.has(restartMarkers[0])?restartMarkers[0]:"invalid"};
}
export function expectedPackagedVariant(markers,admissions,variants,expectedOwned){
  return markers===1&&admissions===1&&typeof expectedOwned==="boolean"&&Array.isArray(variants)&&variants.length===1&&variants[0]===(expectedOwned?"owned":"compatible");
}
async function launch({base,binary,node,runtime,manifestHash,expectedOwned=false,installedPrompt=false,installedRestart=null,privateCustody=null}){
  if(((installedPrompt||installedRestart)&&!expectedOwned)||(installedPrompt&&installedRestart))throw fail("prompt-variant");
  await freePort();
  const root=independentDataRoot(base),token=randomBytes(32).toString("hex"),instance=randomBytes(32).toString("hex");
  if(installedRestart&&(!/^[a-f0-9]{64}$/.test(installedRestart.prior?.token??"")||!/^[a-f0-9]{64}$/.test(installedRestart.prior?.instance??"")||new Set([token,instance,installedRestart.prior.token,installedRestart.prior.instance]).size!==4))throw fail("installed-restart-instance");
  const env=independentEnvironment(process.env,root,{server:true,launch:{token,instance}});
  await prepareIndependentStorage(root,env);
  Object.assign(env,{PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL:"1",PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256:manifestHash});
  if(installedPrompt)env.PI_INDEPENDENT_PACKAGED_PROMPT_FIXTURE="1";
  if(installedRestart){const {entryIds,leafId}=installedRestart.history;env.PI_INDEPENDENT_PACKAGED_RESTART_FIXTURE="1";env.PI_INDEPENDENT_PACKAGED_RESTART_HISTORY_JSON=JSON.stringify({entryIds,leafId});}
  for(const key of ["DISPLAY","XAUTHORITY","DBUS_SESSION_BUS_ADDRESS"])if(process.env[key])env[key]=process.env[key];
  const lock=join(env.XDG_RUNTIME_DIR,independentIdentifier,"pi-agent.lock");
  let child,exited,serverPid,identity=false,markers=0,admissions=0,variants=[],promptMarkers=[],restartMarkers=[],overflow=false,remaining="",outcome;
  const phases=new Set();
  try{
    child=spawn(binary,[],{cwd:base,env,stdio:["ignore","pipe","pipe"],detached:true});
    exited=new Promise(ok=>{child.once("error",()=>ok({code:null,signal:"spawn-error"}));child.once("close",(code,signal)=>ok({code,signal}));});
    child.stdout.on("data",chunk=>{
      remaining+=chunk.toString("utf8");if(remaining.length>65536){overflow=true;remaining="";return;}
      const lines=remaining.split("\n");remaining=lines.pop();markers+=lines.filter(line=>line.trim()===marker).length;
      admissions+=lines.filter(line=>line.trim()===admittedMarker).length;
      for(const line of lines)if(line.startsWith(restartPrefix)){const mode=line.slice(restartPrefix.length);if(restartMarkers.length>=2||!coldNavigationModes.has(mode))overflow=true;else restartMarkers.push(mode);}
      for(const line of lines)if(line.startsWith(variantPrefix)){if(variants.length>=2)overflow=true;else variants.push(line.slice(variantPrefix.length));}
      for(const line of lines)if(line.startsWith(promptPrefix)){if(promptMarkers.length>=2||!/^\d{1,3}$/.test(line.slice(promptPrefix.length)))overflow=true;else promptMarkers.push(Number(line.slice(promptPrefix.length)));}
      for(const line of lines)if(line.startsWith(phasePrefix)&&knownPhases.has(line.slice(phasePrefix.length)))phases.add(line.slice(phasePrefix.length));
    });child.stderr.resume();
    // No external Node is ever started here. Verify a direct, distinct process
    // group child with the actual relocated Node exe and server cwd.
    const deadline=Date.now()+180000;
    while(Date.now()<deadline&&child.exitCode===null&&child.signalCode===null){
      if(!serverPid)serverPid=await ownChild(child.pid,node,runtime);
      if(serverPid&&!identity){
        const response=await fetch(rootUrl+"/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(750)}).catch(()=>null);
        if(response){
          if(response.status!==204||response.headers.get("x-pi-desktop-instance")!==instance)throw fail("child-identity");
          if((await readFile(lock,"utf8")).trim()!==String(child.pid))throw fail("native-lock");
          identity=true;
        }
      }
      await delay(100);
    }
    outcome=await Promise.race([exited,delay(2000,null,{ref:false})]);
    if(outcome?.code!==0||outcome.signal!==null||!serverPid||!identity||!expectedPackagedVariant(markers,admissions,variants,expectedOwned)||(installedPrompt?promptMarkers.length!==1||promptMarkers[0]<2||promptMarkers[0]>512:promptMarkers.length!==0)||restartMarkers.length!==(installedRestart?1:0)||overflow){
      // Only diagnose the exact synthetic child after the normal WebView
      // path has failed. Recheck the direct child/executable/cwd and instance;
      // never print response contents, tokens, raw errors, or user paths.
      let serverApi={status:child.exitCode!==null||child.signalCode!==null?"native-already-exited":!serverPid?"server-never-identified":"direct-child-not-reverified"};
      if(child.exitCode===null&&child.signalCode===null&&serverPid&&await ownChild(child.pid,node,runtime)===serverPid){
        serverApi={status:"direct-child-identity-not-reverified"};
        const response=await fetch(rootUrl+"/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(1500)}).catch(()=>null);
        if(response?.status===204&&response.headers.get("x-pi-desktop-instance")===instance)serverApi=await diagnoseCombinedApi(token);
      }
      console.error(JSON.stringify({phase:"packaged-native-workbench",nativeExit:outcome?.code??null,termination:nativeTerminationDiagnostic(child,outcome,restartMarkers),ownedChild:!!serverPid,identity,markers,admissions,variant:variants.length===1&&["owned","compatible"].includes(variants[0])?variants[0]:"unverified",phases:[...phases],overflow,serverApi}));
      throw fail("actual-workbench");
    }
    if(!await waitForQuiescence(child.pid,child.pid)||!await waitForQuiescence(serverPid,child?.pid)||await access("/proc/"+serverPid).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;})||
      await access(lock).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;}))throw fail("clean-process-exit");
    await freePort();
    if(privateCustody){privateCustody.token=token;privateCustody.instance=instance;}
    return installedRestart?packagedColdLaunchProof(manifestHash,restartMarkers[0]):installedPrompt?packagedPromptLaunchProof(manifestHash,promptMarkers[0]):packagedLaunchProof(manifestHash,expectedOwned);
  }finally{
    // Only kill a group that was verified to be our exact owned child. Parent
    // has a kernel death signal for its Node child if the parent fails.
    killGroup(child?.pid,child?.pid);killGroup(serverPid,child?.pid);
    if(exited)await Promise.race([exited,delay(5000,null,{ref:false})]);
    if(!await waitForQuiescence(child?.pid,child?.pid)||!await waitForQuiescence(serverPid,child?.pid))throw fail("cleanup");
  }
}
const materializerScope="private-independent-development-materializer";
const materializerFlag="--independent-development-install-rehearsal";
const cliOptIn="PI_INDEPENDENT_DEVELOPMENT_INSTALL_REHEARSAL";
export function materializerReceipt({operation,manifestSha256,files,bytes}){
  if(!["install","remove"].includes(operation)||!/^[a-f0-9]{64}$/.test(manifestSha256)||
    (operation==="install"&&(!Number.isSafeInteger(files)||files<1||files>50001||!Number.isSafeInteger(bytes)||bytes<1||bytes>1568*1024*1024)))throw fail("materializer-receipt-arguments");
  const common={schemaVersion:1,scope:materializerScope,status:operation==="install"?"installed":"removed",manifestSha256};
  return operation==="install"?{...common,files,bytes}:common;
}
function materializerCall({binary,sourceParent,manifestSha256,operation,expected,refusal,optIn=true,extraArgs=[]}){
  if(!["install","remove"].includes(operation)||!/^[a-f0-9]{64}$/.test(manifestSha256))throw fail("materializer-arguments");
  const env={LANG:"C",PI_AGENT_INDEPENDENT_DEV:"1",PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256:manifestSha256,...(optIn?{[cliOptIn]:"1"}:{})};
  // Same verified native binary, not a script or user-selected installer.
  // No inherited home/credentials/display/model settings, no shell fallback.
  const result=spawnSync(binary,[materializerFlag,operation,...extraArgs],{cwd:sourceParent,env,encoding:"utf8",timeout:300000,killSignal:"SIGKILL",maxBuffer:16384});
  let body;
  try{body=JSON.parse(result.stdout?.trim());}catch{/* fixed diagnostic below */}
  const expectedReceipt=refusal?{schemaVersion:1,scope:materializerScope,status:"refused",code:refusal}:expected;
  if(result.error||result.signal!==null||result.status!==(refusal?2:0)||!equal(body,expectedReceipt)){
    const known=new Set(["unadmitted-file-set","portable-path","portable-collision","busy","occupied","native-lock","materializer-refused"]);
    console.error(JSON.stringify({phase:"private-native-materializer",operation,exitCode:result.status??null,
      status:body?.status==="refused"?"refused":"unverified",code:known.has(body?.code)?body.code:"invalid-receipt"}));
    throw fail("materializer-receipt");
  }
  return body;
}
async function absent(path){
  if(await lstat(path).then(()=>true,error=>{if(error.code==="ENOENT")return false;throw error;}))throw fail("materializer-target-present");
}
// The actual selected session maintains its SSE connection even when idle;
// the pinned SDK's createAgentSession restores one missing thinking setting
// in the existing transcript. This is runtime evolution, not an installer
// write. Only that exact append on top of the original bytes is eligible.
export const privateMaterializerSentinel=Buffer.from("PIXH private development materializer synthetic profile sentinel v1\n");
export function classifySyntheticTranscriptEvolution({before,after,beforeMode,afterMode}){
  const info={beforeBytes:before.length,afterBytes:after.length,modeUnchanged:beforeMode===afterMode,
    originalPrefixPreserved:after.length>=before.length&&after.subarray(0,before.length).equals(before)};
  const refused=reason=>({...info,status:"refused",reason});
  if(!info.modeUnchanged||!info.originalPrefixPreserved||after.length>before.length+1024)return refused("mode-prefix-or-bound");
  if(after.equals(before))return {...info,status:"unchanged",addedRecords:0};
  const suffix=after.subarray(before.length).toString("utf8");
  if(!suffix.endsWith("\n")||suffix.slice(0,-1).includes("\n"))return refused("not-single-record");
  let row;
  try{row=JSON.parse(suffix);}catch{return refused("invalid-record");}
  if(!row||!equal(Object.keys(row).sort(),["id","parentId","thinkingLevel","timestamp","type"])||
    row.type!=="thinking_level_change"||row.parentId!=="combined-assistant"||row.thinkingLevel!=="off"||
    typeof row.id!=="string"||!/^[a-f0-9]{8}$/.test(row.id)||
    typeof row.timestamp!=="string"||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.timestamp)||
    !Number.isFinite(Date.parse(row.timestamp))||new Date(row.timestamp).toISOString()!==row.timestamp)return refused("unapproved-runtime-record");
  return {...info,status:"sdk-initial-thinking-metadata-appended",addedRecords:1};
}
async function assertDifferentFile(a,b){
  const [one,two]=await Promise.all([lstat(a),lstat(b)]);
  if(one.nlink!==1||two.nlink!==1||(one.dev===two.dev&&one.ino===two.ino))throw fail("materializer-file-alias");
}

/** Pure exact owned manifest derivation; the native schema is unchanged.
 * This neither grants live stage custody nor permits a package launch. */
export function ownedDirectoryManifest({inventory,proof,guardBytes,compatibleManifestSha256}){
  const sha=/^[a-f0-9]{64}$/;
  if(!Array.isArray(inventory)||inventory.length>50000||!Buffer.isBuffer(guardBytes)||guardBytes.length<1||guardBytes.length>1024*1024||
      !sha.test(compatibleManifestSha256??"")||!Number.isSafeInteger(proof?.binary?.bytes)||proof.binary.bytes<1||!sha.test(proof.binary.sha256??""))throw fail("owned-manifest-scope");
  const expected=new Map();
  for(const item of inventory){const path=item.destinationPath;
    if(typeof path!=="string"||expected.has(path)||path===binaryRel||path===guardRel||!path.startsWith("resources/")||!Number.isSafeInteger(item.bytes)||item.bytes<0||!sha.test(item.sha256)||
        item.stagedMode!==0o600||!["verified-runtime","verified-npm-runtime","verified-attribution"].includes(item.category))throw fail("owned-manifest-scope");
    expected.set(path,{bytes:item.bytes,sha256:item.sha256,mode:item.category==="verified-runtime"?item.sourceMode:0o600});
  }
  expected.set(binaryRel,{bytes:proof.binary.bytes,sha256:proof.binary.sha256,mode:0o700});
  expected.set(guardRel,{bytes:guardBytes.length,sha256:digest(guardBytes),mode:0o600});
  const manifest=launcherManifest(expected),manifestSha256=digest(manifest);
  if(manifestSha256===compatibleManifestSha256)throw fail("owned-manifest-not-distinct");
  return {expected,manifest,manifestSha256,manifestBytes:manifest.length,installedFiles:expected.size+1,installedBytes:[...expected.values()].reduce((n,row)=>n+row.bytes,manifest.length)};
}
/** Aggregate readback: rederive the *entire* strict native manifest from the
 * verified owned stage, not an asserted manifest hash/count. */
export function verifyOwnedDirectoryMaterializationReceipt({owned,proof,source,run,compatibleManifestSha256,guardBytes,installedPrompt=false}){
  try{
    const stage=owned.ownedResourceStage,physical=stage.physicalStage,layout=ownedDirectoryManifest({inventory:physical.inventory,proof,guardBytes,compatibleManifestSha256});
    const r=installedPrompt?owned.ownedInstalledPrompt:owned.ownedDirectoryMaterialization,audit=r?.launchAudit,sha=/^[a-f0-9]{64}$/,deltas=r?.ownedLaunch?.streamedTextDeltas;
    const evolutionVerified=installedPrompt?
      r?.runtimeTranscriptEvolution==="fixed-composer-turn-appended"&&Number.isSafeInteger(r.runtimeTranscriptAddedRecords)&&r.runtimeTranscriptAddedRecords>=3&&r.runtimeTranscriptAddedRecords<=16&&r.syntheticTranscriptBeforeSha256!==r.syntheticTranscriptAfterSha256&&
      Number.isSafeInteger(deltas)&&deltas>=2&&deltas<=512&&owned.ownedDirectoryMaterialization?.ownedManifestSha256===layout.manifestSha256&&owned.ownedDirectoryMaterialization?.temporaryRootsRemoved===true&&equal(owned.ownedDirectoryMaterialization.ownedLaunch,packagedLaunchProof(layout.manifestSha256,true)):
      ((r?.runtimeTranscriptEvolution==="unchanged"&&r.runtimeTranscriptAddedRecords===0&&r.syntheticTranscriptBeforeSha256===r.syntheticTranscriptAfterSha256)||(r?.runtimeTranscriptEvolution==="sdk-initial-thinking-metadata-appended"&&r.runtimeTranscriptAddedRecords===1&&r.syntheticTranscriptBeforeSha256!==r.syntheticTranscriptAfterSha256));
    if(!r||!sha.test(r.syntheticTranscriptBeforeSha256??"")||!sha.test(r.syntheticTranscriptAfterSha256??"")||
      !evolutionVerified||
      audit?.schemaVersion!==1||audit.scope!=="disposable-execution-copy-not-admitted-payload"||audit.preLaunchLayoutSha256!==layout.manifestSha256||audit.admittedSourceUnchanged!==true||audit.admittedExecutionFilesUnchanged!==true||audit.generatedOutputAdmittedAsPayload!==false||audit.prohibitedContentFindings!==0||
      !Number.isSafeInteger(audit.generatedFiles)||audit.generatedFiles<0||audit.generatedFiles>2048||!Number.isSafeInteger(audit.generatedBytes)||audit.generatedBytes<0||audit.generatedBytes>128*1024*1024||!sha.test(audit.outputInventorySha256??"")||
      !equal(Object.keys(audit.categories??{}).sort(),["dependency-cache","next-cache","other-isolated-server-output"])||Object.values(audit.categories).some(n=>!Number.isSafeInteger(n)||n<0)||Object.values(audit.categories).reduce((a,b)=>a+b,0)!==audit.generatedFiles)return false;
    if(installedPrompt&&(audit.generatedFiles!==0||audit.generatedBytes!==0||audit.outputInventorySha256!==digest(Buffer.from("[]"))))return false;
    const cold=r.installedColdReadback;
    if(installedPrompt&&(!cold||!coldNavigationModes.has(cold.navigationMode)||!sha.test(cold.entryIdsSha256??"")||!sha.test(cold.leafIdSha256??"")||!equal(cold,{schemaVersion:1,status:"verified-real-installed-owned-cold-readback",ownedManifestSha256:layout.manifestSha256,transcriptSha256:r.syntheticTranscriptAfterSha256,entryIdsSha256:cold.entryIdsSha256,leafIdSha256:cold.leafIdSha256,verifiedMessages:4,
      sameInstalledDirectory:true,samePrivateProfile:true,freshTokenAndInstance:true,firstChildReaped:true,secondChildReaped:true,readOnly:true,navigationMode:cold.navigationMode,noLiveBeforeSelection:cold.navigationMode==="observer-selected",noComposerSend:true,transcriptBytesUnchanged:true,settingsUnchanged:true,modelsUnchanged:true,sentinelPreserved:true,
      noAdditionalProviderCalls:true,providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,externalProviderCalls:0,restartLaunch:packagedColdLaunchProof(layout.manifestSha256,cold.navigationMode),restartAudit:audit,productionExecutionAuthorized:false})))return false;
    if(installedPrompt&&!verifyPrivateDebReceipt(r.ownedDeb,layout.expected,layout.manifest))return false;
    const exactRemoval=audit.generatedFiles===0;
    return equal(r,{schemaVersion:installedPrompt?4:2,...(installedPrompt?{ownedDeb:r.ownedDeb}:{}),status:installedPrompt?"verified-actual-private-owned-installed-prompt":"verified-actual-private-owned-directory-launch",scope:installedPrompt?"owned-private-directory-composer-prompt-remove-rehearsal":"owned-private-directory-install-launch-remove-rehearsal",variant:"owned-pinned-unbundled-sdk",source,readbackRun:run,
      baseLayoutSha256:owned.baseLayoutSha256,ownedLayoutSha256:owned.ownedLayoutSha256,ownedResourceInventorySha256:physical.resourceInventorySha256,promptTranscriptSha256:stage.promptTranscriptSha256,
      compatibleManifestSha256,ownedManifestSha256:layout.manifestSha256,manifestBytes:layout.manifestBytes,installedFiles:layout.installedFiles,installedBytes:layout.installedBytes,sourceLauncherSha256:proof.binary.sha256,guardSha256:digest(guardBytes),guardBytes:guardBytes.length,
      sourceStageLiveVerified:true,installedExactBytesModesVerified:true,installedNonAliased:true,wrongCompatibleManifestRefused:true,wrongSourceRefused:true,optOutRefused:true,arbitraryTargetRefused:true,occupiedTargetRefused:true,
      syntheticProfileSha256:digest(privateMaterializerSentinel),syntheticProfilePreserved:true,syntheticTranscriptBeforeSha256:r.syntheticTranscriptBeforeSha256,syntheticTranscriptAfterSha256:r.syntheticTranscriptAfterSha256,
      runtimeTranscriptEvolution:r.runtimeTranscriptEvolution,runtimeTranscriptAddedRecords:r.runtimeTranscriptAddedRecords,originalTranscriptPrefixPreserved:true,postLaunchRemoval:exactRemoval?"verified-exact-removal":"refused-unadmitted-runtime-output",runtimeOutputDeletedToPass:false,exactRemovalVerified:exactRemoval,sourceUnchanged:true,
      ownedLaunch:installedPrompt?packagedPromptLaunchProof(layout.manifestSha256,deltas):packagedLaunchProof(layout.manifestSha256,true),launchAudit:audit,
      ...(installedPrompt?{installedPromptExecution:{schemaVersion:1,status:"verified-real-installed-owned-composer-loopback-prompt",fixedPromptSha256:digest(fixturePrompt),fixedReplySha256:digest(fixtureReply),priorIdleManifestSha256:layout.manifestSha256,
        providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,streamedTextDeltas:deltas,usage:{input:11,output:3,totalTokens:14},assistantStopReason:"stop",agentSettled:true,promptDone:true,actualComposerSend:true,actualReplyVisible:true,persistedTranscripts:1,systemMetadataRecords:1,transcriptSha256:r.syntheticTranscriptAfterSha256,productionExecutionAuthorized:false,externalProviderCalls:0},installedColdReadback:cold}:{}),actualAppLaunched:true,systemInstallationPerformed:false,productionExecutionAuthorized:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked",temporaryRootsRemoved:true});
  }catch{return false;}
}
async function ownedScratchIdentity(root){const meta=await lstat(root);if(await realpath(root)!==root||!meta.isDirectory()||meta.uid!==process.getuid()||(meta.mode&0o777)!==0o700)throw fail("owned-materializer-scratch");return {dev:meta.dev,ino:meta.ino};}
async function removeOwnedScratch(root,identity){if(identity){if(!equal(await ownedScratchIdentity(root),identity))throw fail("owned-materializer-scratch-changed");await rm(root,{recursive:true,force:false,maxRetries:10,retryDelay:100});await absent(root);}}
/** Actual private directory install/launch/remove. Must consume the exact LIVE
 * physical owned stage handle, after source-owned prompt + cold readback.
 * Launches the same admitted private installed directory once for fixed
 * synthetic read-only UI evidence; never builds a bundle or system install. */
export async function rehearseOwnedDirectoryMaterialization(args){return rehearseOwnedDirectoryMaterializationInternal(args,false);}
export async function rehearseOwnedInstalledPrompt(args,idleReceipt){
  if(idleReceipt?.status!=="verified-actual-private-owned-directory-launch"||!equal(idleReceipt.source,args.source)||!equal(idleReceipt.readbackRun,args.run)||
     idleReceipt.ownedResourceInventorySha256!==args.plannedStage.resourceInventorySha256||idleReceipt.ownedLayoutSha256!==args.plannedStage.overlayLayoutSha256||idleReceipt.promptTranscriptSha256!==args.transcriptSha256||
     idleReceipt.compatibleManifestSha256!==args.compatibleManifestSha256||idleReceipt.temporaryRootsRemoved!==true||!equal(idleReceipt.ownedLaunch,packagedLaunchProof(idleReceipt.ownedManifestSha256,true)))throw fail("installed-prompt-idle-proof");
  return rehearseOwnedDirectoryMaterializationInternal(args,true,idleReceipt.ownedManifestSha256);
}
async function rehearseOwnedDirectoryMaterializationInternal({handle,stageRows,plannedStage,source,run,proof,artifactBinary,compatibleManifestSha256,transcriptSha256,verifySource,verifyFiles,auditFiles,fileProof,readCommitted},installedPrompt,priorIdleManifest){
  if(process.platform!=="linux"||process.arch!=="x64"||!process.env.DISPLAY||!process.env.DBUS_SESSION_BUS_ADDRESS||!equal(plannedStage?.source,source)||!equal(plannedStage?.readbackRun,run)||
      plannedStage?.scope!=="private-owned-resource-stage-plan-not-authority"||plannedStage.productionExecutionAuthorized!==false||!(/^[a-f0-9]{64}$/).test(transcriptSha256))throw fail("owned-materializer-scope");
  const admitted=admitPixhRuntimeSource(handle,stageRows);
  if(admitted.binding.scope!=="physical-pixh-linux-stage-with-npm-and-notices"||admitted.binding.resourceInventorySha256!==plannedStage.resourceInventorySha256)throw fail("owned-materializer-stage");
  await admitted.verifyStage();await verifySource();
  const originalLauncher=await fileProof(artifactBinary);
  if(originalLauncher.bytes!==proof.binary.bytes||originalLauncher.sha256!==proof.binary.sha256)throw fail("owned-materializer-launcher");
  const guardBytes=readCommitted("scripts/independent-standalone-network.cjs");
  if(!Buffer.isBuffer(guardBytes)||!guardBytes.equals(await readFile(guard)))throw fail("owned-materializer-guard");
  const layout=ownedDirectoryManifest({inventory:plannedStage.inventory,proof,guardBytes,compatibleManifestSha256}),{expected,manifest,manifestSha256,manifestBytes,installedFiles,installedBytes}=layout;
  if(installedPrompt&&priorIdleManifest!==manifestSha256)throw fail("installed-prompt-manifest");
  if(admitted.rows.size!==expected.size-2||[...admitted.rows].some(([path,row])=>!equal(row,expected.get(path))))throw fail("owned-materializer-stage");
  const temp=await realpath("/tmp"),fs=await statfs(temp);
  if(Number(fs.bavail)*Number(fs.bsize)<2*installedBytes+256*1024*1024)throw fail("owned-materializer-disk");
  const sourceParent=await mkdtemp(join(temp,"pi-independent-packaged-install-source-")),sourceIdentity=await ownedScratchIdentity(sourceParent);
  const nonce=basename(sourceParent).slice("pi-independent-packaged-install-source-".length),base=join(temp,"pi-independent-packaged-launch-"+nonce);
  let targetIdentity,receipt,trap;
  try{
    await mkdir(base,{mode:0o700});targetIdentity=await ownedScratchIdentity(base);
    const sourcePkg=join(sourceParent,"development-package"),pkg=join(base,"development-package"),sourceBinary=join(sourcePkg,binaryRel);
    await mkdir(sourcePkg,{mode:0o700});
    for(const [path,row] of admitted.rows){const from=admitted.paths.get(path),to=join(sourcePkg,path);
      if(typeof from!=="string"||!equal(await fileProof(from),{...row,mode:0o600}))throw fail("owned-materializer-stage-file");
      await mkdir(dirname(to),{recursive:true,mode:0o700});await copyFile(from,to,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);await chmod(to,row.mode);await assertDifferentFile(from,to);
    }
    await mkdir(dirname(sourceBinary),{mode:0o700});await copyFile(artifactBinary,sourceBinary,constants.COPYFILE_EXCL);await chmod(sourceBinary,0o700);await assertDifferentFile(artifactBinary,sourceBinary);
    const wrongBinary=join(sourceParent,"wrong-native");await copyFile(sourceBinary,wrongBinary,constants.COPYFILE_EXCL);await chmod(wrongBinary,0o700);
    if(!equal(await fileProof(wrongBinary),expected.get(binaryRel)))throw fail("owned-materializer-launcher");
    await writeFile(join(sourcePkg,guardRel),guardBytes,{flag:"wx",mode:0o600});await writeFile(join(sourcePkg,"manifest.json"),manifest,{flag:"wx",mode:0o600});
    // The prompt/cold acceptance consumes an independent extraction of the
    // actual owned .deb, not the loose input tree or the compatible archive.
    const ownedDeb=installedPrompt?await rehearsePrivateDeb({sourceParent,expected,manifest,verifyFiles}):null;
    if(installedPrompt&&!verifyPrivateDebReceipt(ownedDeb,expected,manifest))throw fail("owned-deb-inspection");
    const verifyMaterializerSource=async()=>{if(!equal(await ownedScratchIdentity(sourceParent),sourceIdentity)||!equal(await ownedScratchIdentity(base),targetIdentity))throw fail("owned-materializer-scratch-changed");await admitted.verifyStage();await verifySource();if(!equal(await fileProof(artifactBinary),originalLauncher))throw fail("owned-materializer-launcher");await verifyFiles(sourcePkg,expected,manifest);};
    const invoke=async(operation,options={})=>{await verifyMaterializerSource();return materializerCall({binary:sourceBinary,sourceParent,manifestSha256,operation,expected:materializerReceipt({operation,manifestSha256,files:installedFiles,bytes:installedBytes}),...options});};
    await invoke("install",{manifestSha256:compatibleManifestSha256,refusal:"materializer-refused"});await absent(pkg);await absent(independentDataRoot(base));
    await invoke("install",{binary:wrongBinary,refusal:"materializer-refused"});await absent(pkg);await absent(independentDataRoot(base));
    await invoke("install",{optIn:false,refusal:"materializer-refused"});await absent(pkg);await absent(independentDataRoot(base));
    await invoke("install",{extraArgs:[join(base,"unexpected-target")],refusal:"materializer-refused"});await absent(pkg);await absent(independentDataRoot(base));
    const root=independentDataRoot(base),env=independentEnvironment({},root,{server:true});await prepareIndependentStorage(root,env);
    const sentinel=join(env.HOME,".pixh-materializer-rehearsal-sentinel");await writeFile(sentinel,privateMaterializerSentinel,{flag:"wx",mode:0o600});
    const sentinelProof=await fileProof(sentinel),sentinelPreserved=async()=>{if(!equal(sentinelProof,await fileProof(sentinel)))throw fail("owned-materializer-profile");};
    if(sentinelProof.sha256!==digest(privateMaterializerSentinel))throw fail("owned-materializer-profile");
    const verifyInstalled=async()=>{await verifyFiles(pkg,expected,manifest);const paths=[...expected.keys(),"manifest.json"];
      for(let i=0;i<paths.length;i+=16)await Promise.all(paths.slice(i,i+16).map(path=>assertDifferentFile(join(sourcePkg,path),join(pkg,path))));
      await sentinelPreserved();await verifyMaterializerSource();};
    await invoke("install");await verifyInstalled();await invoke("install",{refusal:"occupied"});await verifyInstalled();
    // The exact admitted installed package is launched with a fresh synthetic
    // profile. Only the explicit owned prompt variant may send the fixed turn.
    const cwd=await seedCombinedSession(env.PI_CODING_AGENT_DIR,{installedPrompt});
    let settingsPath,modelsPath,settingsBytes,modelsBytes,settingsProof,modelsProof;
    if(installedPrompt){
      trap=await createOwnedInstalledPromptTrap();
      settingsPath=join(env.PI_CODING_AGENT_DIR,"settings.json");modelsPath=join(env.PI_CODING_AGENT_DIR,"models.json");
      settingsBytes=Buffer.from(JSON.stringify({defaultProvider:"synthetic",defaultModel:"plain",defaultThinkingLevel:"off",enabledModels:["synthetic/plain"],retry:{enabled:false},compaction:{enabled:false},cacheWarming:"off"})+"\n");
      modelsBytes=Buffer.from(JSON.stringify({providers:{synthetic:{baseUrl:trap.url,api:"openai-completions",apiKey:"synthetic-not-a-real-key",models:[{id:"plain",reasoning:false,contextWindow:8192,maxTokens:1024}]}}})+"\n");
      await writeFile(settingsPath,settingsBytes,{flag:"wx",mode:0o600});await writeFile(modelsPath,modelsBytes,{flag:"wx",mode:0o600});
      settingsProof=await fileProof(settingsPath);modelsProof=await fileProof(modelsPath);
      if(settingsProof.mode!==0o600||modelsProof.mode!==0o600||settingsProof.sha256!==digest(settingsBytes)||modelsProof.sha256!==digest(modelsBytes))throw fail("installed-prompt-profile");
      trap.arm();
    }
    const transcript=join(env.PI_CODING_AGENT_DIR,"sessions","combined-workbench-fixture","2026-01-01T00-00-00.000Z_independent-combined-workbench-fixture.jsonl");
    const transcriptBeforeProof=await fileProof(transcript);if(transcriptBeforeProof.bytes>16*1024)throw fail("owned-launch-transcript");
    const transcriptBefore=await readFile(transcript);if(transcriptBefore.length!==transcriptBeforeProof.bytes||digest(transcriptBefore)!==transcriptBeforeProof.sha256)throw fail("owned-launch-transcript");
    const firstCustody={};
    const fileIdentity=async path=>{const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||st.uid!==process.getuid()||await realpath(path)!==path)throw fail("installed-restart-file-identity");return {dev:st.dev,ino:st.ino};};
    const profileIdentity=async()=>({root:await ownedScratchIdentity(root),home:await ownedScratchIdentity(env.HOME),agent:await ownedScratchIdentity(env.PI_CODING_AGENT_DIR)});
    const installedIdentity=async()=>({package:await ownedScratchIdentity(pkg),binary:await fileIdentity(join(pkg,binaryRel)),node:await fileIdentity(join(pkg,"resources/node/node"))});
    const priorProfile=installedPrompt?await profileIdentity():null,priorInstalled=installedPrompt?await installedIdentity():null;
    const ownedLaunch=await launch({base,binary:join(pkg,binaryRel),node:join(pkg,"resources/node/node"),runtime:join(pkg,"resources/server"),manifestHash:manifestSha256,expectedOwned:true,installedPrompt,privateCustody:installedPrompt?firstCustody:null});
    await sentinelPreserved();
    const transcriptAfterProof=await fileProof(transcript);if(transcriptAfterProof.bytes>transcriptBefore.length+(installedPrompt?16384:1024))throw fail("owned-launch-transcript");
    const transcriptAfter=await readFile(transcript);if(transcriptAfter.length!==transcriptAfterProof.bytes||digest(transcriptAfter)!==transcriptAfterProof.sha256)throw fail("owned-launch-transcript");
    let evolution,installedPromptExecution,installedColdReadback;
    if(installedPrompt){
      if(transcriptBeforeProof.mode!==0o600||transcriptAfterProof.mode!==0o600||await countFixtureTranscripts(join(env.PI_CODING_AGENT_DIR,"sessions"))!==1||
        !equal(await fileProof(settingsPath),settingsProof)||!equal(await fileProof(modelsPath),modelsProof)||!equal(await readFile(settingsPath),settingsBytes)||!equal(await readFile(modelsPath),modelsBytes))throw fail("installed-prompt-profile");
      verifyTrapCounts(trap);
      const appended=verifyOwnedInstalledPromptTranscript({before:transcriptBefore,after:transcriptAfter,sessionId:"independent-combined-workbench-fixture",cwd,onMessageMismatch:diagnostic=>console.error(JSON.stringify({phase:"installed-owned-prompt-transcript-mismatch",...diagnostic}))});
      evolution={status:"fixed-composer-turn-appended",addedRecords:appended.addedRecords};
      installedPromptExecution={schemaVersion:1,status:"verified-real-installed-owned-composer-loopback-prompt",fixedPromptSha256:digest(fixturePrompt),fixedReplySha256:digest(fixtureReply),priorIdleManifestSha256:priorIdleManifest,
        providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,streamedTextDeltas:ownedLaunch.streamedTextDeltas,usage:{input:11,output:3,totalTokens:14},assistantStopReason:"stop",agentSettled:true,promptDone:true,actualComposerSend:true,actualReplyVisible:true,
        persistedTranscripts:1,systemMetadataRecords:appended.systemMetadataRecords,transcriptSha256:appended.afterSha256,productionExecutionAuthorized:false,externalProviderCalls:0};
    }else{
      evolution=classifySyntheticTranscriptEvolution({before:transcriptBefore,after:transcriptAfter,beforeMode:transcriptBeforeProof.mode,afterMode:transcriptAfterProof.mode});
      if(evolution.status==="refused")throw fail("owned-launch-transcript");
    }
    const preserved=async()=>{await sentinelPreserved();if(!equal(transcriptAfterProof,await fileProof(transcript)))throw fail("owned-launch-transcript");};
    const auditExpected=new Map(expected);auditExpected.set("manifest.json",{bytes:manifest.length,sha256:manifestSha256,mode:0o600});
    const launchAudit=await auditFiles({target:pkg,expected:auditExpected,layoutSha256:manifestSha256});await verifyMaterializerSource();
    if(installedPrompt&&(launchAudit.generatedFiles!==0||launchAudit.generatedBytes!==0||launchAudit.outputInventorySha256!==digest(Buffer.from("[]"))))throw fail("installed-prompt-generated-output");
    if(installedPrompt){
      const history=installedPromptHistoryIdentity({before:transcriptBefore,after:transcriptAfter,sessionId:"independent-combined-workbench-fixture",cwd});
      const transcriptIdentity=await fileIdentity(transcript),settingsIdentity=await fileIdentity(settingsPath),modelsIdentity=await fileIdentity(modelsPath);
      const retained=async()=>{await preserved();verifyTrapCounts(trap);
        if(!equal(await profileIdentity(),priorProfile)||!equal(await fileIdentity(transcript),transcriptIdentity)||!equal(await fileIdentity(settingsPath),settingsIdentity)||!equal(await fileIdentity(modelsPath),modelsIdentity)||
          !equal(await fileProof(settingsPath),settingsProof)||!equal(await fileProof(modelsPath),modelsProof)||!equal(await readFile(settingsPath),settingsBytes)||!equal(await readFile(modelsPath),modelsBytes)||!equal(await readFile(transcript),transcriptAfter)||await countFixtureTranscripts(join(env.PI_CODING_AGENT_DIR,"sessions"))!==1)throw fail("installed-restart-retained");};
      const exactInstalled=async()=>{await verifyInstalled();if(!equal(await installedIdentity(),priorInstalled))throw fail("installed-restart-package-changed");};
      await retained();await exactInstalled();
      const restartLaunch=await launch({base,binary:join(pkg,binaryRel),node:join(pkg,"resources/node/node"),runtime:join(pkg,"resources/server"),manifestHash:manifestSha256,expectedOwned:true,installedRestart:{history,prior:firstCustody}});
      await retained();await exactInstalled();
      const restartAudit=await auditFiles({target:pkg,expected:auditExpected,layoutSha256:manifestSha256});
      if(!equal(restartAudit,launchAudit))throw fail("installed-restart-output");
      installedColdReadback={schemaVersion:1,status:"verified-real-installed-owned-cold-readback",ownedManifestSha256:manifestSha256,transcriptSha256:history.transcriptSha256,entryIdsSha256:history.entryIdsSha256,leafIdSha256:history.leafIdSha256,verifiedMessages:4,
        sameInstalledDirectory:true,samePrivateProfile:true,freshTokenAndInstance:true,firstChildReaped:true,secondChildReaped:true,readOnly:true,navigationMode:restartLaunch.navigationMode,noLiveBeforeSelection:restartLaunch.noLiveBeforeSelection,noComposerSend:true,transcriptBytesUnchanged:true,settingsUnchanged:true,modelsUnchanged:true,sentinelPreserved:true,
        noAdditionalProviderCalls:true,providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,externalProviderCalls:0,restartLaunch,restartAudit,productionExecutionAuthorized:false};
    }
    let postLaunchRemoval;
    if(launchAudit.generatedFiles===0){await invoke("remove");await absent(pkg);postLaunchRemoval="verified-exact-removal";}
    else{await invoke("remove",{refusal:"unadmitted-file-set"});const unchanged=await auditFiles({target:pkg,expected:auditExpected,layoutSha256:manifestSha256});if(!equal(launchAudit,unchanged))throw fail("owned-launch-removal-mutated");postLaunchRemoval="refused-unadmitted-runtime-output";}
    await preserved();await verifyMaterializerSource();
    if(installedPrompt){verifyTrapCounts(trap);if(!equal(await profileIdentity(),priorProfile)||!equal(await readFile(transcript),transcriptAfter)||!equal(await fileProof(settingsPath),settingsProof)||!equal(await fileProof(modelsPath),modelsProof)||await countFixtureTranscripts(join(env.PI_CODING_AGENT_DIR,"sessions"))!==1)throw fail("installed-restart-final-profile");}
    receipt={schemaVersion:installedPrompt?4:2,...(installedPrompt?{ownedDeb:ownedDeb}:{}),status:installedPrompt?"verified-actual-private-owned-installed-prompt":"verified-actual-private-owned-directory-launch",scope:installedPrompt?"owned-private-directory-composer-prompt-remove-rehearsal":"owned-private-directory-install-launch-remove-rehearsal",variant:"owned-pinned-unbundled-sdk",source,readbackRun:run,
      baseLayoutSha256:plannedStage.baseLayoutSha256,ownedLayoutSha256:plannedStage.overlayLayoutSha256,ownedResourceInventorySha256:plannedStage.resourceInventorySha256,promptTranscriptSha256:transcriptSha256,
      compatibleManifestSha256,ownedManifestSha256:manifestSha256,manifestBytes,installedFiles,installedBytes,sourceLauncherSha256:proof.binary.sha256,guardSha256:digest(guardBytes),guardBytes:guardBytes.length,
      sourceStageLiveVerified:true,installedExactBytesModesVerified:true,installedNonAliased:true,wrongCompatibleManifestRefused:true,wrongSourceRefused:true,optOutRefused:true,arbitraryTargetRefused:true,occupiedTargetRefused:true,
      syntheticProfileSha256:sentinelProof.sha256,syntheticProfilePreserved:true,syntheticTranscriptBeforeSha256:transcriptBeforeProof.sha256,syntheticTranscriptAfterSha256:transcriptAfterProof.sha256,
      runtimeTranscriptEvolution:evolution.status,runtimeTranscriptAddedRecords:evolution.addedRecords,originalTranscriptPrefixPreserved:true,postLaunchRemoval,runtimeOutputDeletedToPass:false,exactRemovalVerified:postLaunchRemoval==="verified-exact-removal",sourceUnchanged:true,
      ownedLaunch,launchAudit,...(installedPrompt?{installedPromptExecution,installedColdReadback}:{}),actualAppLaunched:true,systemInstallationPerformed:false,productionExecutionAuthorized:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked"};
  }finally{try{if(trap)await trap.close();}finally{try{await removeOwnedScratch(base,targetIdentity);}finally{await removeOwnedScratch(sourceParent,sourceIdentity);}}}
  return {...receipt,temporaryRootsRemoved:true};
}
export async function rehearseOwnedPackagedWorkbench({source,run,overlaySha256,stagedResourceSource,expected,artifactBinary,proof,verifySource,verifyFiles,auditFiles,fileProof,npmSourceHandle,readCommitted}){
  if(process.platform!=="linux"||process.arch!=="x64"||!process.env.DISPLAY||!process.env.DBUS_SESSION_BUS_ADDRESS||
    expected.has(guardRel)||expected.has(binaryRel)||stagedResourceSource?.binding?.scope!=="physical-pixh-linux-stage-with-npm-and-notices")throw fail("scope");
  await stagedResourceSource.verifyStage();
  const temp=await realpath("/tmp"),fs=await statfs(temp),bytes=[...expected.values()].reduce((n,r)=>n+r.bytes,0)+proof.binary.bytes;
  // Immutable materializer source + independently materialized target.
  if(bytes>1536*1024*1024||Number(fs.bavail)*Number(fs.bsize)<2*bytes+256*1024*1024)throw fail("disk-bound");
  const sourceParent=await mkdtemp(join(temp,"pi-independent-packaged-install-source-"));
  const nonce=basename(sourceParent).slice("pi-independent-packaged-install-source-".length);
  const base=join(temp,"pi-independent-packaged-launch-"+nonce);
  let targetCreated=false;
  try{
    await mkdir(base,{mode:0o700});targetCreated=true;
    const sourcePkg=join(sourceParent,"development-package"),pkg=join(base,"development-package");
    await mkdir(sourcePkg,{mode:0o700});
    // Copy admitted byte rows only. Never alias or mutate the original overlay.
    for(const [rel,row] of expected){
      const from=stagedResourceSource.paths.get(rel),to=join(sourcePkg,rel);
      if(typeof from!=="string"||!equal(await fileProof(from),{...row,mode:0o600}))throw fail("mapped-stage-row");
      await mkdir(dirname(to),{recursive:true,mode:0o700});
      await copyFile(from,to,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);await chmod(to,row.mode);
      await assertDifferentFile(from,to);
    }
    const sourceBinary=join(sourcePkg,binaryRel),binary=join(pkg,binaryRel);
    await mkdir(dirname(sourceBinary),{mode:0o700});await copyFile(artifactBinary,sourceBinary,constants.COPYFILE_EXCL);await chmod(sourceBinary,0o700);
    expected.set(binaryRel,{...proof.binary,mode:0o700});
    const guardBytes=await readFile(guard);await writeFile(join(sourcePkg,guardRel),guardBytes,{flag:"wx",mode:0o600});
    expected.set(guardRel,{bytes:guardBytes.length,sha256:digest(guardBytes),mode:0o600});
    const manifest=launcherManifest(expected),manifestSha256=digest(manifest);
    await writeFile(join(sourcePkg,"manifest.json"),manifest,{flag:"wx",mode:0o600});
    // The one materializer run now consumes exact bytes extracted from a
    // real isolated Debian archive, rather than the pre-archive directory.
    const privateDeb=await rehearsePrivateDeb({sourceParent,expected,manifest,verifyFiles});
    await verifySource();
    console.log("PIXH actual private Debian archive built and extracted; exact bytes verified (no system install)");
    // Real Tauri bundle-only invocation consumes the already verified archive
    // extraction, without any new native build or second native launch.
    const privateTauriBundle=await rehearsePrivateTauriBundle({sourceParent,expected,manifest,verifyFiles,readCommitted});
    await verifySource();
    console.log("PIXH actual private Tauri Debian bundle generated without rebuilding/patching native binary; extracted bytes supplied to existing private native materializer");
    const manifestRow=await fileProof(join(sourcePkg,"manifest.json"));
    const installedFiles=expected.size+1,installedBytes=[...expected.values()].reduce((n,r)=>n+r.bytes,manifestRow.bytes);
    const verifyMaterializerSource=async()=>{await verifyFiles(sourcePkg,expected,manifest);await verifySource();};
    const invoke=async(operation,options={})=>{
      // The whole source is checked at each install/launch boundary and
      // Rust rehashes it for admitted operations. Recheck the executable
      // and exact manifest immediately before every CLI invocation too.
      if(!equal(expected.get(binaryRel),await fileProof(sourceBinary))||
        !equal(manifestRow,await fileProof(join(sourcePkg,"manifest.json"))))throw fail("materializer-source-mutation");
      return materializerCall({binary:sourceBinary,sourceParent,manifestSha256,operation,
        expected:materializerReceipt({operation,manifestSha256,files:installedFiles,bytes:installedBytes}),...options});
    };
    const verifyInstalled=async()=>{
      await verifyFiles(pkg,expected,manifest);
      for(const rel of [binaryRel,"resources/node/node"])await assertDifferentFile(join(sourcePkg,rel),join(pkg,rel));
      await verifyMaterializerSource();
    };
    await verifyMaterializerSource();
    // Exact opt-in and no destination argument can be bypassed.
    await invoke("install",{optIn:false,refusal:"materializer-refused"});
    await absent(pkg);await absent(independentDataRoot(base));
    await invoke("install",{extraArgs:[join(base,"unexpected-target")],refusal:"materializer-refused"});
    await absent(pkg);await absent(independentDataRoot(base));
    await invoke("install");await verifyInstalled();
    // Occupancy is a real refusal, never an overwrite via the same CLI.
    await invoke("install",{refusal:"occupied"});await verifyInstalled();
    const root=independentDataRoot(base),profileEnv=independentEnvironment({},root,{server:true});
    await prepareIndependentStorage(root,profileEnv);
    await seedCombinedSession(profileEnv.PI_CODING_AGENT_DIR);
    const transcript=join(profileEnv.PI_CODING_AGENT_DIR,"sessions","combined-workbench-fixture","2026-01-01T00-00-00.000Z_independent-combined-workbench-fixture.jsonl");
    if((await lstat(transcript)).size>16*1024)throw fail("materializer-profile-mutation");
    const transcriptProof=await fileProof(transcript),transcriptBefore=await readFile(transcript);
    if(transcriptBefore.length>16*1024||transcriptBefore.length!==transcriptProof.bytes||digest(transcriptBefore)!==transcriptProof.sha256)throw fail("materializer-profile-mutation");
    const sentinel=join(profileEnv.HOME,".pixh-materializer-rehearsal-sentinel");
    await writeFile(sentinel,privateMaterializerSentinel,{flag:"wx",mode:0o600});
    const sentinelProof=await fileProof(sentinel);
    if(sentinelProof.sha256!==digest(privateMaterializerSentinel))throw fail("materializer-profile-mutation");
    const sentinelPreserved=async()=>{if(!equal(sentinelProof,await fileProof(sentinel)))throw fail("materializer-profile-sentinel-mutation");};
    const prelaunchPreserved=async()=>{await sentinelPreserved();if(!equal(transcriptProof,await fileProof(transcript)))throw fail("materializer-profile-mutation");};
    await invoke("remove");await absent(pkg);await prelaunchPreserved();
    await invoke("install");await verifyInstalled();await prelaunchPreserved();
    console.log("Independent actual packaged native materializer verified install, occupancy refusal, exact remove, retained synthetic profile and reinstall");
    const installedNpmProbe=await probeInstalledNpmRuntime({handle:npmSourceHandle,packageDirectory:pkg,manifestSha256});
    await verifyInstalled();await prelaunchPreserved();
    console.log("PIXH actual installed pinned Node/npm/npx fixed offline version proof verified");
    // Rust admission independently rehashes the installed package before
    // spawning the exact bundled Node. Its synthetic transcript is preexisting.
    const launchProof=await launch({base,binary,node:join(pkg,"resources/node/node"),runtime:join(pkg,"resources/server"),manifestHash:manifestSha256});
    await sentinelPreserved();
    const transcriptAfterSize=(await lstat(transcript)).size;
    if(transcriptAfterSize>transcriptBefore.length+1024){
      console.error(JSON.stringify({phase:"packaged-runtime-transcript-evolution",status:"refused",reason:"size-bound",beforeBytes:transcriptBefore.length,afterBytes:transcriptAfterSize}));
      throw fail("materializer-profile-mutation");
    }
    const transcriptAfterProof=await fileProof(transcript),transcriptAfter=await readFile(transcript);
    if(transcriptAfter.length>transcriptBefore.length+1024||transcriptAfter.length!==transcriptAfterProof.bytes||digest(transcriptAfter)!==transcriptAfterProof.sha256)throw fail("materializer-profile-mutation");
    const evolution=classifySyntheticTranscriptEvolution({before:transcriptBefore,after:transcriptAfter,beforeMode:transcriptProof.mode,afterMode:transcriptAfterProof.mode});
    if(evolution.status==="refused"){
      console.error(JSON.stringify({phase:"packaged-runtime-transcript-evolution",...evolution}));
      throw fail("materializer-profile-mutation");
    }
    console.log(JSON.stringify({phase:"packaged-runtime-transcript-evolution",status:evolution.status,addedRecords:evolution.addedRecords}));
    const postlaunchPreserved=async()=>{await sentinelPreserved();if(!equal(transcriptAfterProof,await fileProof(transcript)))throw fail("materializer-profile-mutation");};
    const auditExpected=new Map(expected);auditExpected.set("manifest.json",manifestRow);
    const audit=await auditFiles({target:pkg,expected:auditExpected,layoutSha256:manifestSha256});await verifyMaterializerSource();
    // Runtime-generated output is never deleted to manufacture successful
    // uninstall. Exact removal either genuinely succeeds, or the native
    // materializer refuses extra files (and the package remains unchanged).
    let postLaunchRemoval;
    if(audit.generatedFiles===0){
      await invoke("remove");await absent(pkg);postLaunchRemoval="verified-exact-removal";
    }else{
      await invoke("remove",{refusal:"unadmitted-file-set"});
      const unchanged=await auditFiles({target:pkg,expected:auditExpected,layoutSha256:manifestSha256});
      if(!equal(audit,unchanged))throw fail("materializer-refusal-mutated-package");
      postLaunchRemoval="refused-unadmitted-runtime-output";
    }
    await postlaunchPreserved();await verifyMaterializerSource();
    const materializer={schemaVersion:1,scope:"private-development-materializer-not-system-install",sourceManifestSha256:manifestSha256,
      sourceBinarySha256:proof.binary.sha256,guardBytes:guardBytes.length,guardSha256:digest(guardBytes),manifestBytes:manifest.length,installedFiles,installedBytes,installCount:2,successfulPreLaunchRemoval:true,reinstallVerified:true,
      optOutRefused:true,arbitraryTargetRefused:true,occupiedTargetRefused:true,syntheticProfileSha256:sentinelProof.sha256,syntheticTranscriptBeforeSha256:transcriptProof.sha256,syntheticTranscriptAfterSha256:transcriptAfterProof.sha256,
      runtimeTranscriptEvolution:evolution.status,runtimeTranscriptAddedRecords:evolution.addedRecords,originalTranscriptPrefixPreserved:true,
      syntheticProfilePreservedBeforeLaunch:true,syntheticProfilePreservedAfterLaunch:true,postLaunchRemoval,
      runtimeOutputDeletedToPass:false,sourceUnchanged:true,scratchCleanupIsNotInstaller:true,actualPrivateDevelopmentMaterializationVerified:true,systemInstallationPerformed:false};
    return {schemaVersion:1,status:"verified-real-app-owned-independent-development-workbench",source,readbackRun:run,identifier:independentIdentifier,port:independentPort,overlayLayoutSha256:overlaySha256,
      launcherManifestSha256:proof.manifestSha256,launcherBinarySha256:proof.binary.sha256,nodeSha256:expected.get("resources/node/node").sha256,packageManifestSha256:manifestSha256,
      ...launchProof,resourceSource:stagedResourceSource.binding,installedNpmProbe,privateDeb,privateTauriBundle,materializer,byteAudit:audit,immutableSourceUnchanged:true,probeBinaryIncluded:false,actualInstallationPerformed:false,signedVerified:false,installerVerified:false,releaseStatus:"blocked"};
  }finally{
    // These are the two newly created CI-only scratch roots, not a product
    // uninstall, even when the strict native removal refused runtime outputs.
    try{if(targetCreated)await rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
    finally{await rm(sourceParent,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
  }
}
