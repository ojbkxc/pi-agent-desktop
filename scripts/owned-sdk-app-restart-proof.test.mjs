import assert from "node:assert/strict";
import test from "node:test";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdir,mkdtemp,realpath,rm,writeFile,appendFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {stream} from "../node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js";
import {createOwnedPromptTrap,fixturePrompt} from "./owned-sdk-loopback-fixture.mjs";
import {verifyOwnedPromptTranscript,verifyTrapCounts} from "./owned-sdk-app-prompt-proof.mjs";
import {verifyActualOwnedPromptRestart,verifyOwnedRestartRetained} from "./owned-sdk-app-restart-proof.mjs";
import {rehearsalEnvironment} from "./independent-standalone-probe.mjs";
import {prepareIndependentStorage} from "./independent-dev.mjs";

// Fresh isolated OS process serving the actual source route handlers. This
// focused regression is not a compiled Next candidate or a first app prompt.
// The synthetic assistant below comes from the actual pinned SDK loopback
// stream; the candidate runs both app processes through the compiled server.
const worker=`
import {createServer} from "node:http";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true,moduleCache:true});
const {GET:list}=await jiti.import("./app/api/sessions/route.ts");
const {GET:detail}=await jiti.import("./app/api/sessions/[id]/route.ts");
const {GET:context}=await jiti.import("./app/api/sessions/[id]/context/route.ts");
const {GET:state}=await jiti.import("./app/api/agent/[id]/route.ts");
const id="12345678-1234-4234-8234-123456789abc",token="b".repeat(64);
const server=createServer(async(req,res)=>{
 try{
  if(req.method!=="GET"||req.headers["x-pi-desktop-token"]!==token){res.writeHead(403);return res.end();}
  const url=new URL(req.url,"http://127.0.0.1:"+server.address().port);
  const request=new Request(url,{headers:req.headers});
  const params={params:Promise.resolve({id})};
  const result=url.pathname==="/api/sessions"?await list(request):
    url.pathname==="/api/sessions/"+id?await detail(request,params):
    url.pathname==="/api/sessions/"+id+"/context"?await context(request,params):
    url.pathname==="/api/agent/"+id?await state(request,params):null;
  if(!result){res.writeHead(404);return res.end();}
  res.writeHead(result.status,Object.fromEntries(result.headers));
  res.end(Buffer.from(await result.arrayBuffer()));
 }catch{res.writeHead(500);res.end();}
});
server.listen(0,"127.0.0.1",()=>console.log("OWNED_RESTART_ROUTE_PORT="+server.address().port));
`;
test("fresh real route process reads exact retained synthetic SDK history without recreating or replaying the prompt",{skip:process.platform!=="linux",timeout:75000},async t=>{
 const root=await mkdtemp(join(await realpath(tmpdir()),"pixh-owned-restart-source-"));t.after(()=>rm(root,{recursive:true,force:true}));
 const isolated=join(root,"profile"),env=rehearsalEnvironment(process.env,isolated);
 Object.assign(env,{PI_AGENT_INDEPENDENT_DEV:"1",PI_INDEPENDENT_STRICT_LOOPBACK:"1",PI_OFFLINE:"1",JITI_FS_CACHE:"false"});
 await prepareIndependentStorage(isolated,env);
 const trap=await createOwnedPromptTrap();let child,exited;
 try{
  trap.arm();
  const model={id:"plain",name:"Fixture",api:"openai-completions",provider:"synthetic",baseUrl:trap.url,reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:1024};
  let assistant;
  const user={role:"user",content:[{type:"text",text:fixturePrompt}],timestamp:1};
  for await(const event of stream(model,{messages:[user]},{apiKey:"synthetic-not-a-real-key",signal:AbortSignal.timeout(5000)}))if(event.type==="done")assistant=event.message;
  assert.ok(assistant);verifyTrapCounts(trap);
  const id="12345678-1234-4234-8234-123456789abc",cwd=join(isolated,"workspace"),sessions=join(env.PI_CODING_AGENT_DIR,"sessions"),dir=join(sessions,"fixture");
  await mkdir(cwd);await mkdir(dir);
  const timestamp="2026-01-01T00:00:00.000Z",sessionFile=join(dir,"fixture.jsonl");
  const rows=[{type:"session",version:3,id,cwd,timestamp},{type:"message",id:"1234abcd",parentId:null,timestamp,message:user},{type:"message",id:"5678abcd",parentId:"1234abcd",timestamp,message:assistant}];
  await writeFile(sessionFile,rows.map(row=>JSON.stringify(row)).join("\n")+"\n",{flag:"wx",mode:0o600});
  const settingsPath=join(env.PI_CODING_AGENT_DIR,"settings.json"),modelsPath=join(env.PI_CODING_AGENT_DIR,"models.json"),settings=Buffer.from("{}\n"),models=Buffer.from("{}\n");
  await writeFile(settingsPath,settings,{flag:"wx",mode:0o600});await writeFile(modelsPath,models,{flag:"wx",mode:0o600});
  const fixture={cwd,sessions,settingsPath,modelsPath,settings,models,promptCustody:{id,sessionFile,transcriptSha256:null}};
  fixture.promptCustody.transcriptSha256=await verifyOwnedPromptTranscript(fixture,{id,sessionFile});
  child=spawn(process.execPath,["--input-type=module","-e",worker],{cwd:process.cwd(),env,stdio:["ignore","pipe","pipe"]});
  exited=once(child,"exit");child.stderr.resume();
  let output="";
  const ready=new Promise((resolve,reject)=>{
   child.stdout.on("data",b=>{
    output+=b.toString();if(output.length>16384)return reject(Error("source route diagnostic bound"));
    const port=output.match(/(?:^|\n)OWNED_RESTART_ROUTE_PORT=(\d+)\n/);if(port)resolve(Number(port[1]));
   });
   child.once("error",reject);child.once("exit",()=>reject(Error("source route child exited before readiness")));
  });
  const port=await Promise.race([ready,delay(45000,null,{ref:false})]);assert.ok(port,"fresh source route child ready");
  const proof=await verifyActualOwnedPromptRestart(port,"b".repeat(64),fixture,trap);
  assert.equal(proof.status,"verified-real-owned-app-cold-readback");
  assert.equal(proof.transcriptSha256,fixture.promptCustody.transcriptSha256);
  assert.equal(proof.verifiedMessages,2);assert.equal(proof.noLiveWrapper,true);assert.equal(proof.noAdditionalProviderCalls,true);
  assert.equal(proof.productionExecutionAuthorized,false);
  await assert.rejects(verifyActualOwnedPromptRestart(port,"c".repeat(64),fixture,trap),/owned-restart-http/);
  // Changed retained bytes cannot be silently accepted as the same session.
  await appendFile(sessionFile,JSON.stringify({type:"thinking_level_change",id:"9999abcd",parentId:"5678abcd",timestamp,thinkingLevel:"off"})+"\n");
  await assert.rejects(verifyOwnedRestartRetained(fixture,trap),/retained-bytes/);
 }finally{
  if(child){
   child.kill("SIGTERM");
   if(!await Promise.race([exited.then(()=>true),delay(3000,false,{ref:false})])){child.kill("SIGKILL");await exited;}
  }
  try{verifyTrapCounts(trap);}finally{await trap.close();}
 }
});
