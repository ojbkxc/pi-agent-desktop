import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true,interopDefault:true});
const {resolveScheduledSessionScope,canContinueScheduledSession,withScheduledSessionEffect}=await jiti.import("./scheduledSessionScope.ts");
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

test("same-name team recreation and exact member replacement invalidate previously captured scheduled scope",async t=>{
  const root=await setup(t),dir=join(root,"team");await mkdir(dir);
  const config={name:"team",leadSessionId:"lead",createdAt:1,members:[{name:"team-lead",agentId:"lead",sessionId:"lead"},{name:"worker",agentId:"old-worker",sessionId:"member"}]};
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  const lead=await resolveScheduledSessionScope("lead"),member=await resolveScheduledSessionScope("member");
  assert.equal(lead.kind,"team");assert.equal(member.kind,"team");
  assert.equal(await canContinueScheduledSession("lead",lead),true);
  assert.equal(await canContinueScheduledSession("member",member),true);
  await writeFile(join(dir,"config.json"),JSON.stringify({...config,members:[config.members[0],{...config.members[1],agentId:"new-worker"}]}));
  assert.equal(await canContinueScheduledSession("member",member),false);
  await rm(dir,{recursive:true,force:true});await mkdir(dir);
  await writeFile(join(dir,"config.json"),JSON.stringify({...config,createdAt:2}));
  assert.equal(await canContinueScheduledSession("lead",lead),false);
});

test("unbound legacy lead cannot silently authorize an ordinary automatic prompt",async t=>{
  const root=await setup(t),dir=join(root,"unbound");await mkdir(dir);
  await writeFile(join(dir,"config.json"),JSON.stringify({name:"unbound",createdAt:1,leadSessionId:"unknown-session",members:[{name:"team-lead",agentId:"unresolved"}]}));
  assert.deepEqual(await resolveScheduledSessionScope("actual-fixture-lead"),{kind:"unknown"});
  let sends=0;const session={isAlive:()=>true,isRunning:()=>false,send:async()=>{sends++;}};
  const result=await deliverScheduledSessionPrompt("actual-fixture-lead","must not run",{getSession:()=>session,resolvePath:async()=>null,openSession:async()=>session});
  assert.equal(result.ok,false);assert.equal(result.blocked,true);assert.equal(sends,0);
});

test("scheduled scope pins runtime epoch; pause and reopen cannot revive a pre-pause decision",async t=>{
  const root=await setup(t),dir=join(root,"epoch");await mkdir(dir);
  const config={name:"epoch",createdAt:1,leadSessionId:"lead",members:[{name:"team-lead",agentId:"lead",sessionId:"lead"}]};
  const inc=createHash("sha256").update(JSON.stringify(["epoch","lead",1])).digest("hex");
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  await writeFile(join(dir,"plan.json"),JSON.stringify({planId:"p",incarnationId:inc,sessionId:"lead",members:[],revision:1}));
  const record={schemaVersion:1,teamName:"epoch",leadSessionId:"lead",incarnationId:inc,revision:1,epoch:1,status:"running",ownerId:"session:lead",updatedAt:1};
  await writeFile(join(dir,"runtime-control.json"),JSON.stringify(record));
  const scope=await resolveScheduledSessionScope("lead");assert.equal(scope.kind,"team");
  await writeFile(join(dir,"runtime-control.json"),JSON.stringify({...record,revision:3,epoch:3}));
  assert.equal(await canContinueScheduledSession("lead",scope),false);
});

test("live outage adapter will not send to a replaced registry wrapper",async t=>{
  await setup(t);
  const {createLiveOutageDeps}=await jiti.import("../outage/live.ts");
  const previous=globalThis.__piSessions,calls=[];
  const old={isAlive:()=>true,isRunning:()=>false,send:async()=>{calls.push("old")}};
  const replacement={isAlive:()=>true,isRunning:()=>false,send:async()=>{calls.push("replacement")}};
  globalThis.__piSessions=new Map([["ordinary",old]]);
  t.after(()=>{globalThis.__piSessions=previous;});
  const captured=createLiveOutageDeps().getSession("ordinary");assert.ok(captured);
  globalThis.__piSessions.set("ordinary",replacement);
  await assert.rejects(captured.send({type:"prompt",message:"fixture outdated"}),error=>error.name==="ScheduledExecutionBlocked");
  assert.deepEqual(calls,[]);
});

