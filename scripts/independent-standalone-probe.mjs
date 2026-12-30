/** Fixed loopback only standalone development probe, shared by producer
 * and byte-readback runner. No real models, user state or release feeds. */
import { createHash,randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdir,readFile,readdir,writeFile } from "node:fs/promises";
import { join,resolve } from "node:path";
import { closeSync,fstatSync,lstatSync,openSync,readSync,realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { independentEnvironment,prepareIndependentStorage } from "./independent-dev.mjs";
import { parseOwnedClosureEvidence } from "./independent-owned-closure-evidence.mjs";
import { createOwnedPromptTrap } from "./owned-sdk-loopback-fixture.mjs";
import { verifyActualOwnedPrompt,verifyOwnedPromptTranscript,verifyTrapCounts } from "./owned-sdk-app-prompt-proof.mjs";
import { verifyActualOwnedPromptRestart,verifyOwnedRestartRetained } from "./owned-sdk-app-restart-proof.mjs";
const project=fileURLToPath(new URL("../",import.meta.url));
// Bounded diagnostics for a private candidate failure. Never echo a request,
// response, process output, exception message, path, token or instance ID.
const safeProbeCodes=new Set([
  "standalone-payload-app-session-credential-exposure",
  "standalone-payload-app-session-inventory-invalid",
  "standalone-payload-app-session-missing-response",
  "standalone-payload-app-session-projection-mismatch",
  "standalone-payload-app-session-provider-after-launch",
  "standalone-payload-app-session-provider-touched",
  "standalone-payload-app-session-response-bound",
  "standalone-payload-app-session-response-shape",
  "standalone-payload-app-session-start-rejected",
  "standalone-payload-app-session-state-mismatch",
  "standalone-payload-app-session-state-rejected",
  "standalone-payload-app-session-storage-after-launch",
  "standalone-payload-app-session-storage-mutation",
  "standalone-payload-app-session-tools-mismatch",
  "standalone-payload-app-session-tools-rejected",
  "standalone-payload-owned-closure-evidence",
  "standalone-payload-owned-probe-options",
  "standalone-payload-owned-prompt-admission",
  "standalone-payload-owned-prompt-agent-end",
  "standalone-payload-owned-prompt-agent-start",
  "standalone-payload-owned-prompt-assistant-end",
  "standalone-payload-owned-prompt-connected",
  "standalone-payload-owned-prompt-credential",
  "standalone-payload-owned-prompt-duplicate-admission",
  "standalone-payload-owned-prompt-event-json",
  "standalone-payload-owned-prompt-event-sequence",
  "standalone-payload-owned-prompt-event-shape",
  "standalone-payload-owned-prompt-frame",
  "standalone-payload-owned-prompt-http",
  "standalone-payload-owned-prompt-idle",
  "standalone-payload-owned-prompt-incomplete",
  "standalone-payload-owned-prompt-initial-state",
  "standalone-payload-owned-prompt-inventory",
  "standalone-payload-owned-prompt-options",
  "standalone-payload-owned-prompt-prompt-done",
  "standalone-payload-owned-prompt-provider-counts",
  "standalone-payload-owned-prompt-response-bound",
  "standalone-payload-owned-prompt-response-json",
  "standalone-payload-owned-prompt-response-shape",
  "standalone-payload-owned-prompt-settled",
  "standalone-payload-owned-prompt-startup",
  "standalone-payload-owned-prompt-stream",
  "standalone-payload-owned-prompt-stream-bound",
  "standalone-payload-owned-prompt-stream-ended",
  "standalone-payload-owned-prompt-text-delta",
  "standalone-payload-owned-prompt-tools",
  "standalone-payload-owned-prompt-transcript-after-launch",
  "standalone-payload-owned-prompt-transcript-bound",
  "standalone-payload-owned-prompt-transcript-bytes",
  "standalone-payload-owned-prompt-transcript-inventory",
  "standalone-payload-owned-prompt-transcript-json",
  "standalone-payload-owned-prompt-transcript-message",
  "standalone-payload-owned-prompt-transcript-path",
  "standalone-payload-owned-prompt-transcript-scope",
  "standalone-payload-owned-prompt-trap-state",
  "standalone-payload-owned-prompt-unexpected-event",
  "standalone-payload-owned-restart-catalogue",
  "standalone-payload-owned-restart-context",
  "standalone-payload-owned-restart-credential",
  "standalone-payload-owned-restart-detail",
  "standalone-payload-owned-restart-entry-identity",
  "standalone-payload-owned-restart-http",
  "standalone-payload-owned-restart-identity",
  "standalone-payload-owned-restart-live-or-pending-state",
  "standalone-payload-owned-restart-missing-custody",
  "standalone-payload-owned-restart-options",
  "standalone-payload-owned-restart-proof",
  "standalone-payload-owned-restart-response-bound",
  "standalone-payload-owned-restart-response-json",
  "standalone-payload-owned-restart-response-shape",
  "standalone-payload-owned-restart-retained-bytes",
  "standalone-payload-owned-restart-scope",
  "standalone-payload-runtime-aborted",
  "standalone-payload-runtime-access-denied",
  "standalone-payload-runtime-child-exited",
  "standalone-payload-runtime-cleanup-unconfirmed",
  "standalone-payload-runtime-connect-timeout",
  "standalone-payload-runtime-connection-refused",
  "standalone-payload-runtime-connection-reset",
  "standalone-payload-runtime-file-missing",
  "standalone-payload-runtime-headers-timeout",
  "standalone-payload-runtime-identity-mismatch",
  "standalone-payload-runtime-identity-timeout",
  "standalone-payload-runtime-module-missing",
  "standalone-payload-runtime-native-module-error",
  "standalone-payload-runtime-parse-error",
  "standalone-payload-runtime-port-unavailable",
  "standalone-payload-runtime-socket-error",
  "standalone-payload-runtime-timeout",
  "standalone-payload-runtime-unexpected",
  "standalone-payload-runtime-update-guard",
  "standalone-payload-windows-custody-cleanup",
  "standalone-payload-windows-custody-scope",
]);
export function classifyRuntimeProbeFailure(error){
  const message=typeof error?.message==="string"?error.message:"";
  if(safeProbeCodes.has(message))return {kind:"typed",code:message};
  const exact=new Map([
    ["standalone server exited before identity","child-exited"],
    ["standalone server exited before probe completion","child-exited"],
    ["standalone identity mismatch","identity-mismatch"],
    ["standalone identity probe timed out","identity-timeout"],
    ["standalone probe child failed to exit","cleanup-unconfirmed"],
    ["compiled independent update guard did not refuse","update-guard"],
  ]);
  const category=exact.get(message)??(
    error?.name==="TimeoutError"?"timeout":error?.name==="AbortError"?"aborted":
    error?.name==="SyntaxError"?"parse-error":
    new Map([["ECONNREFUSED","connection-refused"],["ECONNRESET","connection-reset"],["ETIMEDOUT","timeout"],
      ["UND_ERR_CONNECT_TIMEOUT","connect-timeout"],["UND_ERR_HEADERS_TIMEOUT","headers-timeout"],["UND_ERR_SOCKET","socket-error"],
      ["ENOENT","file-missing"],["EACCES","access-denied"],["EPERM","access-denied"],["EADDRINUSE","port-unavailable"],
      ["ERR_MODULE_NOT_FOUND","module-missing"],["MODULE_NOT_FOUND","module-missing"],["ERR_DLOPEN_FAILED","native-module-error"]]).get(error?.cause?.code??error?.code)??"unexpected"
  );
  return {kind:category,code:"standalone-payload-runtime-"+category};
}
const stderrPatterns=Object.freeze({
  "closure-unsupported":"owned closure unsupported","closure-refused":"owned closure refused","closure-write-error":"owned closure evidence write",
  "module-missing":"MODULE_NOT_FOUND","module-not-found-text":"Cannot find module","native-module-error":"ERR_DLOPEN_FAILED",
  "network-guard-refused":"Standalone rehearsal refuses","unsupported-esm-url":"ERR_UNSUPPORTED_ESM_URL_SCHEME",
  "type-error":"TypeError","reference-error":"ReferenceError","syntax-error":"SyntaxError"
});
const standaloneNativeStages=new Set(["scope-path","suspended-start","child-exited","wait-failed","stop-deadline","stop-message-refused","terminate","reap","empty"]);
const standaloneNativeOperations=new Set(["standalone-create-process","standalone-resume","standalone-child-exit-code","standalone-wait","create-job","set-job-limit","assign-job","open-process","process-membership","open-descendant","query-member-list","query-job","terminate-job"]);
export function parseWindowsStandaloneDiagnostics(stderr,truncated=false){
  const raw=String(stderr??"");
  const lines=raw.slice(0,8192).split(/\r?\n/);
  if(truncated||raw.length>8192)lines.pop();
  const result={stages:[],win32:[]};
  let cpuBucket,cpuRows=0;
  for(const line of lines){
    const stage=/^PIXH_STANDALONE_STAGE ([a-z-]+)$/.exec(line);
    if(stage&&standaloneNativeStages.has(stage[1])&&!result.stages.includes(stage[1])&&result.stages.length<8)result.stages.push(stage[1]);
    const api=/^PIXH_CUSTODY_WIN32 ([a-z-]+) (\d{1,10})$/.exec(line);
    if(api&&standaloneNativeOperations.has(api[1])&&Number(api[2])<=0xffffffff&&result.win32.length<8)result.win32.push({operation:api[1],code:Number(api[2])});
    const exit=/^PIXH_STANDALONE_EXIT (\d{1,10})$/.exec(line);
    if(exit&&Number(exit[1])<=0xffffffff)result.serverExitCode=Number(exit[1]);
    const cpu=/^PIXH_STANDALONE_CPU (under-100ms|under-5s|under-30s|at-least-30s|unavailable)$/.exec(line);
    if(cpu){cpuRows++;cpuBucket=cpu[1];}
  }
  if(cpuRows===1&&result.stages.includes("stop-deadline"))result.cpuBucket=cpuBucket;
  return result;
}
function observeKnownChildFailures(child,native){
  const known=new Set();let tail="";
  child.stderr.on("data",chunk=>{
    // Keep only a tiny rolling overlap for literals split between chunks.
    const text=chunk.toString("utf8");
    if(native){
      const remaining=8192-native.text.length;
      if(text.length>remaining)native.truncated=true;
      if(remaining>0)native.text+=text.slice(0,remaining);
    }
    const sample=tail+text;
    for(const [code,literal] of Object.entries(stderrPatterns))if(sample.includes(literal))known.add(code);
    tail=sample.slice(-128);
  });
  return known;
}
function closureFailureFlags(chunks,pid){
  let started=false,rejected=false;
  if(!Number.isSafeInteger(pid)||!chunks?.length)return {started,rejected};
  const lines=Buffer.concat(chunks).toString("utf8").split("\n");lines.pop();
  for(const line of lines.slice(0,100001)){
    let row;try{row=JSON.parse(line);}catch{continue;}
    if(row?.pid!==pid)continue;
    if(row.kind==="started")started=true;
    if(row.kind==="rejected")rejected=true;
  }
  return {started,rejected};
}


async function verifyServedAsset(port,asset,token){
  if(!["static","public"].includes(asset.kind)||typeof asset.url!=="string"||!asset.url.startsWith("/")||asset.url.startsWith("//")||asset.url.includes("?")||asset.url.includes("#")||
    !Number.isSafeInteger(asset.bytes)||asset.bytes<1||asset.bytes>16*1024*1024||!/^[a-f0-9]{64}$/.test(asset.sha256))throw new Error("invalid fixed asset probe");
  const response=await fetch(`http://127.0.0.1:${port}${asset.url}`,{redirect:"error",signal:AbortSignal.timeout(10000),headers:{"accept-encoding":"identity","x-pi-desktop-token":token}});
  if(response.status!==200||!response.body)throw new Error("standalone asset HTTP proof rejected");
  const reader=response.body.getReader(),hash=createHash("sha256");let bytes=0;
  try{
    while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>asset.bytes)throw new Error("standalone asset byte bound");hash.update(value);}
  }finally{await reader.cancel().catch(()=>{});}
  if(bytes!==asset.bytes||hash.digest("hex")!==asset.sha256)throw new Error("standalone asset HTTP digest mismatch");
  return {kind:asset.kind,bytes,sha256:asset.sha256};
}

