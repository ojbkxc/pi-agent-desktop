/** Linux CI only: launch the exact previously verified native debug binary
 * against the same verified production standalone bytes. No packaged-server
 * launcher, real accounts or release material are admitted. */
import { spawn } from "node:child_process";
import { createHash,randomBytes } from "node:crypto";
import { constants,createReadStream } from "node:fs";
import { access,chmod,copyFile,mkdir,mkdtemp,realpath,rm,writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { independentDataRoot,independentEnvironment,independentIdentifier,independentPort,prepareIndependentStorage } from "./independent-dev.mjs";
import { rehearsalEnvironment } from "./independent-standalone-probe.mjs";

const marker="INDEPENDENT_COMBINED_WORKBENCH_VERIFIED_V1";
const phasePrefix="INDEPENDENT_COMBINED_PHASE_V1:";
export const combinedDiagnosticPhases=["bridge-ready","native-marker","production-assets","sidebar-visible","synthetic-row-visible","synthetic-row-clicked","navigation-ready","synthetic-row-selected","selection-url","composer-visible","user-history-visible","assistant-history-visible","token-verified","session-http-ok","session-list-verified","update-denied","token-rejected","session-http-rejected","session-list-rejected","update-rejected","final-receipt-rejected","observer-error","observer-timeout"];
export const packagedColdDiagnosticPhases=["cold-history-api-verified","cold-ui-0-entry-missing","cold-ui-0-content-missing","cold-ui-0-content-hidden","cold-ui-0-content-multiple","cold-ui-0-rendered-text-exact","cold-ui-0-text-contains","cold-ui-0-text-mismatch","cold-ui-0-ok","cold-ui-1-entry-missing","cold-ui-1-content-missing","cold-ui-1-content-hidden","cold-ui-1-content-multiple","cold-ui-1-rendered-text-exact","cold-ui-1-text-contains","cold-ui-1-text-mismatch","cold-ui-1-ok","cold-ui-2-entry-missing","cold-ui-2-content-missing","cold-ui-2-content-hidden","cold-ui-2-content-multiple","cold-ui-2-rendered-text-exact","cold-ui-2-text-contains","cold-ui-2-text-mismatch","cold-ui-2-ok","cold-ui-3-entry-missing","cold-ui-3-content-missing","cold-ui-3-content-hidden","cold-ui-3-content-multiple","cold-ui-3-rendered-text-exact","cold-ui-3-text-contains","cold-ui-3-text-mismatch","cold-ui-3-ok"];
export const packagedDiagnosticPhases=[...combinedDiagnosticPhases,"session-state-verified","session-state-rejected",...packagedColdDiagnosticPhases];
const knownPhases=new Set(combinedDiagnosticPhases);
const session="independent-combined-workbench-fixture";
const base="http://127.0.0.1:30142";
const fail=reason=>new Error("standalone-payload-combined-"+reason);
async function hash(path){
  if(await realpath(path)!==path)throw fail("redirected-binary");
  const h=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;if(bytes>512*1024*1024)throw fail("binary-bound");h.update(chunk);}
  return {bytes,sha256:h.digest("hex")};
}
export async function seedCombinedSession(agent,{installedPrompt=false}={}){
  const cwd=installedPrompt?join(agent,"fixed-installed-prompt-workspace"):join(agent,"chats","fixed-combined-fixture");
  const dir=join(agent,"sessions","combined-workbench-fixture");
  await mkdir(cwd,{recursive:true,mode:0o700});
  await mkdir(dir,{recursive:true,mode:0o700});
  const timestamp="2026-01-01T00:00:00.000Z";
  const rows=[
    {type:"session",version:3,id:session,timestamp,cwd},
    {type:"message",id:"combined-user",parentId:null,timestamp,message:{role:"user",content:"combined-workbench-fixed-synthetic-session",timestamp:Date.parse(timestamp)}},
    {type:"message",id:"combined-assistant",parentId:"combined-user",timestamp,message:{role:"assistant",content:[{type:"text",text:"combined-workbench-fixed-synthetic-reply"}],timestamp:Date.parse(timestamp),stopReason:"stop",provider:"synthetic",model:installedPrompt?"plain":"synthetic",api:installedPrompt?"openai-completions":"synthetic",...(installedPrompt?{usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}:{})}},
  ];
  if(installedPrompt)rows.push({type:"custom",customType:"pi-web:tool-selection",data:{version:1,tools:[]},id:"fixed-empty-tools",parentId:"combined-assistant",timestamp});
  await writeFile(join(dir,"2026-01-01T00-00-00.000Z_"+session+".jsonl"),rows.map(row=>JSON.stringify(row)).join("\n")+"\n",{flag:"wx",mode:0o600});
  return cwd;
}
async function freePort(){
  const server=createServer();
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(independentPort,"127.0.0.1",resolve);}).catch(()=>{throw fail("port-not-free");});
  await new Promise(resolve=>server.close(resolve));
}
function launch(executable,args,options,observe=false){
  const child=spawn(executable,args,{...options,detached:true,stdio:["ignore","pipe","pipe"]});
  let remainder="",markers=0,overflow=false;const phases=new Set();
  const result=new Promise(resolve=>{
    child.once("error",()=>resolve({code:null,signal:"spawn-error"}));
    child.once("close",(code,signal)=>resolve({code,signal}));
  });
  if(observe)child.stdout.on("data",chunk=>{
    remainder+=chunk.toString("utf8");
    if(remainder.length>65536){overflow=true;remainder="";return;}
    const lines=remainder.split("\n");remainder=lines.pop();
    markers+=lines.filter(line=>line.trim()===marker).length;
    for(const line of lines)if(line.startsWith(phasePrefix)&&knownPhases.has(line.slice(phasePrefix.length)))phases.add(line.slice(phasePrefix.length));
  });else child.stdout.resume();
  child.stderr.resume();
  const alive=()=>{if(!child.pid)return false;try{process.kill(-child.pid,0);return true;}catch(e){if(e.code==="ESRCH")return false;throw e;}};
  const signal=kind=>{if(alive())try{process.kill(-child.pid,kind);}catch(e){if(e.code!=="ESRCH")throw e;}};
  return {child,result,alive,signal,proof:()=>markers===1&&!overflow,diagnostics:()=>({phases:[...phases],markerCount:markers,outputOverflow:overflow})};
}
async function stop(processGroup){
  if(!processGroup)return;
  processGroup.signal("SIGTERM");
  let completed=await Promise.race([processGroup.result,delay(5000,null,{ref:false})]);
  if(!completed){processGroup.signal("SIGKILL");completed=await Promise.race([processGroup.result,delay(5000,null,{ref:false})]);}
  for(let i=0;i<40&&processGroup.alive();i++)await delay(50);
  if(processGroup.alive()){processGroup.signal("SIGKILL");for(let i=0;i<40&&processGroup.alive();i++)await delay(50);}
  if(!completed||processGroup.alive())throw fail("process-group-not-quiescent");
}
function classifyDiagnosticError(body){
  const text=typeof body?.error==="string"?body.error:"";
  if(!text)return "none";
  if(/Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/i.test(text))return "module-resolution";
  if(/not a function/i.test(text))return "missing-function";
  if(/Cannot read properties of (?:undefined|null)/i.test(text))return "missing-property";
  if(/Session not found/i.test(text))return "fixture-not-found";
  if(/EACCES|EPERM/.test(text))return "permission-denied";
  return "other-server-error";
}
async function diagnosticJson(path,token,fetcher){
  let status=0;
  try{
    const response=await fetcher(base+path,{headers:{"x-pi-desktop-token":token},redirect:"error",signal:AbortSignal.timeout(2500)});
    status=response.status;
    let bytes=0;const chunks=[],reader=response.body?.getReader();
    if(!reader)return {status:response.status,errorKind:"no-body"};
    try{
      while(true){
        const {done,value}=await reader.read();if(done)break;bytes+=value.length;
        if(bytes>128*1024)return {status:response.status,errorKind:"body-bound"};
        chunks.push(Buffer.from(value));
      }
    }finally{await reader.cancel().catch(()=>{});}
    const body=JSON.parse(Buffer.concat(chunks));
    return {status:response.status,errorKind:classifyDiagnosticError(body),body};
  }catch{return {status,errorKind:status?"invalid-json-or-body":"unavailable"};}
}
// Only after a failed UI attempt, query the fixed synthetic fixture. This
// cannot warm or alter the normal workbench path before its acceptance test.
// Never emit a response body, raw error, path, token or session content.
export async function diagnoseCombinedApi(token,fetcher=fetch){
  const list=await diagnosticJson("/api/sessions",token,fetcher);
  const detail=await diagnosticJson("/api/sessions/"+session+"?tail=50&wholeTurns=1",token,fetcher);
  const update=await diagnosticJson("/api/updates?refresh=1",token,fetcher);
  const rows=Array.isArray(list.body?.sessions)?list.body.sessions:[],match=rows.find(row=>row?.id===session);
  const ids=detail.body?.context?.entryIds;
  return {list:{status:list.status,errorKind:list.errorKind,exactlyOneFixture:rows.length===1&&!!match,
      firstMessageMatches:match?.firstMessage==="combined-workbench-fixed-synthetic-session",noRunningSessions:Array.isArray(list.body?.runningSessionIds)&&list.body.runningSessionIds.length===0},
    detail:{status:detail.status,errorKind:detail.errorKind,fixtureMatches:detail.body?.sessionId===session,leafMatches:detail.body?.leafId==="combined-assistant",
      expectedHistoryIds:Array.isArray(ids)&&ids.length===2&&ids[0]==="combined-user"&&ids[1]==="combined-assistant"},
    update:{status:update.status,denied:update.status===403&&update.body?.error==="Independent development has no configured release feed"}};
}
export async function verifyCombinedWorkbench({runtime,nodePath,nativePath,verifiedNative,verifiedNode}){
  if(process.platform!=="linux"||!process.env.DISPLAY||!process.env.DBUS_SESSION_BUS_ADDRESS)throw fail("display-prerequisite");
  if(!verifiedNative?.nativeProbeBytesVerified||!verifiedNative?.previousRealWebViewProbeVerified||!verifiedNode?.actualNodeExecutableVerified)throw fail("proof-prerequisite");
  for(const [path,expected] of [[nativePath,verifiedNative.binary],[nodePath,verifiedNode.binary]]){
    const actual=await hash(path);
    if(actual.sha256!==expected.sha256||actual.bytes!==expected.bytes)throw fail("binary-digest");
  }
  const scratch=await mkdtemp(join(await realpath(tmpdir()),"pi-independent-native-smoke-combined-"));
  let server,native;
  try{
    await freePort();
    const root=independentDataRoot(scratch),token=randomBytes(32).toString("hex"),instance=randomBytes(32).toString("hex");
    const env=rehearsalEnvironment(process.env,root,{runtime:true,port:independentPort,token,instance});
    env.PI_INDEPENDENT_STRICT_LOOPBACK="1";
    await prepareIndependentStorage(root,env);
    await seedCombinedSession(env.PI_CODING_AGENT_DIR);
    const binary=join(scratch,"pi-agent-desktop");
    await copyFile(nativePath,binary,constants.COPYFILE_EXCL);await chmod(binary,0o700);
    if((await hash(binary)).sha256!==verifiedNative.binary.sha256)throw fail("native-copy-digest");
    server=launch(nodePath,["server.js"],{cwd:runtime,env});
    let ready=false;
    for(let i=0;i<100;i++){
      if(server.child.exitCode!==null||server.child.signalCode!==null)throw fail("server-exit");
      let response;
      try{response=await fetch(base+"/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(1500)});}
      catch{await delay(500);continue;}
      if(response.status!==204||response.headers.get("x-pi-desktop-instance")!==instance)throw fail("server-identity");
      ready=true;break;
    }
    if(!ready)throw fail("server-timeout");
    const nativeEnv=independentEnvironment(process.env,root,{server:true,launch:{token,instance}});
    Object.assign(nativeEnv,{PI_INDEPENDENT_QUERY_PROBE:"1",PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE:"1"});
    for(const key of ["DISPLAY","XAUTHORITY","DBUS_SESSION_BUS_ADDRESS"])if(process.env[key])nativeEnv[key]=process.env[key];
    native=launch(binary,[],{cwd:scratch,env:nativeEnv},true);
    const outcome=await Promise.race([native.result,delay(90000,null,{ref:false})]);
    if(!outcome||outcome.code!==0||!native.proof()){
      let serverApi={status:"own-server-no-longer-verified"};
      if(server.child.exitCode===null&&server.child.signalCode===null){
        const identity=await fetch(base+"/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(1500)}).catch(()=>null);
        if(identity?.status===204&&identity.headers.get("x-pi-desktop-instance")===instance)serverApi=await diagnoseCombinedApi(token);
      }
      console.error(JSON.stringify({phase:"combined-native-workbench-failure",...native.diagnostics(),nativeExitCode:outcome?.code??null,nativeExited:!!outcome,serverApi}));
      throw fail("native-workbench-not-verified");
    }
    // The native clean exit must be genuine; cleanup cannot promote a failed
    // native process to success or remove its own lock on its behalf.
    for(let i=0;i<40&&native.alive();i++)await delay(50);
    if(native.alive())throw fail("native-exit-not-quiescent");
    const lock=join(nativeEnv.XDG_RUNTIME_DIR,independentIdentifier,"pi-agent.lock");
    if(await access(lock).then(()=>true,error=>{if(error.code==="ENOENT")return false;throw error;}))throw fail("native-lock-not-released");
    await stop(server);server=null;
    await freePort();
    await rm(scratch,{recursive:true,force:false,maxRetries:10,retryDelay:100});
    return {schemaVersion:1,status:"verified-real-independent-debug-workbench",identifier:independentIdentifier,port:30142,
      nativeSha256:verifiedNative.binary.sha256,nodeSha256:verifiedNode.binary.sha256,
      ownLoopbackIdentity:true,actualProductionAssets:true,actualNativeSidebarComposerHistory:true,syntheticReadOnlySession:true,updateDenied:true,cleanExit:true,
      packagedNativeServerLaunchVerified:false,installerVerified:false,releaseStatus:"blocked"};
  }finally{
    try{await stop(native);}finally{try{await stop(server);}finally{await rm(scratch,{recursive:true,force:true,maxRetries:10,retryDelay:100});}}
  }
}
