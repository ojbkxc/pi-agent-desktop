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
  assert.equal(data.status,"paused");
  assert.deepEqual(calls,[["lead-b",{type:"abort",preserveQueued:true}]]);
  assert.equal(JSON.parse(await readFile(join(dir,"runtime-control.json"),"utf8")).leadSessionId,"lead-b");
  const replay=await post({});assert.equal(replay.status,409);
  assert.equal(calls.length,1);
});