export function rehearsalEnvironment(env, isolated, { runtime = false, port, token, instance } = {}) {
  const result = independentEnvironment(env, isolated, { server: true });
  Object.assign(result, { NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", PI_WEB_DESKTOP_BUILD: "1", PI_WEB_DISABLE_RELAY: "1",
    PI_WEB_DISABLE_SCHEDULER: "1", PI_WEB_DISABLE_KEEPALIVE: "1", PI_WEB_DISABLE_TEAMS_FALLBACK: "1",
    NODE_OPTIONS: `--require=${JSON.stringify(join(project, "scripts/independent-standalone-network.cjs").replaceAll("\\","/"))}` });
  if (runtime) {
    // Prove compiled independent identity rather than relying on the runtime
    // marker. Isolation paths and all network/scheduler restrictions stay set.
    delete result.PI_AGENT_INDEPENDENT_DEV;
    result.PORT = String(port); result.PI_DESKTOP_API_TOKEN = token; result.PI_DESKTOP_INSTANCE_ID = instance;
  }
  return result;
}
async function vacantPort() {
  const probe = createServer();
  await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}
// Fixed synthetic startup in the actual byte-readback packaged Next server.
// No prompt, no external network, no user data, no reusable provider credentials.
async function fixtureTrap(){
  let connections=0,requests=0;
  const server=createHttpServer((_req,res)=>{requests++;res.writeHead(503);res.end();});
  server.on("connection",()=>connections++);
  await new Promise((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok);});
  return {url:`http://127.0.0.1:${server.address().port}/v1`,counts:()=>({connections,requests}),close:()=>new Promise((ok,fail)=>{server.close(e=>e?fail(e):ok());server.closeAllConnections();})};
}
async function prepareSessionStartupFixture(isolated,env,trap){
  const cwd=join(isolated,"fixed-rpc-startup-workspace");await mkdir(cwd,{mode:0o700});
  const settings=Buffer.from(JSON.stringify({defaultProvider:"synthetic",defaultModel:"default",defaultThinkingLevel:"medium",enabledModels:["synthetic/default:high"],retry:{enabled:false},compaction:{enabled:false},cacheWarming:"off"})+"\n");
  const models=Buffer.from(JSON.stringify({providers:{synthetic:{baseUrl:trap.url,api:"openai-completions",apiKey:"synthetic-not-a-real-key",models:[{id:"default",reasoning:true,thinkingLevelMap:{low:"low",medium:"medium",high:"high"},contextWindow:16384,maxTokens:1024},{id:"plain",reasoning:false,contextWindow:8192,maxTokens:1024}]}}})+"\n");
  const settingsPath=join(env.PI_CODING_AGENT_DIR,"settings.json"),modelsPath=join(env.PI_CODING_AGENT_DIR,"models.json");
  await writeFile(settingsPath,settings,{flag:"wx",mode:0o600});await writeFile(modelsPath,models,{flag:"wx",mode:0o600});
  return {cwd,settingsPath,modelsPath,settings,models,sessions:join(env.PI_CODING_AGENT_DIR,"sessions")};
}
async function boundedStartupJson(response){
  if(!response.body)throw Error("standalone-payload-app-session-missing-response");
  const reader=response.body.getReader(),chunks=[];let bytes=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>256*1024)throw Error("standalone-payload-app-session-response-bound");chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
  const body=JSON.parse(Buffer.concat(chunks));if(!body||typeof body!=="object"||Array.isArray(body))throw Error("standalone-payload-app-session-response-shape");
  if(JSON.stringify(body).includes("synthetic-not-a-real-key"))throw Error("standalone-payload-app-session-credential-exposure");
  return body;
}
async function countJsonl(root){
  let count=0,seen=0;const pending=[root];
  while(pending.length){const dir=pending.pop();for(const e of await readdir(dir,{withFileTypes:true})){if(++seen>1000||e.isSymbolicLink())throw Error("standalone-payload-app-session-inventory-invalid");if(e.isDirectory())pending.push(join(dir,e.name));else if(!e.isFile())throw Error("standalone-payload-app-session-inventory-invalid");else if(e.name.endsWith(".jsonl"))count++;}}
  return count;
}
async function verifyActualAppSessionStartup(port,token,fixture,trap,owned=false,checkpoint=()=>{},startTimeoutMs=30000){
  const base=`http://127.0.0.1:${port}`,headers={"x-pi-desktop-token":token,"content-type":"application/json"};const ids=new Set();
  for(const item of [{request:{},id:"default",thinking:"high"},{request:{provider:"synthetic",modelId:"plain",thinkingLevel:"high"},id:"plain",thinking:"off"}]){
    const phase=item.id==="default"?"startup-default":"startup-explicit";
    checkpoint(phase+"-create");
    const response=await fetch(base+"/api/agent/new",{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(startTimeoutMs),body:JSON.stringify({cwd:fixture.cwd,type:"ensure_session",toolNames:[],...item.request})});
    if(response.status!==200)throw Error("standalone-payload-app-session-start-rejected");
    const created=await boundedStartupJson(response);if(created.success!==true||created.data!==null||typeof created.sessionId!=="string"||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(created.sessionId)||ids.has(created.sessionId)||created.model?.provider!=="synthetic"||created.model?.modelId!==item.id||created.thinkingLevel!==item.thinking)throw Error("standalone-payload-app-session-projection-mismatch");
    ids.add(created.sessionId);const endpoint=base+"/api/agent/"+encodeURIComponent(created.sessionId);
    checkpoint(phase+"-state");
    const stateResponse=await fetch(endpoint+"?systemPrompt=0",{headers,redirect:"error",signal:AbortSignal.timeout(10000)});
    if(stateResponse.status!==200)throw Error("standalone-payload-app-session-state-rejected");
    const live=await boundedStartupJson(stateResponse),state=live.state;
    if(live.running!==true||state?.ownedNativeQueueCaptureObserved!==owned||state?.sessionId!==created.sessionId||state.isRunning!==false||state.isStreaming!==false||state.isAgentRunActive!==false||state.model?.provider!=="synthetic"||state.model?.id!==item.id||state.thinkingLevel!==item.thinking||state.pendingMessageCount!==0||state.queuedMessages?.steering?.length!==0||state.queuedMessages?.followUp?.length!==0||state.queuedMessages?.pending?.length!==0)throw Error("standalone-payload-app-session-state-mismatch");
    checkpoint(phase+"-tools");
    const toolsResponse=await fetch(endpoint,{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(10000),body:JSON.stringify({type:"get_tools"})});
    if(toolsResponse.status!==200)throw Error("standalone-payload-app-session-tools-rejected");
    const tools=await boundedStartupJson(toolsResponse);if(tools.success!==true||!Array.isArray(tools.data)||tools.data.some(t=>t?.active!==false))throw Error("standalone-payload-app-session-tools-mismatch");
  }
  checkpoint("startup-retained-fixture");
  if(!fixture.settings.equals(await readFile(fixture.settingsPath))||!fixture.models.equals(await readFile(fixture.modelsPath))||await countJsonl(fixture.sessions)!==0)throw Error("standalone-payload-app-session-storage-mutation");
  const counts=trap.counts();if(counts.connections!==0||counts.requests!==0)throw Error("standalone-payload-app-session-provider-touched");
  return {schemaVersion:1,status:owned?"verified-real-owned-app-session-startup":"verified-real-compatible-app-session-startup",factory:owned?"owned-pinned-unbundled-sdk":"pi-compatible-packaged-sdk",freshSessions:ids.size,defaultScopePinVerified:true,explicitModelClampVerified:true,liveStateVerified:true,noActiveTools:true,providerTrapConnections:0,providerTrapRequests:0,persistedTranscripts:0,settingsUnchanged:true,modelsUnchanged:true,ownedSdkFactoryVerified:owned,productionExecutionAuthorized:false};
}

