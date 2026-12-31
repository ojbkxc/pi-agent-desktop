/** Actual native custody fixture for an already verified private extracted Node.
 * Not Tauri's launcher, not an SDK/Next or WebView test and never packaged. */
import {createHash,randomBytes} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,mkdtemp,readFile,realpath,readdir,rm} from "node:fs/promises";
import {join,relative,isAbsolute,sep} from "node:path";
import {fileURLToPath} from "node:url";
import {spawn,spawnSync} from "node:child_process";
import {setTimeout as delay} from "node:timers/promises";
import {createNonprobeFixture,deniedProbeCommands} from "./independent-native-nonprobe.mjs";
import {independentDataRoot,independentEnvironment,independentIdentifier,independentPort,prepareIndependentStorage} from "./independent-dev.mjs";
const fixturePath="scripts/fixtures/portable-node-custody.rs";
const project=fileURLToPath(new URL("../",import.meta.url));
const fixture=join(project,fixturePath);
const digest=b=>createHash("sha256").update(b).digest("hex");
const fail=code=>new Error("portable-node-custody-"+code);
const targets={win32:"x86_64-pc-windows-msvc",darwin:"x86_64-apple-darwin",linux:"x86_64-unknown-linux-gnu"};
export function custodyTarget(platform,arch){
  if(arch!=="x64"||!Object.hasOwn(targets,platform))throw fail("platform");
  return targets[platform];
}
async function proof(path){
  const before=await lstat(path);
  if(!before.isFile()||before.nlink!==1||before.size>512*1024*1024||await realpath(path)!==path)throw fail("ordinary");
  const hash=createHash("sha256");let bytes=0;
  for await(const chunk of createReadStream(path)){bytes+=chunk.length;if(bytes>512*1024*1024)throw fail("size");hash.update(chunk);}
  const after=await lstat(path);if(bytes!==before.size||after.size!==bytes||after.ino!==before.ino||after.dev!==before.dev)throw fail("mutation");
  return {bytes,sha256:hash.digest("hex")};
}
const same=(a,b)=>!!a&&!!b&&a.bytes===b.bytes&&a.sha256===b.sha256;
const equalLines=(text,lines)=>text.trim().replaceAll("\r\n","\n")===lines.join("\n");
const stages=new Set(["scope-path","spawn-child","job-admission","initial-parent-membership","ready-pipes","ready-timeout","ready-shape","descendant-identity","descendant-membership","descendant-witness","loopback-listener","descendant-stop","descendant-reaped","terminate-parent","reap-parent","empty-containment","listener-closed"]);
const apiLabels=new Set(["spawn-child","open-process","process-membership","create-job","set-job-limit","assign-job","open-descendant","descendant-membership","query-job","query-member-list","terminate-job"]);
export function parseCustodyDiagnostics(stderr){
  let stage="scope-or-unreported";const win32=[],extraRoles=[];let members;
  for(const line of String(stderr??"").slice(0,8192).split(/\r?\n/)){
    const phase=/^PIXH_CUSTODY_STAGE ([a-z-]+)$/.exec(line);
    if(phase&&stages.has(phase[1]))stage=phase[1];
    const error=/^PIXH_CUSTODY_WIN32 ([a-z-]+) (\d{1,10})$/.exec(line);
    if(error&&apiLabels.has(error[1])&&Number(error[2])<=0xffffffff&&win32.length<8)win32.push({operation:error[1],code:Number(error[2])});
    const extra=/^PIXH_CUSTODY_EXTRA (same-node|system-conhost|system-openconsole|other|unreadable)$/.exec(line);if(extra&&extraRoles.length<8)extraRoles.push(extra[1]);
    const snapshot=/^PIXH_CUSTODY_MEMBERS (\d{1,2}) (\d{1,10}) (\d{1,10}) (\d{1,10}) ([01])$/.exec(line);
    if(snapshot&&snapshot.slice(1,5).every(value=>Number(value)<=0xffffffff)){
      const [expected,assigned,reported,active,present]=snapshot.slice(1).map(Number);
      if(expected<=2)members={expected,assigned,reported,active,expectedPresent:present===1};
    }
  }
  return {stage,win32,...(members?{members}: {}),...(extraRoles.length?{extraRoles}:{})};
}
export async function verifyPortableNodeCustody({root,nodePath,nodeProof,sourceProof,compilerEnvironment,nodeVersion,windowsNative}){
  const target=custodyTarget(process.platform,process.arch);
  root=await realpath(root);nodePath=await realpath(nodePath);
  const extracted=join(root,"extracted"),rel=relative(extracted,nodePath);
  if(!rel||isAbsolute(rel)||rel===".."||rel.startsWith(".."+sep)||!same(await proof(nodePath),nodeProof))throw fail("source-node");
  const fixtureBytes=await readFile(fixture);
  if(!same({bytes:fixtureBytes.length,sha256:digest(fixtureBytes)},sourceProof))throw fail("source-fixture");
  const scratch=await mkdtemp(join(root,"pixh-runtime-custody-"));
  const exe=join(scratch,process.platform==="win32"?"fixture.exe":"fixture");
  try{
    const compiled=spawnSync("rustc",["--edition","2024","--target",target,fixture,"-o",exe],{cwd:scratch,env:compilerEnvironment,encoding:"utf8",timeout:120000,maxBuffer:65536,windowsHide:true});
    if(compiled.error||compiled.signal||compiled.status!==0){
      console.error(JSON.stringify({phase:"portable-node-custody-compile",exitCode:compiled.status??null,signal:compiled.signal??null}));
      throw fail("compile");
    }
    const nativeProof=await proof(exe),env={PIXH_NATIVE_CUSTODY_FIXTURE:"1"};
    if(process.platform==="win32"){
      const systemRoot=Object.entries(compilerEnvironment).find(([key])=>key.toUpperCase()==="SYSTEMROOT")?.[1];
      if(typeof systemRoot!=="string"||!systemRoot)throw fail("windows-system-root");
      env.SystemRoot=systemRoot;
    }
    const args=["--synthetic-custody",scratch,nodePath,nodeVersion];
    const run=(args,env)=>spawnSync(exe,args,{cwd:scratch,env,encoding:"utf8",timeout:60000,maxBuffer:8192,windowsHide:true});
    for(const invalid of [
      {args,env:{...env,PIXH_NATIVE_CUSTODY_FIXTURE:"0"}},
      {args:["--wrong",...args.slice(1)],env},
      {args:[args[0],root,...args.slice(2)],env,stage:"scope-path"},
      {args:[args[0],args[1],exe,args[3]],env,stage:"scope-path"},
    ]){
      const result=run(invalid.args,invalid.env);
      const expected=[...(invalid.stage?["PIXH_CUSTODY_STAGE "+invalid.stage]:[]),"PIXH_NATIVE_CUSTODY_REFUSED"];
      if(result.error||result.signal||result.status!==2||result.stdout.trim()||!equalLines(result.stderr,expected))throw fail("scope-refusal");
    }
    const result=run(args,env);
    if(result.error||result.signal||result.status!==0||result.stderr.trim()||result.stdout.trim()!=="PIXH_NATIVE_CUSTODY_VERIFIED"){
      const diagnostics=parseCustodyDiagnostics(result.stderr);
      console.error(JSON.stringify({phase:"portable-node-custody-run",exitCode:result.status??null,signal:result.signal??null,...diagnostics}));
      throw fail("execution");
    }
    const webview=windowsNative
      ?await verifyFreshWindowsWebview({scratch,exe,compilerEnvironment,...windowsNative})
      :null;
    if(!same(await proof(exe),nativeProof)||!same(await proof(nodePath),nodeProof)||
      !same({bytes:fixtureBytes.length,sha256:digest(await readFile(fixture))},sourceProof))throw fail("post-probe");
    if((await readdir(scratch)).filter(name=>name!==exe.split(sep).at(-1)&&name!== "fixture.pdb"&&!(webview&&name==="pixh-windows-webview-profile")).length)throw fail("unexpected-output");
    return {schemaVersion:1,scope:"actual-extracted-node-native-synthetic-custody-not-app-launcher",target,
      sourceSha256:sourceProof.sha256,nativeHostSha256:nativeProof.sha256,extractedNodeSha256:nodeProof.sha256,
      containment:process.platform==="win32"?"windows-job-object-kill-on-close":"posix-process-group",
      actualNativeHostExecuted:true,actualExtractedNodeExecuted:true,actualLoopbackHttpRoundTrip:true,
      actualContainedDescendantReaped:true,actualNativeChildTerminatedAndReaped:true,containmentEmpty:true,
      loopbackListenerClosed:true,negativeScopeRefusals:4,appOwnedLauncherVerified:false,fullNextSdkVerified:false,webViewVerified:!!webview,...(webview?{webview}: {})};
  }finally{await rm(scratch,{recursive:true,force:false,maxRetries:10,retryDelay:150});}
}
async function missing(path){
  try{await lstat(path);throw fail("known-folder-occupied");}catch(error){if(error.code!=="ENOENT")throw error;}
}
async function ordinaryDir(path){
  const stat=await lstat(path);
  if(!stat.isDirectory()||stat.isSymbolicLink()||await realpath(path)!==path)throw fail("profile-path");
}
export async function freshWindowsKnownFolders(compilerEnvironment){
  if(process.platform!=="win32"||process.env.GITHUB_ACTIONS!=="true"||process.env.RUNNER_ENVIRONMENT!=="github-hosted")throw fail("hosted-windows-only");
  // Only query actual OS paths; never read pre-existing directories or infer
  // that HOME/APPDATA overrides native KnownFolder resolution.
  const result=spawnSync("pwsh",["-NoLogo","-NoProfile","-NonInteractive","-Command",
    '[Console]::WriteLine(([Environment]::GetFolderPath("ApplicationData")));[Console]::WriteLine(([Environment]::GetFolderPath("LocalApplicationData")))'],
    {env:compilerEnvironment,encoding:"utf8",timeout:15000,maxBuffer:8192,windowsHide:true});
  const roots=result.stdout?.trim().split(/\r?\n/)??[];
  if(result.error||result.signal||result.status!==0||result.stderr.trim()||roots.length!==2||roots.some(path=>!isAbsolute(path)))throw fail("known-folder-query");
  const paths=[];
  for(const path of roots){const canonical=await realpath(path);await ordinaryDir(canonical);paths.push(join(canonical,independentIdentifier));}
  if(new Set(paths.map(path=>path.toLowerCase())).size!==2)throw fail("known-folder-alias");
  for(const path of paths)await missing(path);
  return paths;
}
async function verifyFreshWindowsWebview({scratch,exe,compilerEnvironment,nativePath,nativeProof}){
  const known=await freshWindowsKnownFolders(compilerEnvironment);
  nativePath=await realpath(nativePath);
  if(!same(await proof(nativePath),nativeProof))throw fail("webview-native-proof");
  const profile=join(scratch,"pixh-windows-webview-profile"),root=independentDataRoot(profile);
  const launch={token:randomBytes(32).toString("hex"),instance:randomBytes(32).toString("hex")};
  const env=independentEnvironment(compilerEnvironment,root,{server:true,launch});
  await prepareIndependentStorage(root,env);
  Object.assign(env,{PIXH_NATIVE_CUSTODY_FIXTURE:"1",PI_INDEPENDENT_WINDOWS_WEBVIEW_REHEARSAL:"1"});
  for(const name of ["PI_INDEPENDENT_QUERY_PROBE","PI_INDEPENDENT_V2_PROBE","PI_INDEPENDENT_V2_SESSION_PROBE","PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE"])env[name]="1";
  const ownNative=join(root,"native-webview"),args=["--synthetic-native-webview",scratch,nativePath];
  await missing(ownNative);
  // Both explicit marker and exact owned path are necessary before the
  // suspended-launch helper may start the actual compiled app.
  const refused=spawnSync(exe,args,{cwd:scratch,env:{...env,PI_INDEPENDENT_WINDOWS_WEBVIEW_REHEARSAL:"0"},encoding:"utf8",timeout:10000,windowsHide:true});
  if(refused.error||refused.signal||refused.status!==2||refused.stdout.trim()||refused.stderr.trim()!=="PIXH_NATIVE_WEBVIEW_CUSTODY_REFUSED")throw fail("webview-scope-refusal");
  await missing(ownNative);
  const fixture=createNonprobeFixture({...launch,verifyLock:async()=>ordinaryDir(ownNative)});
  const server=fixture.server;
  let child,done;
  try{
    await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(independentPort,"127.0.0.1",resolve);});
    child=spawn(exe,args,{cwd:scratch,env,stdio:["ignore","pipe","pipe"],windowsHide:true});
    let stdout="",stderrBytes=0,overflow=false;
    child.stdout.on("data",chunk=>{if(stdout.length+chunk.length>8192)overflow=true;else stdout+=chunk.toString();});
    child.stderr.on("data",chunk=>{stderrBytes+=chunk.length;if(stderrBytes>8192)overflow=true;});
    done=new Promise(resolve=>{child.once("error",()=>resolve(null));child.once("close",(code,signal)=>resolve({code,signal}));});
    const result=await Promise.race([done,delay(125000,null,{ref:false})]);
    if(result?.code!==0||result.signal!==null||overflow||!stdout.split(/\r?\n/).includes("PIXH_NATIVE_WEBVIEW_CUSTODY_VERIFIED")||
      !fixture.state.confirmed||!fixture.state.visited||!fixture.state.receipt||fixture.state.invalid){
      console.error(JSON.stringify({phase:"windows-actual-webview",exitCode:result?.code??null,signal:result?.signal??null,overflow,stderrBytes,
        confirmed:fixture.state.confirmed,visited:fixture.state.visited,receipt:fixture.state.receipt,invalid:fixture.state.invalid}));
      throw fail("webview-execution");
    }
    // The actual Tauri path override must have written an ordinary native
    // log, version marker, and WebView2 private profile, not KnownFolders.
    for(const path of [ownNative,join(ownNative,"logs"),join(ownNative,"EBWebView")])await ordinaryDir(path);
    for(const path of [join(ownNative,"logs","desktop.log"),join(ownNative,"last-version.json")]){
      const st=await lstat(path);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||await realpath(path)!==path)throw fail("webview-profile-output");
    }
    for(const path of known)await missing(path);
    if(!same(await proof(nativePath),nativeProof))throw fail("webview-native-mutation");
    return {scope:"actual-windows-nonprobe-webview2-private-profile-not-app-owned-server",actualNativeWebView:true,
      nativeSha256:nativeProof.sha256,allProbeCommandsDenied:deniedProbeCommands,actualIdentityHandshake:true,
      suspendedJobAdmission:true,cleanJobExit:true,privateNativeProfileWritten:true,realKnownFolderTargetsAbsent:true,
      explicitOptInsSet:true,negativeScopeRefusal:true,appOwnedServer:false,fullNextSdk:false,systemInstall:false};
  }finally{
    if(child&&child.exitCode===null&&child.signalCode===null)child.kill(); // Job kill-on-close handles only admitted descendants.
    if(done)await Promise.race([done,delay(10000,null,{ref:false})]);
    if(child&&child.exitCode===null&&child.signalCode===null)throw fail("webview-custody-cleanup");
    if(server.listening){server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
    // Never delete actual OS KnownFolder directories, even after a failure.
    for(const path of known)await missing(path);
  }
}
export {fixturePath};
