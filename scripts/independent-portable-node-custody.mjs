/** Actual native custody fixture for an already verified private extracted Node.
 * Not Tauri's launcher, not an SDK/Next or WebView test and never packaged. */
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,mkdtemp,readFile,realpath,readdir,rm} from "node:fs/promises";
import {join,relative,isAbsolute,sep} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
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
export async function verifyPortableNodeCustody({root,nodePath,nodeProof,sourceProof,compilerEnvironment,nodeVersion}){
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
      {args:[args[0],root,...args.slice(2)],env},
      {args:[args[0],args[1],exe,args[3]],env},
    ]){
      const result=run(invalid.args,invalid.env);
      if(result.error||result.signal||result.status!==2||result.stdout.trim()||result.stderr.trim()!=="PIXH_NATIVE_CUSTODY_REFUSED")throw fail("scope-refusal");
    }
    const result=run(args,env);
    if(result.error||result.signal||result.status!==0||result.stderr.trim()||result.stdout.trim()!=="PIXH_NATIVE_CUSTODY_VERIFIED"){
      console.error(JSON.stringify({phase:"portable-node-custody-run",exitCode:result.status??null,signal:result.signal??null}));
      throw fail("execution");
    }
    if(!same(await proof(exe),nativeProof)||!same(await proof(nodePath),nodeProof)||
      !same({bytes:fixtureBytes.length,sha256:digest(await readFile(fixture))},sourceProof))throw fail("post-probe");
    if((await readdir(scratch)).filter(name=>name!==exe.split(sep).at(-1)&&name!== "fixture.pdb").length)throw fail("unexpected-output");
    return {schemaVersion:1,scope:"actual-extracted-node-native-synthetic-custody-not-app-launcher",target,
      sourceSha256:sourceProof.sha256,nativeHostSha256:nativeProof.sha256,extractedNodeSha256:nodeProof.sha256,
      containment:process.platform==="win32"?"windows-job-object-kill-on-close":"posix-process-group",
      actualNativeHostExecuted:true,actualExtractedNodeExecuted:true,actualLoopbackHttpRoundTrip:true,
      actualContainedDescendantReaped:true,actualNativeChildTerminatedAndReaped:true,containmentEmpty:true,
      loopbackListenerClosed:true,negativeScopeRefusals:4,appOwnedLauncherVerified:false,fullNextSdkVerified:false,webViewVerified:false};
  }finally{await rm(scratch,{recursive:true,force:false,maxRetries:10,retryDelay:150});}
}
export {fixturePath};
