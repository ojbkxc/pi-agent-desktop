/** Independent CI's explicit partition of the existing, unchanged serial
 * test:e2e chain. Real browser scripts still execute verbatim under Node. */
import { readFileSync,lstatSync,realpathSync,existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath,pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { performance } from "node:perf_hooks";

const root=realpathSync(fileURLToPath(new URL("../",import.meta.url)));
const manifestPath=joinRoot("scripts/independent-e2e-shards.json");
const ids=["production","fixture-a","fixture-b"];
const pathPattern=/^e2e\/[a-z0-9][a-z0-9-]*\.mjs$/;
const nextMarkers=/\bE2E_SERVER_MODE\b|\bE2E_SERVER_DIR\b|\bTITLE_FEEDBACK_RESOURCES\b|next\/dist\/bin\/next|\.next(?:[/'"\s]|-independent-dev|-desktop)|node:child_process/;
const nextProducer=/\bE2E_SERVER_MODE\b/;
const nextCli=/next\/dist\/bin\/next/;
function joinRoot(path){return resolve(root,path);}
function readProjectSpec(path){
  if(!pathPattern.test(path))throw new Error("invalid E2E script path");
  // Include ordinary local executable helpers when checking for direct Next
  // startup/build markers; these scripts may delegate into e2e/*.mjs.
  const queue=[joinRoot(path)],seen=new Set(),sources=[];
  const e2eRoot=joinRoot("e2e")+sep;
  while(queue.length){
    const file=queue.pop();
    if(seen.has(file))continue;
    if(!file.startsWith(e2eRoot)||realpathSync(file)!==file||!lstatSync(file).isFile())throw new Error("redirected or non-ordinary E2E script/helper");
    seen.add(file);
    if(seen.size>100)throw new Error("E2E helper closure too large");
    const text=readFileSync(file,"utf8");
    sources.push(text);
    for(const match of text.matchAll(/from\s+["'](\.\.?\/[^"']+\.mjs)["']/g)){
      const helper=resolve(dirname(file),match[1]);
      if(helper.startsWith(e2eRoot))queue.push(helper);
    }
  }
  return sources.join("\n");
}
function exact(obj,keys){return obj&&typeof obj==="object"&&!Array.isArray(obj)&&isDeepStrictEqual(Object.keys(obj).sort(),keys);}
export function parseSerialChain(script){
  if(typeof script!=="string"||!script.trim())throw new Error("missing serial test:e2e chain");
  const paths=script.split("&&").map(command=>{
    const match=/^node\s+(e2e\/[a-z0-9][a-z0-9-]*\.mjs)$/.exec(command.trim());
    if(!match)throw new Error("unsupported serial E2E command; review explicit shard assignment");
    return match[1];
  });
  if(new Set(paths).size!==paths.length)throw new Error("duplicate script in serial test:e2e");
  return paths;
}
export function verifyE2ePartition({serial,manifest,readSpec=readProjectSpec}){
  const original=parseSerialChain(serial);
  if(!exact(manifest,["schemaVersion","shards"])||manifest.schemaVersion!==1||!Array.isArray(manifest.shards)||manifest.shards.length!==ids.length||
    !isDeepStrictEqual(manifest.shards.map(shard=>shard?.id),ids))throw new Error("invalid independent E2E shard manifest");
  const seen=new Set();
  for(const shard of manifest.shards){
    if(!exact(shard,["id","requiresNextBuild","scripts"])||shard.requiresNextBuild!==(shard.id==="production")||!Array.isArray(shard.scripts)||!shard.scripts.length)throw new Error("invalid shard definition");
    let previous=-1;
    for(const path of shard.scripts){
      const index=original.indexOf(path);
      if(!pathPattern.test(path)||index===-1||seen.has(path)||index<=previous)throw new Error("foreign, duplicate or reordered E2E command in shard");
      previous=index;seen.add(path);
      const source=readSpec(path);
      if(typeof source!=="string"||!source.length||!(/\bchromium\b/.test(source)&&/from\s*["']playwright["']/.test(source)))throw new Error(`E2E script must exercise real Playwright Chromium: ${path}`);
      if(shard.requiresNextBuild){
        if(!nextProducer.test(source)||!nextCli.test(source))throw new Error(`production E2E needs explicit Next server startup: ${path}`);
      }else if(nextMarkers.test(source)){
        // A new server/child process marker demands an explicit review instead
        // of silently giving an unbuilt fixture shard a real Next consumer.
        throw new Error(`fixture E2E has a server/build marker; review classification: ${path}`);
      }
    }
  }
  if(seen.size!==original.length)throw new Error("serial E2E command omitted from independent shards");
  return {total:original.length,shards:manifest.shards};
}
export function loadE2ePlan(){
  const serial=JSON.parse(readFileSync(joinRoot("package.json"),"utf8")).scripts?.["test:e2e"];
  const manifest=JSON.parse(readFileSync(manifestPath,"utf8"));
  return verifyE2ePartition({serial,manifest});
}
export function assertShardEnvironment(shard,env,hasBuild=()=>existsSync(joinRoot(".next-independent-dev/BUILD_ID"))){
  if(env.PI_AGENT_INDEPENDENT_DEV!=="1"||env.PI_WEB_TELEMETRY!=="0"||env.NEXT_TELEMETRY_DISABLED!=="1"||env.PI_WEB_DISABLE_TUNNEL!=="1"||env.PI_WEB_DESKTOP_BUILD==="1")throw new Error("independent E2E isolation markers required");
  if(env.E2E_SERVER_DIR||env.TITLE_FEEDBACK_RESOURCES)throw new Error("packaged server overrides forbidden for independent E2E");
  if(shard.requiresNextBuild){
    if(env.E2E_SERVER_MODE!=="start"||!hasBuild())throw new Error("production shard requires actual independent Next build and start mode");
  }else if(env.E2E_SERVER_MODE)throw new Error("fixture shards must not receive a Next server mode");
}
export function executeShard({shard,env=process.env,execute=(script)=>spawnSync(process.execPath,[script],{cwd:root,env,stdio:"inherit",shell:false}),report=console.log,clock=()=>performance.now()}){
  let passed=0;
  for(const script of shard.scripts){
    // Keep the legacy && semantics within each shard. Another matrix job still
    // completes because fail-fast=false; a failing child never yields success.
    const start=clock();
    report(JSON.stringify({scope:"independent-e2e-shard",shard:shard.id,script,status:"started"}));
    const result=execute(script);
    const ok=result?.status===0&&!result.signal&&!result.error;
    report(JSON.stringify({scope:"independent-e2e-shard",shard:shard.id,script,status:ok?"passed":"failed",durationMs:Math.max(0,Math.round(clock()-start)),exitCode:Number.isInteger(result?.status)?result.status:null}));
    if(!ok)return {ok:false,passed,total:shard.scripts.length,failedScript:script,exitCode:Number.isInteger(result?.status)&&result.status>0?result.status:1};
    passed++;
  }
  return {ok:true,passed,total:shard.scripts.length,exitCode:0};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    if(process.argv.length!==3)throw new Error("use --list or one independent E2E shard ID");
    const plan=loadE2ePlan(),requested=process.argv[2];
    if(requested==="--list")console.log(JSON.stringify(plan,null,2));
    else{
      const shard=plan.shards.find(x=>x.id===requested);
      if(!shard)throw new Error("unrecognized independent E2E shard");
      assertShardEnvironment(shard,process.env);
      const result=executeShard({shard});
      console.log(JSON.stringify({scope:"independent-e2e-shard",shard:shard.id,...result}));
      process.exitCode=result.exitCode;
    }
  }catch(error){console.error(error.message);process.exitCode=1;}
}
