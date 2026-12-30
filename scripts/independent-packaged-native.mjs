/** Exact dedicated app-owned launcher compiler artifact, Linux development only. */
import {spawn,spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {chmod,copyFile,lstat,mkdir,readFile,readdir,realpath,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {isDeepStrictEqual as equal} from "node:util";
import {candidateRun,sameCandidateRun} from "./independent-evidence-run.mjs";
import {createIndependentInventory} from "./independent-release-inventory.mjs";
import {nativeProbeFileEvidence} from "./independent-native-binary.mjs";
import {checkNonprobeConfig,inspectNativeLinkage,nonprobeCapabilities} from "./independent-native-nonprobe.mjs";
import {independentIdentifier} from "./independent-dev.mjs";
const root=fileURLToPath(new URL("../",import.meta.url));
const configPath=join(root,"src-tauri/tauri.independent.packaged-rehearsal.conf.json");
export const packagedFeatures=["independent-packaged-launch-rehearsal"];
export const packagedCapabilities=[...nonprobeCapabilities,"independent-packaged-workbench-receipt"];
export function checkPackagedConfig(config){
  if(!equal(config?.app?.security?.capabilities,packagedCapabilities))throw fail("receipt-capability");
  const compatible=structuredClone(config);
  compatible.app.security.capabilities=nonprobeCapabilities;
  return checkNonprobeConfig(compatible);
}
const digest=b=>createHash("sha256").update(b).digest("hex");
const sha=/^[a-f0-9]{64}$/;
const fail=code=>new Error("packaged-native-"+code);
const scope="actual-independent-packaged-launch-rehearsal-binary-not-installer";
export function verifyPackagedCargoGraph(meta){
  const root=meta.resolve?.root,pkgs=new Map((meta.packages||[]).map(p=>[p.id,p])),nodes=meta.resolve?.nodes||[];
  if(pkgs.get(root)?.name!=="pi-agent-desktop"||!equal(nodes.find(n=>n.id===root)?.features,packagedFeatures)||
    !nodes.some(n=>pkgs.get(n.id)?.name==="independent-launcher")||nodes.some(n=>pkgs.get(n.id)?.name==="team-store"))throw fail("features");
  const rows=nodes.map(n=>({name:pkgs.get(n.id)?.name,version:pkgs.get(n.id)?.version,features:[...n.features].sort()})).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b),"en"));
  if(rows.length>2000||rows.some(r=>typeof r.name!=="string"||typeof r.version!=="string"))throw fail("graph");
  return {root,graphSha256:digest(Buffer.from(JSON.stringify(rows))),packages:rows.length};
}
function graphValid(g){
  return g&&sha.test(g.graphSha256)&&Number.isSafeInteger(g.packages)&&g.packages>0&&g.packages<=2000&&
    equal(g.buildFeatures,packagedFeatures)&&g.teamStoreResolved===false&&g.launcherResolved===true&&g.actualBinaryCompilerArtifact===true;
}
async function compile(binary,env){
  const args=["--config","profile.dev.package.sha2.opt-level=3","--manifest-path","src-tauri/Cargo.toml","--no-default-features","--features",packagedFeatures[0],"--offline","--locked"];
  const meta=spawnSync("cargo",["metadata",...args,"--filter-platform","x86_64-unknown-linux-gnu","--format-version","1"],{cwd:root,env,encoding:"utf8",maxBuffer:48*1024*1024});
  if(meta.status!==0)throw fail("metadata");
  const graph=verifyPackagedCargoGraph(JSON.parse(meta.stdout));
  const child=spawn("cargo",["build",...args,"--message-format=json"],{cwd:root,env,stdio:["ignore","pipe","pipe"]});
  let pending="",count=0,bad=false,teamStore=false,launcher=false;const errors=new Set();
  const consume=line=>{try{
    const r=JSON.parse(line);
    if(r.reason==="compiler-message"&&r.message?.level==="error"&&/^E\d{4}$/.test(r.message.code?.code))errors.add(r.message.code.code);
    if(r.reason==="compiler-artifact"){
      if(/(?:team-store@|\/team-store#)/.test(r.package_id))teamStore=true;
      if(/(?:independent-launcher@|\/independent-launcher#)/.test(r.package_id))launcher=true;
      if(r.package_id===graph.root&&r.target?.kind?.includes("bin")&&r.executable===binary&&equal(r.features,packagedFeatures))count++;
    }
  }catch{bad=true;}};
  child.stdout.on("data",chunk=>{pending+=chunk.toString("utf8");if(pending.length>16*1024*1024){bad=true;pending="";return;}const lines=pending.split("\n");pending=lines.pop();for(const line of lines)if(line.trim())consume(line);});
  child.stderr.resume();
  const result=await new Promise(done=>{child.once("error",()=>done(null));child.once("close",(code,signal)=>done({code,signal}));});
  if(pending.trim())consume(pending);
  if(result?.code!==0||result.signal!==null||bad||count!==1||teamStore||!launcher){console.error(JSON.stringify({phase:"packaged-native-compiler",exitCode:result?.code??null,count,bad,teamStore,launcher,rustErrorCodes:[...errors]}));throw fail("compiler-artifact");}
  return {graphSha256:graph.graphSha256,packages:graph.packages,buildFeatures:packagedFeatures,teamStoreResolved:false,launcherResolved:true,actualBinaryCompilerArtifact:true};
}
export async function stagePackagedNative(){
  const run=candidateRun(),inventory=createIndependentInventory(),source=inventory.source;
  if(process.platform!=="linux"||process.arch!=="x64"||!run||source.status!=="clean"||!process.env.RUNNER_TEMP)throw fail("producer-scope");
  const temp=await realpath(process.env.RUNNER_TEMP),target=join(temp,"independent-packaged-launcher-target");
  const destination=join(temp,"independent-packaged-launcher-native"),binary=join(target,"debug/pi-agent-desktop");
  const configBytes=await readFile(configPath),config=JSON.parse(configBytes);checkPackagedConfig(config);
  const env={...process.env,TAURI_CONFIG:JSON.stringify(config),PI_AGENT_INDEPENDENT_DEV:"1",PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL_BUILD:"1",CARGO_TARGET_DIR:target};
  for(const key of ["TAURI_SIGNING_PRIVATE_KEY","TAURI_SIGNING_PRIVATE_KEY_PASSWORD","TAURI_UPDATER_PUBLIC_KEY","PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY","PI_DESKTOP_API_TOKEN","PI_DESKTOP_INSTANCE_ID","PI_INDEPENDENT_QUERY_PROBE","PI_INDEPENDENT_V2_PROBE","PI_INDEPENDENT_V2_SESSION_PROBE","PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE"])delete env[key];
  const graph=await compile(binary,env),proof=await nativeProbeFileEvidence(binary),linkage=inspectNativeLinkage(binary);
  await mkdir(destination,{mode:0o700});
  const staged=join(destination,"native-packaged-launcher");
  await copyFile(binary,staged,constants.COPYFILE_EXCL);await chmod(staged,0o600);
  if(!equal(proof,await nativeProbeFileEvidence(staged)))throw fail("copy");
  const manifest={schemaVersion:1,scope,source,candidateRun:run,platform:"linux",architecture:"x64",identifier:independentIdentifier,configSha256:digest(configBytes),capabilities:packagedCapabilities,graph,linkage,binary:proof,installerVerified:false,signedVerified:false,releaseStatus:"blocked"};
  await writeFile(join(destination,"manifest.json"),JSON.stringify(manifest,null,2)+"\n",{mode:0o600,flag:"wx"});
  console.log("Independent dedicated packaged launcher actual compiler artifact and linkage staged");
}
export async function verifyPackagedNative({directory,source,run,otherBinaries=[]}){
  const dir=resolve(directory),manifest=join(dir,"manifest.json"),binary=join(dir,"native-packaged-launcher");
  if(process.platform!=="linux"||process.arch!=="x64"||source?.status!=="clean"||await realpath(dir)!==dir||!equal((await readdir(dir)).sort(),["manifest.json","native-packaged-launcher"]))throw fail("layout");
  for(const file of [manifest,binary]){const m=await lstat(file);if(await realpath(file)!==file||!m.isFile()||m.nlink!==1||(m.mode&0o7111)!==0)throw fail("ordinary-artifact");}
  const info=await lstat(manifest);if(info.size<1||info.size>65536)throw fail("manifest-bound");
  const bytes=await readFile(manifest),m=JSON.parse(bytes),config=await readFile(configPath);
  checkPackagedConfig(JSON.parse(config));
  if(!equal(Object.keys(m).sort(),["schemaVersion","scope","source","candidateRun","platform","architecture","identifier","configSha256","capabilities","graph","linkage","binary","installerVerified","signedVerified","releaseStatus"].sort())||
    m.schemaVersion!==1||m.scope!==scope||!equal(m.source,source)||!sameCandidateRun(m.candidateRun,run)||m.platform!=="linux"||m.architecture!=="x64"||
    m.identifier!==independentIdentifier||m.configSha256!==digest(config)||!equal(m.capabilities,packagedCapabilities)||!graphValid(m.graph)||
    !equal(m.binary,await nativeProbeFileEvidence(binary))||otherBinaries.includes(m.binary.sha256)||!equal(m.linkage,inspectNativeLinkage(binary))||
    m.installerVerified!==false||m.signedVerified!==false||m.releaseStatus!=="blocked")throw fail("binding");
  return {...m,status:"verified-actual-packaged-launcher-byte-readback",manifestSha256:digest(bytes)};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  if(process.argv.length!==3||process.argv[2]!=="stage")throw fail("arguments");
  await stagePackagedNative();
}