export async function runtimeProbe(standalone, isolated, options={}) {
  // The restart scope cannot be supplied by an external caller. Only the
  // successful first private prompt below can issue it after child reap.
  return runtimeProbeInternal(standalone,isolated,options);
}
const windowsStartupStages=new Set(["preload-start","listen-called","expected-loopback-listening","different-listener","uncaught","process-exit","connection-accepted","request-received","response-finished","event-loop-immediate","event-loop-tick-1s","event-loop-tick-10s","instrumentation-import-begin","instrumentation-import-end","instrumentation-register-begin","instrumentation-register-end","instrumentation-register-return","after-register-microtask","background-jobs-import-begin","background-jobs-import-end","network-proxy-done"]);
export function parseWindowsStartupEvidence(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>1024)return {status:"invalid"};
  const text=bytes.toString("utf8");
  if(!text.endsWith("\n"))return {status:"invalid"};
  const stages=text.slice(0,-1).split("\n");
  if(stages.length>21||stages[0]!=="preload-start"||stages.some(x=>!windowsStartupStages.has(x))||new Set(stages).size!==stages.length)return {status:"invalid"};
  return {status:"observed",stages};
}
function readWindowsStartupEvidence(isolated,custody){
  const root=resolve(isolated),base=resolve(custody.root),same=(a,b)=>a.toLowerCase()===b.toLowerCase();
  if(!same(root,base)&&!same(root,join(base,"private-portable-runtime-home")))return {status:"invalid"};
  let fd;
  try{
    const folder=lstatSync(root,{bigint:true});if(!folder.isDirectory()||folder.isSymbolicLink()||!same(resolve(realpathSync.native(root)),root))return {status:"invalid"};
    const file=join(root,"windows-standalone-startup.evidence"),before=lstatSync(file,{bigint:true});
    if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size>1024n||!same(resolve(realpathSync.native(file)),file))return {status:"invalid"};
    fd=openSync(file,"r");const opened=fstatSync(fd,{bigint:true});
    const sameFile=(a,b)=>b.isFile()&&b.nlink===1n&&a.dev===b.dev&&a.ino===b.ino&&a.size===b.size;
    if(!sameFile(before,opened))return {status:"invalid"};
    const buffer=Buffer.alloc(1025),count=readSync(fd,buffer,0,buffer.length,0);
    if(count!==Number(opened.size)||!sameFile(opened,fstatSync(fd,{bigint:true}))||!sameFile(opened,lstatSync(file,{bigint:true})))return {status:"invalid"};
    return parseWindowsStartupEvidence(buffer.subarray(0,count));
  }catch(error){return {status:error?.code==="ENOENT"?"missing":"invalid"};}
  finally{if(fd!==undefined)try{closeSync(fd);}catch{/* diagnostic only */}}
}
const windowsIdentityKinds=new Set(["connection-refused","connection-reset","connect-timeout","headers-timeout","timeout","aborted","socket-error"]);
export function countWindowsIdentityFailure(counts,error){
  const {kind}=classifyRuntimeProbeFailure(error),key=windowsIdentityKinds.has(kind)?kind:"unexpected";
  if(Object.values(counts).reduce((a,b)=>a+b,0)<120)counts[key]=(counts[key]??0)+1;
}
export function validateRuntimeProbeOptions({ platform=process.platform, assetChecks=[], verifySessionStartup=false, ownedClosure=false, windowsCustody=null, ownedPromptFixture=false }={}, restart=null){
  if(ownedPromptFixture&&(!ownedClosure||!verifySessionStartup||windowsCustody||restart))throw Error("standalone-payload-owned-prompt-options");
  if(ownedClosure&&!verifySessionStartup&&!restart)throw Error("standalone-payload-owned-probe-options");
  if(restart&&(!ownedClosure||verifySessionStartup||windowsCustody||ownedPromptFixture||assetChecks.length))throw Error("standalone-payload-owned-restart-options");
  if(windowsCustody&&(platform!=="win32"||ownedClosure))throw Error("standalone-payload-windows-custody-scope");
  return restart?"owned-restart":ownedPromptFixture?"owned-prompt":ownedClosure?"owned-startup":windowsCustody&&verifySessionStartup?"windows-compatible-startup":verifySessionStartup?"compatible-startup":windowsCustody?"windows-standalone":"standalone";
}
async function runtimeProbeInternal(standalone, isolated, { executable=process.execPath, assetChecks=[], verifySessionStartup=false, ownedClosure=false, windowsCustody=null, ownedPromptFixture=false }={}, restart=null) {
  const mode=validateRuntimeProbeOptions({ assetChecks, verifySessionStartup, ownedClosure, windowsCustody, ownedPromptFixture }, restart);
  let stage="profile",child,closureChunks=[],closureOverflow=false,knownChildFailures=new Set(),reported=false;
  const nativeDiagnostic=windowsCustody?{text:"",truncated:false}:null;
  const identityFailures=windowsCustody?{}:null;
  const checkpoint=phase=>{stage=phase;};
  const diagnose=error=>{
    const failure=classifyRuntimeProbeFailure(error);
    const closure=ownedClosure?closureFailureFlags(closureChunks,child?.pid):null;
    console.error(JSON.stringify({phase:"standalone-runtime-failure",mode,stage,...failure,
      childExitCode:Number.isInteger(child?.exitCode)?child.exitCode:null,
      childSignalled:!!child?.signalCode,closureStarted:closure?.started??false,closureRejected:closure?.rejected??false,
      closureOverflow,childDiagnostics:[...knownChildFailures].sort(),
      ...(nativeDiagnostic?{nativeStandalone:parseWindowsStandaloneDiagnostics(nativeDiagnostic.text,nativeDiagnostic.truncated),windowsStartup:readWindowsStartupEvidence(isolated,windowsCustody),identityFailures}:{})}));
    reported=true;
    return failure.kind==="typed"?error:Error(failure.code);
  };
  let port,token,instance;
  try{port=await vacantPort();token=randomBytes(32).toString("hex");instance=randomBytes(32).toString("hex");}
  catch(error){throw diagnose(error);}
  const env = rehearsalEnvironment(process.env, isolated, { runtime: true, port, token, instance });
  if(assetChecks.length||verifySessionStartup||restart)env.PI_INDEPENDENT_STRICT_LOOPBACK="1";
  if(verifySessionStartup||restart)env.PI_OFFLINE="1";
  if(ownedClosure)env.NODE_OPTIONS+=` --require=${JSON.stringify(join(project,"scripts/independent-owned-closure.cjs"))}`;
  try{await prepareIndependentStorage(isolated,env);}catch(error){throw diagnose(error);}
  // Both flags must remain visible during retained-fixture cleanup, including
  // failure before the child starts. Only completed + reaped may restart.
  let trap,fixture,runtimeCleaned=false,probeCompleted=false;
  const restartObserved=ownedPromptFixture?{}:null,restartClosure=ownedPromptFixture?{}:null;
  try {
  checkpoint("fixture");
  if(restart){
    ({fixture,trap}=restart);
    if(token===restart.token||instance===restart.instance)throw Error("standalone-payload-owned-restart-identity");
    await verifyOwnedRestartRetained(fixture,trap);
  }else if(verifySessionStartup){trap=ownedPromptFixture?await createOwnedPromptTrap():await fixtureTrap();fixture=await prepareSessionStartupFixture(isolated,env,trap);}
  checkpoint("spawn");
  child = windowsCustody
    ?spawn(windowsCustody.host,["--synthetic-standalone-server",windowsCustody.root,executable,standalone],
      {cwd:windowsCustody.root,env:{...env,PIXH_NATIVE_CUSTODY_FIXTURE:"1",PIXH_WINDOWS_STANDALONE_CUSTODY:"1",PIXH_WINDOWS_STANDALONE_BUILD_ROOT:windowsCustody.checkout},
        stdio:["pipe","pipe","pipe"],windowsHide:true})
    :spawn(executable, ["server.js"], { cwd: standalone, env, stdio: ["ignore", "pipe", "pipe",...(ownedClosure?["pipe"]:[])],detached:process.platform!=="win32" });
  const observed={};let evidenceBytes=0;const chunks=closureChunks;
  const closureEnded=ownedClosure?new Promise(ok=>{const stream=child.stdio[3];stream.on("data",b=>{evidenceBytes+=b.length;if(evidenceBytes>16*1024*1024)closureOverflow=true;else chunks.push(b);});stream.once("end",()=>ok(true));stream.once("error",()=>ok(false));}):null;
  const signal=kind=>{try{if(windowsCustody&&kind==="SIGTERM"){child.stdin.end("stop\n");}else if(child.pid&&process.platform!=="win32")process.kill(-child.pid,kind);else if(child.exitCode===null&&child.signalCode===null)child.kill(kind);}catch(error){if(error?.code!=="ESRCH")throw error;} };
  // Output may contain generated synthetic instance values; never echo it.
  let custodyOutput="",custodyOverflow=false;
  if(windowsCustody){
    child.stdin.on("error",()=>{custodyOverflow=true;});
    child.stdout.on("data",b=>{if(custodyOutput.length+b.length>8192)custodyOverflow=true;else custodyOutput+=b.toString();});
  }else child.stdout.resume();
  knownChildFailures=observeKnownChildFailures(child,nativeDiagnostic);
  let spawnFailed=false;
  const exited = new Promise(resolve => { child.once("error", () => {spawnFailed=true;resolve(true);}); child.once(windowsCustody?"close":"exit", () => resolve(true)); });
  try {
    checkpoint("identity");
    for (let i = 0; i < 120; i++) {
      if (spawnFailed || child.exitCode !== null || child.signalCode !== null) throw new Error("standalone server exited before identity");
      let identity;
      try { identity = await fetch(`http://127.0.0.1:${port}/api/desktop/identity`, { redirect:"error",signal: AbortSignal.timeout(1500) }); } catch(error) { if(identityFailures)countWindowsIdentityFailure(identityFailures,error); await delay(500); continue; }
      // Do not touch any other API if the probed endpoint is not our own child.
      if (identity.status !== 204 || identity.headers.get("x-pi-desktop-instance") !== instance) throw new Error("standalone identity mismatch");
      checkpoint("update-guard");
      const response = await fetch(`http://127.0.0.1:${port}/api/updates?refresh=1`, { redirect:"error",headers: { "x-pi-desktop-token": token }, signal: AbortSignal.timeout(10000) });
      if (response.status !== 403 || (await response.json()).error !== "Independent development has no configured release feed") throw new Error("compiled independent update guard did not refuse");
      checkpoint("assets");
      const served=[];
      for(const asset of assetChecks)served.push(await verifyServedAsset(port,asset,token));
      const appSessionStartup=verifySessionStartup?await verifyActualAppSessionStartup(port,token,fixture,trap,ownedClosure,checkpoint,windowsCustody?60000:30000):undefined;
      checkpoint("owned-prompt");
      const ownedPrompt=ownedPromptFixture?await verifyActualOwnedPrompt(port,token,fixture,trap,checkpoint):undefined;
      checkpoint("owned-restart-readback");
      const ownedPromptRestart=restart?await verifyActualOwnedPromptRestart(port,token,fixture,trap,checkpoint):undefined;
      checkpoint("probe-complete");
      // A naturally exited/crashed child is not a successful live readback.
      if(spawnFailed||child.exitCode!==null||child.signalCode!==null)throw Error("standalone server exited before probe completion");
      probeCompleted=true;
      return { ...(ownedPrompt?{ownedPrompt,ownedPromptRestart:restartObserved,ownedPromptRestartClosure:restartClosure}:{}), ...(ownedPromptRestart?{ownedPromptRestart}:{}), ...(windowsCustody?{windowsNativeJobCustodyVerified:true}:{}), ...(ownedClosure?{ownedClosure:observed}:{}), ...(appSessionStartup?{appSessionStartup}:{}), ...(served.length?{servedAssets:served}:{}), identity: "verified-own-child", compiledIndependentUpdate: "denied-stable-feed", userData: restart?"isolated-retained-synthetic-home":"isolated-fresh-home", network: "Node non-loopback socket guard" };
    }
    throw new Error("standalone identity probe timed out");
  } catch(error) {
    throw diagnose(error);
  } finally {
    try{
    checkpoint("cleanup");
    signal("SIGTERM");
    let clean = await Promise.race([exited, delay(windowsCustody?22000:5000, false)]);
    if (!clean) { signal("SIGKILL"); clean = await Promise.race([exited, delay(5000, false)]); }
    if (!clean) throw new Error("standalone probe child failed to exit");
    if(windowsCustody&&(child.exitCode!==0||child.signalCode!==null||custodyOverflow||
      !custodyOutput.split(/\r?\n/).includes("PIXH_NATIVE_STANDALONE_CUSTODY_VERIFIED")))throw new Error("standalone-payload-windows-custody-cleanup");
    if(process.platform!=="win32"&&child.pid){
      const alive=()=>{try{process.kill(-child.pid,0);return true;}catch(error){if(error?.code==="ESRCH")return false;throw error;}};
      if(alive()){signal("SIGKILL");for(let i=0;i<20&&alive();i++)await delay(50);}
      if(alive())throw new Error("standalone probe child failed to exit");
    }
    if(ownedClosure&&probeCompleted){
      checkpoint("closure");
      if(!await Promise.race([closureEnded,delay(5000,false)])||closureOverflow)throw Error("standalone-payload-owned-closure-evidence");
      Object.assign(observed,parseOwnedClosureEvidence(Buffer.concat(chunks),child.pid));
    }
    runtimeCleaned=true;
    }catch(error){throw diagnose(error);}
  }
  }catch(error){if(reported)throw error;throw diagnose(error);}
  finally{
    if(trap){
      try{
        checkpoint("retained-fixture");
        if(restart){
          if(probeCompleted&&runtimeCleaned)await verifyOwnedRestartRetained(fixture,trap);
        }else if(ownedPromptFixture){
          if(probeCompleted&&runtimeCleaned){
            verifyTrapCounts(trap);
            if(!fixture?.promptCustody||await verifyOwnedPromptTranscript(fixture,fixture.promptCustody)!==fixture.promptCustody.transcriptSha256)throw Error("standalone-payload-owned-prompt-transcript-after-launch");
            // The first child/group has been reaped and audited above. Start
            // another process from the same exact clone and retained profile.
            // No fresh fixture, no second prompt/ensure/resume; the trap is
            // intentionally still armed and must keep exactly one call.
            checkpoint("restart-child");
            const readback=await runtimeProbeInternal(standalone,isolated,{executable,ownedClosure:true},{fixture,trap,token,instance});
            if(readback.identity!=="verified-own-child"||!readback.ownedPromptRestart||!readback.ownedClosure)throw Error("standalone-payload-owned-restart-proof");
            Object.assign(restartObserved,readback.ownedPromptRestart,{firstChildReaped:true,secondChildReaped:true,freshInstanceVerified:true});
            Object.assign(restartClosure,readback.ownedClosure);
          }
        }else{
          const counts=trap.counts();if(counts.connections!==0||counts.requests!==0)throw Error("standalone-payload-app-session-provider-after-launch");
          if(fixture&&await countJsonl(fixture.sessions)!==0)throw Error("standalone-payload-app-session-storage-after-launch");
        }
        if(fixture&&(!fixture.settings.equals(await readFile(fixture.settingsPath))||!fixture.models.equals(await readFile(fixture.modelsPath))))throw Error("standalone-payload-app-session-storage-after-launch");
      }catch(error){throw diagnose(error);}
      finally{if(!restart){try{await trap.close();}catch(error){checkpoint("trap-cleanup");throw diagnose(error);}}}
    }
  }
}
