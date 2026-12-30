/** Narrow local diagnosis for combined WebView acceptance failures: run the
 * actual source session routes against an isolated physical SDK copy switched
 * to its real bundled entry. No Next build, native shell or actual user data.
 * Other already-installed package dependencies are linked for this test only,
 * so it is not an independently assembled application byte proof. */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp,mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink,writeFile } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { basename,join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { seedCombinedSession } from "./independent-combined-workbench.mjs";
import { rehearsalEnvironment } from "./independent-standalone-probe.mjs";
import { prepareIndependentStorage } from "./independent-dev.mjs";
import { switchSdkToBundle } from "./sdk-bundle.mjs";

const project=fileURLToPath(new URL("../",import.meta.url));
const id="independent-combined-workbench-fixture";
const safeSource=path=>!basename(path).startsWith(".")&&!/^(?:node_modules|auth\.json|credentials\.json)$/i.test(basename(path))&&!/\.test\.(?:mjs|ts|tsx|js)$/.test(path)&&!lstatSync(path).isSymbolicLink();
const worker=`
import {createJiti} from "jiti";
import {join} from "node:path";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true,moduleCache:false});
const sdk=await jiti.import("@earendil-works/pi-coding-agent");
const bundleMatches=sdk.getPackageDir()===join(process.cwd(),"node_modules/@earendil-works/pi-coding-agent");
const {GET:list}=await jiti.import("./app/api/sessions/route.ts");
const {GET:detail}=await jiti.import("./app/api/sessions/[id]/route.ts");
const id=${JSON.stringify(id)};
const summary=await list(new Request("http://localhost/api/sessions?summary=1"));
const sb=await summary.json();
const full=await list(new Request("http://localhost/api/sessions"));
const fb=await full.json();
const response=await detail(new Request("http://localhost/api/sessions/"+id+"?tail=50&wholeTurns=1"),{params:Promise.resolve({id})});
const db=await response.json();
console.log(JSON.stringify({bundleMatches,agentDirMatches:sdk.getAgentDir()===process.env.PI_CODING_AGENT_DIR,
  summaryStatus:summary.status,summaryFixture:sb.sessions?.length===1&&sb.sessions[0]?.id===id,
  fullStatus:full.status,fullFixture:fb.sessions?.length===1&&fb.sessions[0]?.id===id,
  titleMatches:fb.sessions?.[0]?.firstMessage==="combined-workbench-fixed-synthetic-session",
  noRunning:Array.isArray(fb.runningSessionIds)&&fb.runningSessionIds.length===0,
  detailStatus:response.status,detailSession:db.sessionId===id,entryIds:db.context?.entryIds,leaf:db.leafId}));
`;
test("actual bundled SDK package rewrite preserves fixed synthetic session summary/list/detail routes",{skip:process.platform!=="linux",timeout:45000},async t=>{
  const root=await mkdtemp(join(tmpdir(),"independent-overlay-session-routes-"));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const app=join(root,"project"),modules=await realpath(join(project,"node_modules"));
  await mkdir(join(app,"app/api"),{recursive:true});
  await mkdir(join(app,"node_modules/@earendil-works"),{recursive:true});
  // Copy only fixed source directories needed by this route. Never symlink
  // the route source or SDK itself: its resolution must originate here.
  for(const rel of ["lib","app/api/sessions","bin"]){
    await cp(join(project,rel),join(app,rel),{recursive:true,filter:safeSource});
  }
  for(const rel of ["package.json","tsconfig.json"])await cp(join(project,rel),join(app,rel));
  await mkdir(join(app,"src-tauri"));
  for(const name of ["tauri.conf.json","tauri.independent.dev.conf.json","pi-agent-desktop-package.json"])await cp(join(project,"src-tauri",name),join(app,"src-tauri",name));
  for(const entry of await readdir(modules,{withFileTypes:true})){
    if(entry.name==="@earendil-works"||entry.name.startsWith("."))continue;
    await symlink(join(modules,entry.name),join(app,"node_modules",entry.name));
  }
  for(const entry of await readdir(join(modules,"@earendil-works"),{withFileTypes:true})){
    if(entry.name==="pi-coding-agent")continue;
    await symlink(join(modules,"@earendil-works",entry.name),join(app,"node_modules/@earendil-works",entry.name));
  }
  const sdk=join(app,"node_modules/@earendil-works/pi-coding-agent");
  await mkdir(sdk);
  await cp(join(modules,"@earendil-works/pi-coding-agent/dist"),join(sdk,"dist"),{recursive:true,filter:safeSource});
  await cp(join(modules,"@earendil-works/pi-coding-agent/package.json"),join(sdk,"package.json"));
  switchSdkToBundle(sdk);
  assert.equal(JSON.parse(await readFile(join(sdk,"package.json"),"utf8")).main,"./dist/bundle/index.js");
  const profile=join(root,".pi-agent-independent-development"),env=rehearsalEnvironment(process.env,profile);
  env.PI_INDEPENDENT_STRICT_LOOPBACK="1";env.JITI_FS_CACHE="false";
  await prepareIndependentStorage(profile,env);
  await seedCombinedSession(env.PI_CODING_AGENT_DIR);
  const dir=join(env.PI_CODING_AGENT_DIR,"sessions","combined-workbench-fixture");
  const fixture=join(dir,(await readdir(dir))[0]),before=await readFile(fixture);
  const entrypoint=join(app,"synthetic-route-diagnostic.mjs");
  await writeFile(entrypoint,worker,{flag:"wx",mode:0o600});
  const result=spawnSync(process.execPath,[entrypoint],{cwd:app,env,encoding:"utf8",timeout:30000,killSignal:"SIGKILL",maxBuffer:1024*1024});
  // Do not emit raw route body, process environment, token or absolute paths.
  assert.equal(result.status,0,"isolated bundled SDK route worker must exit cleanly");
  const lines=result.stdout.trim().split("\n");assert.equal(lines.length,1,"worker emits only one bounded fixed diagnostic");
  assert.deepEqual(JSON.parse(lines[0]),{bundleMatches:true,agentDirMatches:true,summaryStatus:200,summaryFixture:true,fullStatus:200,fullFixture:true,titleMatches:true,noRunning:true,
    detailStatus:200,detailSession:true,entryIds:["combined-user","combined-assistant"],leaf:"combined-assistant"});
  assert.deepEqual(await readFile(fixture),before,"actual read-only session routes must not rewrite the fixture");
});
