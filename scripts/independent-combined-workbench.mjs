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
const session="independent-combined-workbench-fixture";
const base="http://127.0.0.1:30142";
const fail=reason=>new Error("standalone-payload-combined-"+reason);
async function hash(path){
  if(await realpath(path)!==path)throw fail("redirected-binary");
  const h=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;if(bytes>512*1024*1024)throw fail("binary-bound");h.update(chunk);}
  return {bytes,sha256:h.digest("hex")};
}
export async function seedCombinedSession(agent){
  const cwd=join(agent,"chats","fixed-combined-fixture");
  const dir=join(agent,"sessions","combined-workbench-fixture");
  await mkdir(cwd,{recursive:true,mode:0o700});
  await mkdir(dir,{recursive:true,mode:0o700});
  const timestamp="2026-01-01T00:00:00.000Z";
  const rows=[
    {type:"session",version:3,id:session,timestamp,cwd},
    {type:"message",id:"combined-user",parentId:null,timestamp,message:{role:"user",content:"combined-workbench-fixed-synthetic-session",timestamp:Date.parse(timestamp)}},
    {type:"message",id:"combined-assistant",parentId:"combined-user",timestamp,message:{role:"assistant",content:[{type:"text",text:"combined-workbench-fixed-synthetic-reply"}],timestamp:Date.parse(timestamp),stopReason:"stop",provider:"synthetic",model:"synthetic",api:"synthetic"}},
  ];
  await writeFile(join(dir,"2026-01-01T00-00-00.000Z_"+session+".jsonl"),rows.map(row=>JSON.stringify(row)).join("\n")+"\n",{flag:"wx",mode:0o600});
}
async function freePort(){
  const server=createServer();
  await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(independentPort,"127.0.0.1",resolve);}).catch(()=>{throw fail("port-not-free");});
  await new Promise(resolve=>server.close(resolve));
}
function launch(executable,args,options,observe=false){
  const child=spawn(executable,args,{...options,detached:true,stdio:["ignore","pipe","pipe"]});
  let remainder="",markers=0,overflow=false;
  const result=new Promise(resolve=>{
    child.once("error",()=>resolve({code:null,signal:"spawn-error"}));
    child.once("close",(code,signal)=>resolve({code,signal}));
  });
  if(observe)child.stdout.on("data",chunk=>{
    remainder+=chunk.toString("utf8");
    if(remainder.length>65536){overflow=true;remainder="";return;}
    const lines=remainder.split("\n");remainder=lines.pop();
    markers+=lines.filter(line=>line.trim()===marker).length;
  });else child.stdout.resume();
  child.stderr.resume();
  const alive=()=>{if(!child.pid)return false;try{process.kill(-child.pid,0);return true;}catch(e){if(e.code==="ESRCH")return false;throw e;}};
  const signal=kind=>{if(alive())try{process.kill(-child.pid,kind);}catch(e){if(e.code!=="ESRCH")throw e;}};
  return {child,result,alive,signal,proof:()=>markers===1&&!overflow};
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
    if(!outcome||outcome.code!==0||!native.proof())throw fail("native-workbench-not-verified");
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
