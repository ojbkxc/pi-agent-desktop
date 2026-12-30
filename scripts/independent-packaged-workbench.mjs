/** Actual native-owned production Next workbench, only in a private CI
 * development directory. No installer, debug ACL, real account or model. */
import {spawn,spawnSync} from "node:child_process";
import {createHash,randomBytes} from "node:crypto";
import {constants} from "node:fs";
import {access,chmod,copyFile,lstat,mkdir,mkdtemp,readFile,realpath,rm,statfs,writeFile} from "node:fs/promises";
import {createServer} from "node:net";
import {join,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {independentDataRoot,independentEnvironment,independentIdentifier,independentPort,prepareIndependentStorage} from "./independent-dev.mjs";
import {seedCombinedSession,combinedDiagnosticPhases,diagnoseCombinedApi} from "./independent-combined-workbench.mjs";
const guard=fileURLToPath(new URL("./independent-standalone-network.cjs",import.meta.url));
const marker="INDEPENDENT_PACKAGED_WORKBENCH_VERIFIED_V1";
const admittedMarker="INDEPENDENT_PACKAGED_OBSERVER_ADMITTED_V1";
const phasePrefix="INDEPENDENT_PACKAGED_PHASE_V1:";
const knownPhases=new Set(combinedDiagnosticPhases);
const rootUrl="http://127.0.0.1:30142";
const digest=b=>createHash("sha256").update(b).digest("hex");
const fail=code=>new Error("development-assembly-packaged-"+code);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const binaryRel="bin/pi-agent-independent-dev",guardRel="resources/server/independent-standalone-network.cjs";
export function launcherManifest(expected){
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
async function launch({base,binary,node,runtime,manifestHash}){
  await freePort();
  const root=independentDataRoot(base),token=randomBytes(32).toString("hex"),instance=randomBytes(32).toString("hex");
  const env=independentEnvironment(process.env,root,{server:true,launch:{token,instance}});
  await prepareIndependentStorage(root,env);await seedCombinedSession(env.PI_CODING_AGENT_DIR);
  Object.assign(env,{PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL:"1",PI_INDEPENDENT_PACKAGED_MANIFEST_SHA256:manifestHash});
  for(const key of ["DISPLAY","XAUTHORITY","DBUS_SESSION_BUS_ADDRESS"])if(process.env[key])env[key]=process.env[key];
  const lock=join(env.XDG_RUNTIME_DIR,independentIdentifier,"pi-agent.lock");
  let child,exited,serverPid,identity=false,markers=0,admissions=0,overflow=false,remaining="",outcome;
  const phases=new Set();
  try{
    child=spawn(binary,[],{cwd:base,env,stdio:["ignore","pipe","pipe"],detached:true});
    exited=new Promise(ok=>{child.once("error",()=>ok({code:null,signal:"spawn-error"}));child.once("close",(code,signal)=>ok({code,signal}));});
    child.stdout.on("data",chunk=>{
      remaining+=chunk.toString("utf8");if(remaining.length>65536){overflow=true;remaining="";return;}
      const lines=remaining.split("\n");remaining=lines.pop();markers+=lines.filter(line=>line.trim()===marker).length;
      admissions+=lines.filter(line=>line.trim()===admittedMarker).length;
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
    if(outcome?.code!==0||outcome.signal!==null||!serverPid||!identity||markers!==1||admissions!==1||overflow){
      // Only diagnose the exact synthetic child after the normal WebView
      // path has failed. Recheck the direct child/executable/cwd and instance;
      // never print response contents, tokens, raw errors, or user paths.
      let serverApi={status:"own-server-no-longer-verified"};
      if(child.exitCode===null&&child.signalCode===null&&serverPid&&await ownChild(child.pid,node,runtime)===serverPid){
        const response=await fetch(rootUrl+"/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(1500)}).catch(()=>null);
        if(response?.status===204&&response.headers.get("x-pi-desktop-instance")===instance)serverApi=await diagnoseCombinedApi(token);
      }
      console.error(JSON.stringify({phase:"packaged-native-workbench",nativeExit:outcome?.code??null,ownedChild:!!serverPid,identity,markers,admissions,phases:[...phases],overflow,serverApi}));
      throw fail("actual-workbench");
    }
    if(!await waitForQuiescence(child.pid,child.pid)||!await waitForQuiescence(serverPid,child?.pid)||await access("/proc/"+serverPid).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;})||
      await access(lock).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;}))throw fail("clean-process-exit");
    await freePort();
    return {receiptObserver:"dedicated-packaged-read-only-ipc",observerAdmitted:true,actualOwnedChild:true,ownLoopbackIdentity:true,actualProductionAssets:true,actualNativeSidebarComposerHistory:true,syntheticReadOnlySession:true,updateDenied:true,cleanNativeExit:true,ownedChildReaped:true,portReleased:true,lockReleased:true};
  }finally{
    // Only kill a group that was verified to be our exact owned child. Parent
    // has a kernel death signal for its Node child if the parent fails.
    killGroup(child?.pid,child?.pid);killGroup(serverPid,child?.pid);
    if(exited)await Promise.race([exited,delay(5000,null,{ref:false})]);
    if(!await waitForQuiescence(child?.pid,child?.pid)||!await waitForQuiescence(serverPid,child?.pid))throw fail("cleanup");
  }
}
export async function rehearseOwnedPackagedWorkbench({source,run,overlaySha256,execution,expected,artifactBinary,proof,verifySource,verifyFiles,auditFiles,fileProof}){
  if(process.platform!=="linux"||process.arch!=="x64"||!process.env.DISPLAY||!process.env.DBUS_SESSION_BUS_ADDRESS||
    expected.has(guardRel)||expected.has(binaryRel))throw fail("scope");
  const temp=await realpath("/tmp"),fs=await statfs(temp),bytes=[...expected.values()].reduce((n,r)=>n+r.bytes,0)+proof.binary.bytes;
  if(bytes>1536*1024*1024||Number(fs.bavail)*Number(fs.bsize)<bytes+256*1024*1024)throw fail("disk-bound");
  const base=await mkdtemp(join(temp,"pi-independent-packaged-launch-"));
  try{
    const pkg=join(base,"development-package");await mkdir(pkg,{mode:0o700});
    // Copy admitted byte rows only. Never alias or mutate the original overlay.
    for(const [rel,row] of expected){
      const from=join(execution,rel),to=join(pkg,rel);await mkdir(dirname(to),{recursive:true,mode:0o700});
      const old=await lstat(from);await copyFile(from,to,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);await chmod(to,row.mode);
      const copy=await lstat(to);if(copy.nlink!==1||(old.dev===copy.dev&&old.ino===copy.ino))throw fail("alias");
    }
    const binary=join(pkg,binaryRel);await mkdir(dirname(binary),{mode:0o700});await copyFile(artifactBinary,binary,constants.COPYFILE_EXCL);await chmod(binary,0o700);
    expected.set(binaryRel,{...proof.binary,mode:0o700});
    const guardBytes=await readFile(guard);await writeFile(join(pkg,guardRel),guardBytes,{flag:"wx",mode:0o600});
    expected.set(guardRel,{bytes:guardBytes.length,sha256:digest(guardBytes),mode:0o600});
    const manifest=launcherManifest(expected),manifestSha256=digest(manifest);
    await writeFile(join(pkg,"manifest.json"),manifest,{flag:"wx",mode:0o600});
    await verifyFiles(pkg,expected,manifest);await verifySource();
    // The Rust admission independently rehashes the whole package against
    // exactly this manifest before spawning its child.
    const launchProof=await launch({base,binary,node:join(pkg,"resources/node/node"),runtime:join(pkg,"resources/server"),manifestHash:manifestSha256});
    expected.set("manifest.json",await fileProof(join(pkg,"manifest.json")));
    if(expected.get("manifest.json").sha256!==manifestSha256)throw fail("manifest-mutation");
    const audit=await auditFiles({target:pkg,expected,layoutSha256:manifestSha256});await verifySource();
    return {schemaVersion:1,status:"verified-real-app-owned-independent-development-workbench",source,readbackRun:run,identifier:independentIdentifier,port:independentPort,overlayLayoutSha256:overlaySha256,
      launcherManifestSha256:proof.manifestSha256,launcherBinarySha256:proof.binary.sha256,nodeSha256:expected.get("resources/node/node").sha256,packageManifestSha256:manifestSha256,
      ...launchProof,byteAudit:audit,immutableSourceUnchanged:true,probeBinaryIncluded:false,actualInstallationPerformed:false,signedVerified:false,installerVerified:false,releaseStatus:"blocked"};
  }finally{await rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:100});}
}
