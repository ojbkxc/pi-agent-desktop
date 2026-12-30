import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp,mkdir,rm,writeFile,readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const route=await jiti.import("./route.ts");
test("HTTP scoped pause only stops requested team's lead; stale revision and ABA never stop unrelated chat",async t=>{
  const root=await mkdtemp(join(tmpdir(),"team-pause-http-"));
  const oldDir=process.env.PI_TEAM_DIR,oldSessions=globalThis.__piSessions;
  process.env.PI_TEAM_DIR=root;
  const dir=join(root,"team-b");await mkdir(dir);
  const config={name:"team-b",createdAt:1,leadSessionId:"lead-b",leadAgentId:"leader",members:[{agentId:"leader",name:"team-lead",sessionId:"lead-b",cwd:root,joinedAt:1}]};
  const identity={leadSessionId:config.leadSessionId,incarnationId:createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex")};
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  await writeFile(join(dir,"plan.json"),JSON.stringify({planId:"p1",...identity,sessionId:"lead-b",state:"running",createdAt:1,members:[],tasks:[]}));
  await writeFile(join(dir,"lifecycle.json"),JSON.stringify({version:1,members:{}}));
  const calls=[];let running=true;
  globalThis.__piSessions=new Map([
    ["chat-a",{isAlive:()=>true,isRunning:()=>true,send:async command=>calls.push(["chat-a",command])}],
    ["lead-b",{isAlive:()=>true,isRunning:()=>running,send:async command=>{calls.push(["lead-b",command]);running=false;}}],
  ]);
  t.after(async()=>{if(oldDir===undefined)delete process.env.PI_TEAM_DIR;else process.env.PI_TEAM_DIR=oldDir;globalThis.__piSessions=oldSessions;await rm(root,{recursive:true,force:true});});
  const post=body=>route.POST(new Request("http://localhost/api/teams/team-b/runtime-control",{method:"POST",headers:{"content-type":"application/json",host:"localhost"},body:JSON.stringify({action:"pause",abortLead:true,expectedRevision:1,...identity,...body})}),{params:Promise.resolve({team:"team-b"})});
  const wrong=await post({leadSessionId:"chat-a"});assert.equal(wrong.status,409);
  const stale=await post({expectedRevision:2});assert.equal(stale.status,409);
  assert.deepEqual(calls,[]);
  const correct=await post({});const data=await correct.json();assert.equal(correct.status,200,JSON.stringify(data));
  assert.equal(data.status,"paused");assert.equal(data.revision,3);
  assert.deepEqual(calls,[["lead-b",{type:"abort",preserveQueued:true}]]);
  assert.equal(JSON.parse(await readFile(join(dir,"runtime-control.json"),"utf8")).leadSessionId,"lead-b");
  const replay=await post({});assert.equal(replay.status,409);
  const resume=(body)=>post({action:"resume",abortLead:false,requestId:"resume-exact",expectedRevision:3,...body});
  assert.equal((await resume({expectedRevision:1})).status,409);
  assert.equal((await resume({leadSessionId:"chat-a"})).status,409);
  const restored=await resume({});const restoredView=await restored.json();
  assert.equal(restored.status,200,JSON.stringify(restoredView));assert.equal(restoredView.revision,4);
  assert.equal(restoredView.resumeRequestId,"resume-exact");
  assert.equal(restoredView.status,"running");
  assert.equal((await resume({})).status,409);
  assert.equal(calls.length,1);
});

const engine=await jiti.import("@/lib/team-engine/index.ts");
async function resumeWorkerFixture(t,{foreign=false}={}){
  const root=await mkdtemp(join(tmpdir(),"team-resume-http-"));
  const oldDir=process.env.PI_TEAM_DIR,oldPersist=process.env.PI_TEAM_PERSIST_LIFECYCLE,oldTTL=process.env.PI_TEAM_IDLE_TTL_MS;
  const oldSessions=globalThis.__piSessions,oldHost=engine.getInjectedHost();
  process.env.PI_TEAM_DIR=root;process.env.PI_TEAM_PERSIST_LIFECYCLE="1";process.env.PI_TEAM_IDLE_TTL_MS="0";
  const team="resume-team",dir=join(root,team);await mkdir(dir);
  engine.dropLifecycle(team);
  const config={name:team,createdAt:1,leadSessionId:"lead",leadAgentId:"lead-id",members:[
    {agentId:"lead-id",name:"team-lead",sessionId:"lead",cwd:root,joinedAt:1},
    {agentId:"worker-id",name:"worker",sessionId:"worker-session",cwd:root,joinedAt:1}
  ]};
  const identity={leadSessionId:"lead",incarnationId:createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex")};
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  await writeFile(join(dir,"plan.json"),JSON.stringify({planId:"p1",...identity,sessionId:"lead",state:"running",createdAt:1,members:[],tasks:[]}));
  await writeFile(join(dir,"lifecycle.json"),JSON.stringify({version:1,members:{worker:{name:"worker",status:"parked",sessionId:"worker-session",generation:4,updatedAt:1}}}));
  await writeFile(join(dir,"runtime-control.json"),JSON.stringify({schemaVersion:1,teamName:team,...identity,revision:2,epoch:1,status:"paused",ownerId:"session:lead",updatedAt:1,pausedAt:1}));
  const calls=[],live=new Map();
  globalThis.__piSessions=new Map();
  engine.setInjectedHost({
    kind:"subagent",async start(){throw Error("unexpected fresh worker");},
    async revive(request){calls.push(request);
      const id=foreign?"foreign-session":request.sessionId;
      const handle={sessionId:id,status:"running",teamName:team,agentName:"worker"};
      live.set(id,handle);
      globalThis.__piSessions.set(id,{isAlive:()=>true,isRunning:()=>false});
      return handle;
    },
    async get(id){return live.get(id)??null;},
    async stop(){throw Error("unexpected stop");},async wake(){throw Error("unexpected wake");},
    async steer(){throw Error("unexpected steer");},onFinish(){return ()=>{};}
  });
  t.after(async()=>{engine.dropLifecycle(team);engine.dropBus(team);engine.setInjectedHost(oldHost);globalThis.__piSessions=oldSessions;
    for(const [key,value] of [["PI_TEAM_DIR",oldDir],["PI_TEAM_PERSIST_LIFECYCLE",oldPersist],["PI_TEAM_IDLE_TTL_MS",oldTTL]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await rm(root,{recursive:true,force:true});
  });
  const post=body=>route.POST(new Request("http://localhost/api/teams/resume-team/runtime-control",{method:"POST",headers:{"content-type":"application/json",host:"localhost"},body:JSON.stringify({action:"resume",expectedRevision:2,requestId:"one",...identity,...body})}),{params:Promise.resolve({team})});
  return {post,calls,dir};
}

test("actual HTTP scoped resume uses the durable exact worker lifecycle, stale requests never revive",async t=>{
  const {post,calls}=await resumeWorkerFixture(t);
  assert.equal((await post({expectedRevision:1})).status,409);assert.equal(calls.length,0);
  const response=await post({});const body=await response.json();
  assert.equal(response.status,200,JSON.stringify(body));assert.equal(body.status,"running",JSON.stringify(body));assert.equal(body.resumeRequestId,"one");
  assert.equal(calls.length,1);
  assert.equal(calls[0].sessionId,"worker-session");
  assert.equal((await post({})).status,409);assert.equal(calls.length,1);
});

test("actual HTTP scoped resume never repeats an ambiguous foreign worker receipt",async t=>{
  const {post,calls,dir}=await resumeWorkerFixture(t,{foreign:true});
  const response=await post({});const body=await response.json();
  assert.equal(response.status,200,JSON.stringify(body));assert.equal(body.status,"partial");assert.equal(body.partialOperation,"resume");
  assert.equal(calls.length,1);
  const lifePath=join(dir,"lifecycle.json"),runtimePath=join(dir,"runtime-control.json");
  const beforeLife=await readFile(lifePath,"utf8"),beforeRuntime=await readFile(runtimePath,"utf8");
  const disk=JSON.parse(beforeLife);
  assert.ok(disk.members.worker.scopedReviveIntent);
  assert.equal(body.resumeBlocked,true);
  // A new request against the current revision is not a fresh permission
  // to revive. The unknown durable admission keeps the original partial
  // result blocked; neither evidence file may be advanced or overwritten.
  const retry=await post({requestId:"two",expectedRevision:body.revision});const next=await retry.json();
  assert.equal(retry.status,409,JSON.stringify(next));
  assert.match(next.error,/启动或复活结果尚未确认/);
  assert.equal(await readFile(lifePath,"utf8"),beforeLife);
  assert.equal(await readFile(runtimePath,"utf8"),beforeRuntime);
  const resolved=await route.GET(new Request("http://localhost/api/teams/resume-team/runtime-control"),{params:Promise.resolve({team:"resume-team"})});
  assert.equal(resolved.status,200);
  const current=await resolved.json();
  assert.equal(current.status,"partial");
  assert.equal(current.partialOperation,"resume");
  assert.equal(current.resumeBlocked,true);
  assert.equal(current.revision,body.revision);
  assert.equal(current.resumeRequestId,body.resumeRequestId);
  assert.equal(calls.length,1);
});
