import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true,interopDefault:true});
const {resolveScheduledSessionScope,canContinueScheduledSession}=await jiti.import("./scheduledSessionScope.ts");
const {deliverScheduledSessionPrompt,defaultDeliver}=await jiti.import("../agent-teams-unattended-runtime.ts");
const {teamExecutionDecision}=await jiti.import("./teamExecutionGate.ts");
async function setup(t){
 const root=await mkdtemp(join(tmpdir(),"scheduled-scope-")),previous=process.env.PI_TEAM_DIR;process.env.PI_TEAM_DIR=root;
 t.after(async()=>{if(previous===undefined)delete process.env.PI_TEAM_DIR;else process.env.PI_TEAM_DIR=previous;await rm(root,{recursive:true,force:true});});
 return root;
}
test("ordinary Goal adapter still sends once to an exact live session, omitted team scope is not a bypass",async t=>{
 await setup(t);
 const calls=[];const session={isAlive:()=>true,isRunning:()=>false,send:async command=>calls.push(command)};
 const deps={getSession:()=>session,resolvePath:async()=>{throw Error("No reopen expected")},openSession:async()=>{throw Error("No reopen expected")}};
 assert.deepEqual(await resolveScheduledSessionScope("plain-session"),{kind:"ordinary"});
 assert.equal((await deliverScheduledSessionPrompt("plain-session","continue",deps)).ok,true);
 assert.deepEqual(calls,[{type:"prompt",message:"continue"}]);
 assert.equal((await defaultDeliver("plain-session","bad")).ok,false);
});
test("paused lead/member and corrupted membership cannot be misclassified as ordinary",async t=>{
 const root=await setup(t),dir=join(root,"team");await mkdir(dir);
 const config={name:"team",leadSessionId:"lead",createdAt:1,members:[{name:"team-lead",agentId:"lead",sessionId:"lead"},{name:"worker",agentId:"worker",sessionId:"member"}]};
 const inc=createHash("sha256").update(JSON.stringify(["team","lead",1])).digest("hex");
 await writeFile(join(dir,"config.json"),JSON.stringify(config));
 await writeFile(join(dir,"plan.json"),JSON.stringify({planId:"p",incarnationId:inc,sessionId:"lead",members:[]}));
 await writeFile(join(dir,"runtime-control.json"),JSON.stringify({schemaVersion:1,teamName:"team",leadSessionId:"lead",incarnationId:inc,revision:2,epoch:1,status:"paused",ownerId:"session:lead",updatedAt:1}));
 let calls=0;const session={isAlive:()=>true,isRunning:()=>false,send:async()=>{calls++;}};
 const deps={getSession:()=>session,resolvePath:async()=>null,openSession:async()=>session};
 for(const id of ["lead","member"]){
  const scope=await resolveScheduledSessionScope(id);assert.equal(scope.kind,"team");
  assert.equal(await canContinueScheduledSession(id,scope),false);
  assert.equal((await deliverScheduledSessionPrompt(id,"do not wake",deps)).ok,false);
 }
 assert.equal(calls,0);
 await writeFile(join(dir,"config.json"),"{damaged");
 assert.equal((await resolveScheduledSessionScope("plain")).kind,"unknown");
 assert.equal((await deliverScheduledSessionPrompt("plain","do not wake",deps)).ok,false);
 assert.equal(calls,0);
});
test("removed team and wrong lead/member cannot enter a never-controlled team",async t=>{
 const root=await setup(t);
 assert.equal((await teamExecutionDecision("deleted","revive",{name:"worker",sessionId:"old"})).allowed,false);
 const dir=join(root,"team");await mkdir(dir);
 await writeFile(join(dir,"config.json"),JSON.stringify({name:"team",leadSessionId:"actual",createdAt:1,members:[{name:"worker",sessionId:"new"}]}));
 assert.equal((await teamExecutionDecision("team","auto-prompt",{sessionId:"wrong"})).allowed,false);
 assert.equal((await teamExecutionDecision("team","revive",{name:"worker",sessionId:"old"})).allowed,false);
 assert.equal((await teamExecutionDecision("team","revive",{name:"worker",sessionId:"new"})).allowed,true);
});
