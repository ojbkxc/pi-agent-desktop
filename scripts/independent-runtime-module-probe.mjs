/** Fixed offline import probe against the exact verified private execution copy.
 * No provider/client constructors, prompts, worker execution or model calls. */
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { rehearsalEnvironment } from "./independent-standalone-probe.mjs";
import { prepareIndependentStorage } from "./independent-dev.mjs";

export const runtimeModuleChecks=["sdk-bundle-import","jiti-import","quickjs-wasi-import-and-wasm-header","koffi-native-addon-import","bedrock-dynamic-import","bedrock-four-local-dependency-resolutions"];
const marker="INDEPENDENT_RUNTIME_MODULES_V1";
const phasePrefix="INDEPENDENT_RUNTIME_MODULE_STAGE:";
export const runtimeModuleProbeSource=`
import {readFileSync,realpathSync} from "node:fs";
import {join,sep} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {createRequire} from "node:module";
const root=realpathSync(join(process.cwd(),"node_modules"));
const local=path=>{const actual=realpathSync(path);if(!actual.startsWith(root+sep)||actual!==path)throw Error("non-local module");return actual;};
const imported=async(name,exportName)=>{
  const entry=local(fileURLToPath(import.meta.resolve(name)));
  const module=await import(pathToFileURL(entry).href);
  if(typeof module[exportName]!=="function")throw Error("missing module export");
  return entry;
};
console.log("${phasePrefix}sdk-bundle-import");
const sdk=await imported("@earendil-works/pi-coding-agent","getAgentDir");
if(sdk!==join(root,"@earendil-works/pi-coding-agent/dist/bundle/index.js"))throw Error("SDK bundle not selected");
console.log("${phasePrefix}jiti-import");
await imported("jiti","createJiti");
console.log("${phasePrefix}quickjs-wasi-import-and-wasm-header");
await imported("quickjs-wasi","QuickJS");
const wasm=readFileSync(local(join(root,"quickjs-wasi/quickjs.wasm")));
if(wasm.length<8||wasm.subarray(0,8).toString("hex")!=="0061736d01000000")throw Error("invalid wasm header");
console.log("${phasePrefix}koffi-native-addon-import");
await imported("koffi","load");
const bedrock=local(join(root,"@earendil-works/pi-ai/dist/api/bedrock-converse-stream.js"));
console.log("${phasePrefix}bedrock-four-local-dependency-resolutions");
const resolveBedrock=createRequire(bedrock);
for(const name of ["@aws-sdk/client-bedrock-runtime","@smithy/node-http-handler","http-proxy-agent","https-proxy-agent"])local(resolveBedrock.resolve(name));
console.log("${phasePrefix}bedrock-dynamic-import");
const module=await import(pathToFileURL(bedrock).href);
if(typeof module.stream!=="function"||typeof module.streamSimple!=="function")throw Error("Bedrock exports absent");
console.log("${marker}");
`;
export async function verifyOverlayDynamicModules({runtime,nodePath,isolated,overlayLayoutSha256}){
  if(!/^[a-f0-9]{64}$/.test(overlayLayoutSha256))throw Error("development-assembly-runtime-module-overlay-proof");
  const env=rehearsalEnvironment(process.env,isolated);
  env.PI_INDEPENDENT_STRICT_LOOPBACK="1";
  await prepareIndependentStorage(isolated,env);
  const child=spawn(nodePath,["--input-type=module","--eval",runtimeModuleProbeSource],{cwd:runtime,env,detached:true,stdio:["ignore","pipe","pipe"]});
  let tail="",markers=0,overflow=false;const phases=[];
  const done=new Promise(resolve=>{
    child.once("error",()=>resolve(null));
    child.once("close",(code,signal)=>resolve({code,signal}));
  });
  child.stdout.on("data",value=>{
    tail+=value.toString("utf8");
    if(tail.length>65536){overflow=true;tail="";return;}
    const lines=tail.split("\n");tail=lines.pop();markers+=lines.filter(line=>line.trim()===marker).length;
    for(const line of lines)if(line.startsWith(phasePrefix)&&runtimeModuleChecks.includes(line.slice(phasePrefix.length)))phases.push(line.slice(phasePrefix.length));
  });
  child.stderr.resume();
  const alive=()=>{if(!child.pid)return false;try{process.kill(-child.pid,0);return true;}catch(e){if(e.code==="ESRCH")return false;throw e;}};
  try{
    const result=await Promise.race([done,delay(45000,null,{ref:false})]);
    if(result?.code!==0||result.signal!==null||markers!==1||overflow||phases.length!==runtimeModuleChecks.length||new Set(phases).size!==runtimeModuleChecks.length){
      console.error(JSON.stringify({phase:"runtime-module-import",lastEnteredCheck:phases.at(-1)??"startup",observedChecks:phases.length}));
      throw Error("development-assembly-runtime-module-load-failed");
    }
    for(let i=0;i<40&&alive();i++)await delay(50);
    if(alive())throw Error("development-assembly-runtime-module-group-live");
    return {schemaVersion:1,status:"verified-actual-local-runtime-module-imports",overlayLayoutSha256,checks:runtimeModuleChecks,
      providerCalls:false,modelCalls:false,wasmExecution:false,cleanExit:true,payloadVerified:false,releaseStatus:"blocked"};
  }finally{
    if(alive())try{process.kill(-child.pid,"SIGKILL");}catch(e){if(e.code!=="ESRCH")throw e;}
    await Promise.race([done,delay(5000,null,{ref:false})]);
    for(let i=0;i<40&&alive();i++)await delay(50);
    if(alive())throw Error("development-assembly-runtime-module-group-live");
  }
}
