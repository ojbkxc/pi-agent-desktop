/** Actual Linux non-probe independent dev shell. Reuse already fetched Cargo
 * dependencies but compile without probe features or probe ACL grants. The
 * result is still a development binary, never a packaged/signed application. */
import { spawn,spawnSync } from "node:child_process";
import { createHash,randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access,chmod,copyFile,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename,dirname,join,resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { independentDataRoot,independentEnvironment,independentIdentifier,independentPort,prepareIndependentStorage } from "./independent-dev.mjs";
import { hashNativeSmokeBinary } from "./independent-native-evidence.mjs";
import { nativeProbeFileEvidence } from "./independent-native-binary.mjs";
import { sameCandidateRun } from "./independent-evidence-run.mjs";

const project=fileURLToPath(new URL("../",import.meta.url));
const configPath="src-tauri/tauri.independent.nonprobe.conf.json";
export const nonprobeCapabilities=["window-controls","independent-desktop-dialog","independent-team-validation"];
export const deniedProbeCommands=[
  "query_independent_team_probe","command_independent_team_probe","command_independent_team_v2_probe",
  "preflight_independent_team_v2_probe","command_independent_team_v2_session_probe","preflight_independent_team_v2_session_probe",
  "report_independent_combined_workbench_probe","report_independent_combined_workbench_phase",
  "report_independent_packaged_workbench_receipt","report_independent_packaged_workbench_phase",
];
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const sha=/^[a-f0-9]{64}$/,commit=/^[a-f0-9]{40,64}$/;
const goodSource=(source,run)=>source?.status==="clean"&&commit.test(source.commitSha)&&commit.test(source.treeSha)&&sameCandidateRun(run,run);
const same=(a,b)=>a&&b&&sha.test(a.sha256)&&a.sha256===b.sha256&&a.bytes===b.bytes;
const fail=code=>new Error("nonprobe-native-"+code);

export function checkNonprobeConfig(config){
  if(config?.identifier!==independentIdentifier||config.build?.devUrl!=="http://127.0.0.1:30142"||
    !isDeepStrictEqual(config.app?.security?.capabilities,nonprobeCapabilities)||config.bundle?.active!==false||
    config.bundle?.createUpdaterArtifacts!==false||!isDeepStrictEqual(config.bundle?.resources,[])||
    !isDeepStrictEqual(config.plugins?.updater?.endpoints,[])||config.plugins?.updater?.pubkey!=="")throw fail("config");
  return true;
}
// readelf reads metadata only (unlike ldd, never executes the candidate).
export function parseNativeLinkage(dynamic,programs,{requireDesktop=true}={}){
  if(/\((?:RPATH|RUNPATH)\)/.test(dynamic))throw fail("unexpected-rpath");
  const needed=[...dynamic.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map(match=>match[1]).sort();
  const interpreter=[...programs.matchAll(/Requesting program interpreter: ([^\]]+)\]/g)].map(match=>match[1]);
  if(!needed.length||needed.length>128||new Set(needed).size!==needed.length||needed.some(name=>name!=="ld-linux-x86-64.so.2"&&!/^lib[A-Za-z0-9_.+-]+\.so(?:\.[A-Za-z0-9_.+-]+)?$/.test(name))||
    !isDeepStrictEqual(interpreter,["/lib64/ld-linux-x86-64.so.2"])||!needed.includes("libc.so.6")||
    (requireDesktop&&(!needed.includes("libwebkit2gtk-4.1.so.0")||!needed.includes("libgtk-3.so.0"))))throw fail("linkage");
  return {directNeeded:needed,interpreter:interpreter[0],rpath:false,transitiveLibrariesVerified:false};
}
export function inspectNativeLinkage(path,options){
  const read=args=>{
    const result=spawnSync("readelf",args,{encoding:"utf8",maxBuffer:1024*1024,env:{PATH:process.env.PATH,LC_ALL:"C"}});
    if(result.status!==0)throw fail("readelf");
    return result.stdout;
  };
  return parseNativeLinkage(read(["-W","-d",path]),read(["-W","-l",path]),options);
}
export function checkCargoGraph(meta){
  const root=meta.resolve?.root,node=meta.resolve?.nodes?.find(item=>item.id===root),pkgs=new Map((meta.packages||[]).map(item=>[item.id,item]));
  if(!node||pkgs.get(root)?.name!=="pi-agent-desktop"||!isDeepStrictEqual(node.features,[])||
    !meta.resolve.nodes.some(item=>pkgs.get(item.id)?.name==="team-domain")||meta.resolve.nodes.some(item=>pkgs.get(item.id)?.name==="team-store"))throw fail("cargo-features");
  const rows=meta.resolve.nodes.map(item=>({name:pkgs.get(item.id)?.name,version:pkgs.get(item.id)?.version,features:[...item.features].sort()})).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b),"en"));
  if(rows.length>2000||rows.some(row=>typeof row.name!=="string"||typeof row.version!=="string"))throw fail("cargo-graph");
  return {root,graphSha256:digest(Buffer.from(JSON.stringify(rows))),packages:rows.length,buildFeatures:[],teamStoreResolved:false};
}
async function compile({buildEnv,binary,config}){
  const env={...buildEnv,TAURI_CONFIG:JSON.stringify(config)};
  for(const key of ["TAURI_SIGNING_PRIVATE_KEY","TAURI_SIGNING_PRIVATE_KEY_PASSWORD","TAURI_UPDATER_PUBLIC_KEY","PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY","PI_DESKTOP_API_TOKEN","PI_DESKTOP_INSTANCE_ID","PI_INDEPENDENT_QUERY_PROBE","PI_INDEPENDENT_V2_PROBE","PI_INDEPENDENT_V2_SESSION_PROBE","PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE"])delete env[key];
  const metadata=spawnSync("cargo",["metadata","--manifest-path","src-tauri/Cargo.toml","--no-default-features","--locked","--offline","--filter-platform","x86_64-unknown-linux-gnu","--format-version","1"],{cwd:project,env,encoding:"utf8",maxBuffer:48*1024*1024});
  if(metadata.status!==0)throw fail("cargo-metadata");
  const proof=checkCargoGraph(JSON.parse(metadata.stdout));
  const child=spawn("cargo",["build","--manifest-path","src-tauri/Cargo.toml","--no-default-features","--offline","--locked","--message-format=json"],{cwd:project,env,stdio:["ignore","pipe","pipe"]});
  let pending="",rootArtifact=0,teamStoreArtifact=false,bad=false;const errorCodes=new Set();
  const consume=line=>{
    try{
      const row=JSON.parse(line);
      if(row.reason==="compiler-message"&&row.message?.level==="error"&&/^E\d{4}$/.test(row.message.code?.code))errorCodes.add(row.message.code.code);
      if(row.reason==="compiler-artifact"){
        if(row.package_id.includes("team-store@")||row.package_id.includes("/team-store#"))teamStoreArtifact=true;
        if(row.package_id===proof.root&&row.target?.kind?.includes("bin")&&row.executable===binary&&isDeepStrictEqual(row.features,[]))rootArtifact++;
      }
    }catch{bad=true;}
  };
  child.stdout.on("data",chunk=>{
    pending+=chunk.toString("utf8");
    if(pending.length>16*1024*1024){bad=true;pending="";return;}
    const lines=pending.split("\n");pending=lines.pop();for(const line of lines)if(line.trim())consume(line);
  });
  child.stderr.resume();
  const result=await new Promise(resolve=>{child.once("error",()=>resolve(null));child.once("close",(code,signal)=>resolve({code,signal}));});
  if(pending.trim())consume(pending);
  if(result?.code!==0||result.signal!==null||bad||rootArtifact!==1||teamStoreArtifact){
    console.error(JSON.stringify({phase:"nonprobe-cargo-build",exitCode:result?.code??null,rootArtifact,teamStoreArtifact,structuredOutputInvalid:bad,rustErrorCodes:[...errorCodes].sort()}));
    throw fail("cargo-build-artifact");
  }
  return {graphSha256:proof.graphSha256,packages:proof.packages,buildFeatures:[],teamStoreResolved:false,teamStoreCompilerArtifact:false,actualBinaryCompilerArtifact:true};
}
export const nonprobePageScript=`(async()=>{
  const invoke=(command,args={})=>window.__TAURI_INTERNALS__.invoke(command,args);
  const token=await invoke("get_desktop_api_token");
  const denied=[];
  for(const command of ${JSON.stringify(deniedProbeCommands)}){
    try{await invoke(command,{serialized:"{}",requestId:"nonprobe-denial",phase:"bridge-ready"});return;}
    catch(error){const message=typeof error==="string"?error:String(error?.message??"");if(!message.includes(command)||!/not allowed|denied by acl/i.test(message))return;denied.push(command);}
  }
  const response=await fetch("/nonprobe-result",{method:"POST",headers:{"content-type":"application/json","x-pi-desktop-token":token},body:JSON.stringify({denied})});
  if(response.status===204)await invoke("quit_app");
})().catch(()=>{});`;
export function createNonprobeFixture({token,instance,verifyLock}){
  const state={confirmed:false,visited:false,receipt:false,invalid:false};
  const server=createServer(async(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    if(req.method==="GET"&&req.url==="/api/desktop/identity"){state.confirmed=true;res.writeHead(204,{"x-pi-desktop-instance":instance});return res.end();}
    if(!state.confirmed){state.invalid=true;res.writeHead(503);return res.end();}
    if(req.method==="GET"&&req.url==="/"){state.visited=true;res.setHeader("content-type","text/html");res.setHeader("Content-Security-Policy","default-src 'none'; script-src 'self'; connect-src 'self' ipc: http://ipc.localhost; base-uri 'none'; form-action 'none'");return res.end('<!doctype html><title>Independent no-probe acceptance</title><script src="/nonprobe.js"></script>');}
    if(req.method==="GET"&&req.url==="/nonprobe.js"){res.setHeader("content-type","application/javascript");return res.end(nonprobePageScript);}
    if(req.method==="POST"&&req.url==="/nonprobe-result"){
      if(req.headers["x-pi-desktop-token"]!==token||!state.visited||state.receipt){res.writeHead(403);return res.end();}
      let bytes=0;const chunks=[];
      try{
        for await(const chunk of req){bytes+=chunk.length;if(bytes>2048){res.writeHead(413);return res.end();}chunks.push(chunk);}
        if(!isDeepStrictEqual(JSON.parse(Buffer.concat(chunks)),{denied:deniedProbeCommands}))throw fail("denial-receipt");
        await verifyLock();state.receipt=true;res.writeHead(204);return res.end();
      }catch{state.invalid=true;res.writeHead(400);return res.end();}
    }
    res.writeHead(404);return res.end();
  });
  return {server,state};
}
function groupAlive(pid){
  if(!pid)return false;
  try{process.kill(-pid,0);}catch(e){if(e.code==="ESRCH")return false;throw e;}
  const result=spawnSync("ps",["--sid",String(pid),"-o","stat="],{encoding:"utf8"});
  if(!result.error&&(result.status===0||(result.status===1&&!result.stderr.trim())))return result.stdout.trim().split(/\s+/).some(s=>s&&!s.startsWith("Z"));
  return true;
}
async function launchDenied({binary}){
  const base=await mkdtemp(join(await realpath(tmpdir()),"pi-independent-native-smoke-nonprobe-"));
  const root=independentDataRoot(base),launch={token:randomBytes(32).toString("hex"),instance:randomBytes(32).toString("hex")};
  let app,server,done;
  try{
    const env=independentEnvironment(process.env,root,{server:true,launch});
    await prepareIndependentStorage(root,env);
    // Intentionally request all debug modes. The binary has no corresponding
    // features and its compiled independent ACL does not grant these commands.
    for(const name of ["PI_INDEPENDENT_QUERY_PROBE","PI_INDEPENDENT_V2_PROBE","PI_INDEPENDENT_V2_SESSION_PROBE","PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE"])env[name]="1";
    for(const key of ["DISPLAY","XAUTHORITY","DBUS_SESSION_BUS_ADDRESS"])if(process.env[key])env[key]=process.env[key];
    const lock=join(env.XDG_RUNTIME_DIR,independentIdentifier,"pi-agent.lock");
    const fixture=createNonprobeFixture({...launch,verifyLock:async()=>{if((await readFile(lock,"utf8")).trim()!==String(app?.pid))throw fail("lock");}});
    server=fixture.server;
    await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(independentPort,"127.0.0.1",resolve);});
    app=spawn(binary,[],{cwd:root,env,stdio:["ignore","pipe","pipe"],detached:true});
    done=new Promise(resolve=>{app.once("error",()=>resolve(null));app.once("close",(code,signal)=>resolve({code,signal}));});
    app.stdout.resume();app.stderr.resume();
    const result=await Promise.race([done,delay(90000,null,{ref:false})]);
    if(result?.code!==0||result.signal!==null||!fixture.state.confirmed||!fixture.state.visited||!fixture.state.receipt||fixture.state.invalid)throw fail("actual-ipc-denial");
    if(await access(lock).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;}))throw fail("lock-release");
    for(let i=0;i<50&&groupAlive(app.pid);i++)await delay(100);
    if(groupAlive(app.pid))throw fail("process-group");
    return {deniedCommands:deniedProbeCommands,explicitOptInsSet:true,actualWebView:true,correctInstanceOwned:true,cleanExit:true};
  }finally{
    try{
      if(groupAlive(app?.pid)){try{process.kill(-app.pid,"SIGKILL");}catch(e){if(e.code!=="ESRCH")throw e;}}
      if(done)await Promise.race([done,delay(5000,null,{ref:false})]);
      for(let i=0;i<50&&groupAlive(app?.pid);i++)await delay(100);
      if(groupAlive(app?.pid))throw fail("process-group");
    }finally{
      try{if(server?.listening){server.closeAllConnections();await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}}
      finally{await rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:150});}
    }
  }
}
export async function stageNonprobeNative({binary,buildEnv,destination,source,run,originalProbeSha256}){
  if(process.platform!=="linux"||process.arch!=="x64"||!goodSource(source,run)||!sha.test(originalProbeSha256)||await realpath(dirname(binary))!==dirname(binary)||binary!==join(buildEnv.CARGO_TARGET_DIR,"debug","pi-agent-desktop")||await hashNativeSmokeBinary(binary)!==originalProbeSha256)throw fail("producer");
  const configBytes=await readFile(join(project,configPath)),config=JSON.parse(configBytes);
  checkNonprobeConfig(config);
  const graph=await compile({buildEnv,binary,config});
  const evidence=await nativeProbeFileEvidence(binary);
  if(evidence.sha256===originalProbeSha256)throw fail("same-probe-binary");
  const linkage=inspectNativeLinkage(binary);
  const ipc=await launchDenied({binary});
  if(!same(evidence,await nativeProbeFileEvidence(binary)))throw fail("binary-changed");
  await mkdir(destination,{mode:0o700});
  const file=join(destination,"native-nonprobe-dev-shell");
  await copyFile(binary,file,constants.COPYFILE_EXCL);await chmod(file,0o600);
  if(!same(evidence,await nativeProbeFileEvidence(file)))throw fail("binary-copy");
  const manifest={schemaVersion:1,scope:"actual-independent-nonprobe-development-binary-not-installer",source,candidateRun:run,platform:"linux",architecture:"x64",identifier:independentIdentifier,
    configSha256:digest(configBytes),capabilities:nonprobeCapabilities,graph,linkage,ipc,binary:evidence,packagedPayloadVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const bytes=Buffer.from(JSON.stringify(manifest,null,2)+"\n");await writeFile(join(destination,"manifest.json"),bytes,{flag:"wx",mode:0o600});
  return {manifestSha256:digest(bytes),binarySha256:evidence.sha256,bytes:evidence.bytes};
}
export async function verifyNonprobeNative({directory,source,run,native}){
  try{
    const root=resolve(directory),path=join(root,"native-nonprobe-dev-shell"),manifestPath=join(root,"manifest.json");
    if(!goodSource(source,run)||await realpath(root)!==root||await realpath(manifestPath)!==manifestPath||!isDeepStrictEqual((await readdir(root)).sort(),["manifest.json","native-nonprobe-dev-shell"]))throw fail("layout");
    const info=await lstat(manifestPath),binaryInfo=await lstat(path);if(!binaryInfo.isFile()||binaryInfo.nlink!==1||!info.isFile()||info.size<1||info.size>65536)throw fail("manifest-bound");
    const bytes=await readFile(manifestPath),m=JSON.parse(bytes),configBytes=await readFile(join(project,configPath)),binding=native.nonprobePayload;
    checkNonprobeConfig(JSON.parse(configBytes));
    const exact=(object,keys)=>object&&isDeepStrictEqual(Object.keys(object).sort(),keys.sort());
    if(!exact(m,["schemaVersion","scope","source","candidateRun","platform","architecture","identifier","configSha256","capabilities","graph","linkage","ipc","binary","packagedPayloadVerified","signedVerified","releaseStatus","licenseStatus"])||
      !exact(m.graph,["graphSha256","packages","buildFeatures","teamStoreResolved","teamStoreCompilerArtifact","actualBinaryCompilerArtifact"])||
      !exact(m.binary,["bytes","sha256"])||!isDeepStrictEqual(m.source,source)||!isDeepStrictEqual(m.candidateRun,native.candidateRun)||!sameCandidateRun(m.candidateRun,run)||m.schemaVersion!==1||m.scope!=="actual-independent-nonprobe-development-binary-not-installer"||
      m.platform!=="linux"||m.architecture!=="x64"||m.identifier!==independentIdentifier||m.configSha256!==digest(configBytes)||!isDeepStrictEqual(m.capabilities,nonprobeCapabilities)||
      !sha.test(m.graph?.graphSha256)||!Number.isSafeInteger(m.graph.packages)||m.graph.packages<1||m.graph.packages>2000||!isDeepStrictEqual(m.graph.buildFeatures,[])||m.graph.teamStoreResolved!==false||m.graph.teamStoreCompilerArtifact!==false||m.graph.actualBinaryCompilerArtifact!==true||
      !isDeepStrictEqual(m.ipc,{deniedCommands:deniedProbeCommands,explicitOptInsSet:true,actualWebView:true,correctInstanceOwned:true,cleanExit:true})||
      !isDeepStrictEqual(binding,{manifestSha256:digest(bytes),binarySha256:m.binary?.sha256,bytes:m.binary?.bytes})||m.binary?.sha256===native.binarySha256||
      m.packagedPayloadVerified!==false||m.signedVerified!==false||m.releaseStatus!=="blocked"||m.licenseStatus!=="unverified"||
      !same(m.binary,await nativeProbeFileEvidence(path))||!isDeepStrictEqual(m.linkage,inspectNativeLinkage(path)))throw fail("binding");
    return {...m,status:"verified-actual-independent-nonprobe-native-byte-readback",manifestSha256:binding.manifestSha256,actualNonprobeBytesVerified:true,executedInCombinedLayout:false};
  }catch(error){return {schemaVersion:1,status:"invalid-nonprobe-native",code:typeof error?.message==="string"&&/^nonprobe-native-[a-z-]{1,40}$/.test(error.message)?error.message:"nonprobe-native-unreadable",releaseStatus:"blocked"};}
}

// The relocated development-package binary is the exact already-verified
// nonprobe artifact, not a caller-selected executable or production install.
export async function rehearseRelocatedNonprobe({packageDirectory,verifiedNonprobeNative}){
  const root=resolve(packageDirectory),parent=dirname(root),tmp=await realpath(tmpdir());
  if(process.platform!=="linux"||process.arch!=="x64"||basename(root)!=="development-package"||dirname(parent)!==tmp||
    !basename(parent).startsWith("independent-standalone-byte-readback-")||await realpath(root)!==root||
    verifiedNonprobeNative?.status!=="verified-actual-independent-nonprobe-native-byte-readback"||verifiedNonprobeNative.actualNonprobeBytesVerified!==true||
    verifiedNonprobeNative.ipc?.actualWebView!==true||verifiedNonprobeNative.graph?.teamStoreResolved!==false||!isDeepStrictEqual(verifiedNonprobeNative.graph?.buildFeatures,[])||
    !isDeepStrictEqual(verifiedNonprobeNative.capabilities,nonprobeCapabilities)||verifiedNonprobeNative.packagedPayloadVerified!==false||verifiedNonprobeNative.releaseStatus!=="blocked")throw fail("relocated-scope");
  const binary=join(root,"bin","pi-agent-independent-dev"),st=await lstat(binary);
  if(st.nlink!==1||(st.mode&0o777)!==0o700||!same(verifiedNonprobeNative.binary,await nativeProbeFileEvidence(binary)))throw fail("relocated-byte-proof");
  const ipc=await launchDenied({binary});
  if(!same(verifiedNonprobeNative.binary,await nativeProbeFileEvidence(binary)))throw fail("relocated-binary-mutation");
  return ipc;
}