test("verified legacy no-plan running record keeps its fallback id but is pinned to current config identity",async t=>{
 const root=await setup(t),dir=join(root,"legacy");await mkdir(dir);
 const config={name:"legacy",createdAt:1,leadSessionId:"lead",members:[{name:"team-lead",agentId:"lead",sessionId:"lead"}]};
 await writeFile(join(dir,"config.json"),JSON.stringify(config));
 await writeFile(join(dir,"runtime-control.json"),JSON.stringify({schemaVersion:1,teamName:"legacy",leadSessionId:"lead",incarnationId:"legacy",revision:2,epoch:1,status:"running",ownerId:"session:lead",updatedAt:1}));
 const scope=await resolveScheduledSessionScope("lead");assert.equal(scope.kind,"team");
 assert.equal(await canContinueScheduledSession("lead",scope),true);
 await writeFile(join(dir,"config.json"),JSON.stringify({...config,createdAt:2}));
 assert.equal(await canContinueScheduledSession("lead",scope),false);
});

test("recreated same-name team between fresh inventory and actual execution gate cannot admit old effect",async t=>{
  const root=await setup(t),dir=join(root,"race");await mkdir(dir);
  const config={name:"race",createdAt:1,leadSessionId:"lead",members:[{name:"team-lead",agentId:"lead",sessionId:"lead"}]};
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  const scope=await resolveScheduledSessionScope("lead");assert.equal(scope.kind,"team");
  const fs=await import("node:fs/promises");
  const {createRequire,syncBuiltinESMExports}=await import("node:module");
  const fsObject=createRequire(import.meta.url)("node:fs/promises"),original=fsObject.lstat;
  let accesses=0,replaced=false;
  fsObject.lstat=async function(path,...args){
    if(path===dir&&++accesses===3){
      await fs.rename(dir,join(root,".old-race"));await mkdir(dir);
      await writeFile(join(dir,"config.json"),JSON.stringify({...config,createdAt:2}));
      replaced=true;
    }
    return original.call(this,path,...args);
  };
  syncBuiltinESMExports();
  try{
    const isolated=createJiti(import.meta.url,{tsconfigPaths:true,interopDefault:true,moduleCache:false,fsCache:false});
    const freshGate=await isolated.import("./scheduledSessionScope.ts");
    const allowed=await freshGate.canContinueScheduledSession("lead",scope);
    assert.equal(replaced,true,"replacement must happen at the gate boundary");assert.equal(allowed,false);
  }
  finally{fsObject.lstat=original;syncBuiltinESMExports();}
  // The new team itself is legitimate; the old decision is not.
  const fresh=await resolveScheduledSessionScope("lead");assert.equal(fresh.kind,"team");assert.notEqual(fresh.incarnationId,scope.incarnationId);
  assert.equal((await teamExecutionDecision("race","auto-prompt",{sessionId:"lead"})).allowed,true);
  assert.equal((await teamExecutionDecision("race","auto-prompt",{sessionId:"lead"},undefined,scope)).allowed,false);
  assert.equal(await canContinueScheduledSession("lead",fresh),true);
  let effects=0;
  await assert.rejects(withScheduledSessionEffect("lead",scope,()=>{effects++;}),{name:"ScheduledExecutionBlocked"});
  assert.equal(effects,0);
});

test("ordinary Goal invalidated while resolving session never opens or sends",async t=>{
  await setup(t);let current=true,opens=0,sends=0;
  const session={isAlive:()=>true,isRunning:()=>false,send:async()=>{sends++;}};
  const result=await deliverScheduledSessionPrompt("ordinary","old objective",{
    getSession:()=>undefined,resolvePath:async()=>{current=false;return "fixture-path";},
    openSession:async()=>{opens++;return session;},
  },()=>current);
  assert.equal(result.ok,false);assert.equal(result.blocked,true);assert.equal(opens,0);assert.equal(sends,0);
});
