import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,writeFile,rm,readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true,interopDefault:true});
const {teamExecutionDecision,withTeamResumePermit}=await jiti.import("./teamExecutionGate.ts");
const {TeamLifecycle}=await jiti.import("./teamLifecycle.ts");
const {TeamBus}=await jiti.import("./teamBus.ts");
const {collectUnattendedInput}=await jiti.import("../agent-teams-unattended-store.ts");

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),"team-execution-gate-")),team="paused-team",dir=join(root,team);
  const oldDir=process.env.PI_TEAM_DIR,oldPersist=process.env.PI_TEAM_PERSIST_LIFECYCLE,oldTTL=process.env.PI_TEAM_IDLE_TTL_MS;
  process.env.PI_TEAM_DIR=root;process.env.PI_TEAM_PERSIST_LIFECYCLE="0";process.env.PI_TEAM_IDLE_TTL_MS="0";
  await mkdir(dir);
  const config={name:team,createdAt:1,leadSessionId:"lead",leadAgentId:"lead-id",members:[{name:"team-lead",agentId:"lead-id",sessionId:"lead",cwd:root,joinedAt:1},{name:"worker",agentId:"m1",sessionId:"s1",cwd:root,joinedAt:1}]};
  const inc=createHash("sha256").update(JSON.stringify([team,"lead",1])).digest("hex");
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  await writeFile(join(dir,"plan.json"),JSON.stringify({teamName:team,planId:"p",incarnationId:inc,sessionId:"lead",state:"review_pending",createdAt:1,revision:1,members:[]}));
  const record={schemaVersion:1,teamName:team,leadSessionId:"lead",incarnationId:inc,revision:2,epoch:1,status:"paused",ownerId:"session:lead",updatedAt:1};
  const put=async(over={})=>writeFile(join(dir,"runtime-control.json"),JSON.stringify({...record,...over}));
  t.after(async()=>{for(const [k,v] of [["PI_TEAM_DIR",oldDir],["PI_TEAM_PERSIST_LIFECYCLE",oldPersist],["PI_TEAM_IDLE_TTL_MS",oldTTL]]){if(v===undefined)delete process.env[k];else process.env[k]=v;}await rm(root,{recursive:true,force:true});});
  return {root,team,dir,inc,record,put};
}

test("paused teams buffer ordinary mailbox messages without automatic revival/wake; unknown control rejects new effects",async t=>{
  const f=await fixture(t);const effects=[];
  const host={kind:"subagent",async revive(r){effects.push(["revive",r.sessionId]);return {sessionId:r.sessionId,status:"running"}},async stop(id){effects.push(["stop",id])},async wake(r){effects.push(["wake",r.sessionId]);return true},async start(){throw Error("unexpected start")},async get(){return null},async steer(){throw Error("unexpected steer")},onFinish(){return ()=>{}}};
  const lc=new TeamLifecycle(f.team,host);
  await lc.adopt("worker",{sessionId:"s1",sessionFile:"/synthetic/worker"});
  await lc.release("worker",{tombstone:false});effects.length=0;
  const bus=new TeamBus({host:()=>host,lifecycle:()=>lc,teamName:()=>f.team,self:()=>"human",members:async()=>["team-lead","worker"]});
  t.after(()=>{bus.dispose();lc.dispose();});
  await f.put();
  await assert.rejects(lc.ensureLive("worker"),/仅保留消息/);
  const message=await bus.send({to:"worker",from:"human",body:"buffer only",summary:"test"});
  assert.equal(message.outcome,"buffered");
  assert.deepEqual(effects,[]);
  assert.equal((await lc.get("worker")).status,"parked");
  await writeFile(join(f.dir,"runtime-control.json"),"{damaged");
  assert.equal((await bus.send({to:"worker",from:"human",body:"must not persist",summary:"test"})).outcome,"failed");
  assert.deepEqual(effects,[]);
});

test("same runtime lock allows only exact explicit resume permit, revocation survives captured callback",async t=>{
  const f=await fixture(t);await f.put();await mkdir(join(f.dir,"runtime-control.json.lock"));
  const permit={teamName:f.team,leadSessionId:"lead",incarnationId:f.inc,revision:2,name:"worker",sessionId:"s1"};
  assert.equal((await teamExecutionDecision(f.team,"revive",permit)).allowed,false);
  let late;
  await withTeamResumePermit(permit,async()=>{
    assert.equal((await teamExecutionDecision(f.team,"revive",permit)).allowed,true);
    assert.equal((await teamExecutionDecision(f.team,"wake",permit)).allowed,false);
    assert.equal((await teamExecutionDecision(f.team,"revive",{...permit,sessionId:"s2"})).allowed,false);
    late=new Promise(resolve=>setTimeout(async()=>resolve((await teamExecutionDecision(f.team,"revive",permit)).allowed),20));
  });
  assert.equal(await late,false);
  await rm(join(f.dir,"runtime-control.json.lock"),{recursive:true});
  await f.put({status:"running",revision:3});
  assert.equal((await teamExecutionDecision(f.team,"wake",permit)).allowed,true);
  await f.put({status:"running",revision:4,incarnationId:"wrong"});
  assert.equal((await teamExecutionDecision(f.team,"start",permit)).allowed,false);
});

test("unattended input skips persisted paused/partial/corrupt teams and permits verified running only",async t=>{
  const f=await fixture(t);await f.put();
  const read=()=>collectUnattendedInput({PI_TEAM_DIR:f.root});
  assert.equal((await read()).awaitingPlans.length,0);
  await f.put({status:"partial"});assert.equal((await read()).awaitingPlans.length,0);
  await writeFile(join(f.dir,"runtime-control.json"),"{}");assert.equal((await read()).awaitingPlans.length,0);
  await f.put({status:"running"});assert.equal((await read()).awaitingPlans.length,1);
  await mkdir(join(f.dir,"runtime-control.json.lock"));assert.equal((await read()).awaitingPlans.length,0);
});
