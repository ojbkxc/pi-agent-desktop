import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const recovery=await jiti.import("./route.ts");
const membersRoute=await jiti.import("../route.ts");
const engine=await jiti.import("@/lib/team-engine/index.ts");
const {decodeStartRecoveryObservation,startRecoveryUrl}=await jiti.import("@/lib/team-contract/member-start-recovery.ts");
const team="start-check",sessionId="synthetic-start",executionId="4045b7a5-f8ca-4409-850a-ba6834cddca4";
async function setup(t){
  const root=await mkdtemp(join(tmpdir(),"pi-start-check-"));
  const oldDir=process.env.PI_TEAM_DIR,previousPersist=process.env.PI_TEAM_PERSIST_LIFECYCLE,oldHost=engine.getInjectedHost();
  process.env.PI_TEAM_DIR=root;process.env.PI_TEAM_PERSIST_LIFECYCLE="1";
  engine.dropLifecycle(team);engine.dropBus(team);
  const dir=join(root,team);await mkdir(dir);
  const config={name:team,createdAt:1,leadAgentId:"lead",leadSessionId:"lead-session",
    members:[{name:"team-lead",agentId:"lead",joinedAt:1,sessionId:"lead-session"},{name:"other",agentId:"other",joinedAt:1}]};
  const identity={incarnationId:createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex"),leadSessionId:config.leadSessionId};
  const plan={planId:"p1",incarnationId:identity.incarnationId,sessionId:identity.leadSessionId,createdAt:1,revision:1,state:"running",members:[],tasks:[]};
  const configPath=join(dir,"config.json"),lifePath=join(dir,"lifecycle.json"),planPath=join(dir,"plan.json");
  await writeFile(configPath,JSON.stringify(config));
  await writeFile(planPath,JSON.stringify(plan));
  await writeFile(lifePath,JSON.stringify({version:1,members:{other:{name:"other",sessionId:"other-session",status:"parked",generation:1,updatedAt:1}}}));
  const calls={start:0,get:0,revive:0,stop:0,wake:0};
  const host={...engine.createNoopHost(),kind:"subagent",
    async start(req){calls.start++;return {sessionId,executionId,sessionFile:"/synthetic/private-session-file",teamName:req.teamName,agentName:req.agentName,status:"running"};},
    async get(){calls.get++;throw Error("read-only must never open host session");},
    async revive(){calls.revive++;throw Error("unexpected revive");},
    async stop(){calls.stop++;throw Error("unexpected stop");},
    async wake(){calls.wake++;throw Error("unexpected wake");},
  };
  engine.setInjectedHost(host);
  t.after(async()=>{
    engine.dropLifecycle(team);engine.dropBus(team);engine.setInjectedHost(oldHost);
    for(const [key,value] of [["PI_TEAM_DIR",oldDir],["PI_TEAM_PERSIST_LIFECYCLE",previousPersist]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}
    await rm(root,{recursive:true,force:true});
  });
  const request={team,identity};
  const params={params:Promise.resolve({team})};
  const get=(query=identity)=>recovery.GET(new Request("http://localhost/api/teams/"+team+"/members/start-recovery?"+new URLSearchParams(query),{headers:{host:"localhost"}}),params);
  const add=(body={action:"add",identity,newOnly:true,members:[{name:"qa",prompt:"sensitive fixture prompt"}]})=>membersRoute.POST(new Request("http://localhost/api/teams/"+team+"/members",{method:"POST",headers:{host:"localhost","content-type":"application/json"},body:JSON.stringify(body)}),params);
  return {dir,configPath,lifePath,planPath,config,identity,request,get,add,host,calls};
}
test("real scoped GET retains unresolved start after transport failure and registry restart, with no invented old-session link",async t=>{
  const f=await setup(t);
  // A known prior parked session is not evidence for the new failed start.
  const life=JSON.parse(await readFile(f.lifePath,"utf8"));
  life.members.qa={name:"qa",sessionId:"retired",status:"parked",generation:2,updatedAt:1};
  await writeFile(f.lifePath,JSON.stringify(life));
  f.host.start=async()=>{f.calls.start++;throw Error("transport disconnected after admission");};
  assert.equal((await (await f.add()).json()).results[0].status,"uncertain");
  engine.dropLifecycle(team);engine.dropBus(team);
  const before=await readFile(f.configPath);
  const member=JSON.parse(before).members.find(row=>row.name==="qa");
  const response=await f.get();assert.equal(response.status,200);assert.equal(response.headers.get("Cache-Control"),"no-store");
  const observation=decodeStartRecoveryObservation(await response.json(),f.request);
  assert.deepEqual(observation.candidates,[{name:"qa",memberId:member.agentId,admittedAt:member.scopedStartIntent.admittedAt,status:"blocked",reasonCode:"start_receipt_missing"}]);
  assert.equal(engine.peekLifecycle(team),undefined);
  assert.deepEqual(await readFile(f.configPath),before);
  assert.deepEqual(JSON.parse(await readFile(f.lifePath,"utf8")),life);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
  // Readback never releases the hold; another scoped or legacy add cannot replay.
  const repeated=await f.add();assert.equal((await repeated.json()).results[0].status,"uncertain");
  assert.equal(f.calls.start,1);
});
test("actual start reply survives adoption failure and readback exposes only observed identity",async t=>{
  const f=await setup(t);
  const registry=engine.getLifecycle(team,f.host);
  await registry.get("other");
  const realStart=f.host.start;
  f.host.start=async req=>{
    const reply=await realStart(req);
    const external=JSON.parse(await readFile(f.lifePath,"utf8"));
    external.members.other.generation++;
    await writeFile(f.lifePath,JSON.stringify(external));
    return reply;
  };
  assert.equal((await (await f.add()).json()).results[0].status,"uncertain");
  engine.dropLifecycle(team);
  const disk=JSON.parse(await readFile(f.configPath,"utf8")),marker=disk.members.find(row=>row.name==="qa").scopedStartIntent;
  assert.equal(marker.receipt.sessionId,sessionId);assert.equal(marker.receipt.executionId,executionId);
  const res=await f.get();assert.equal(res.status,200);const body=await res.json(),row=body.candidates[0];
  assert.equal(row.reasonCode,"registration_missing");assert.deepEqual(row.receipt,{sessionId,executionId,observedAt:marker.receipt.observedAt});
  assert.equal(row.registration,undefined);assert.doesNotMatch(JSON.stringify(body),/private-session-file|sensitive|sessionFileSha256/);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});
test("actual adoption with interrupted marker release remains blocked after registry reopen even when receipt matches",async t=>{
  const f=await setup(t);
  const registry=engine.getLifecycle(team,f.host);
  // Synthetic interruption after the true durable adoption, before hold release.
  registry.verifyRegistration=async()=>{throw Error("receipt verification transport lost");};
  const added=await f.add();assert.equal((await added.json()).results[0].status,"uncertain");
  engine.dropLifecycle(team);
  const configBefore=await readFile(f.configPath),lifeBefore=await readFile(f.lifePath);
  const row=(await (await f.get()).json()).candidates[0];
  assert.equal(row.reasonCode,"host_proof_unavailable");assert.equal(row.status,"blocked");
  assert.equal(row.receipt.executionId,executionId);
  assert.deepEqual(row.registration,{sessionId,executionId,generation:1,status:"idle"});
  assert.equal(engine.peekLifecycle(team),undefined);
  assert.deepEqual(await readFile(f.configPath),configBefore);
  assert.deepEqual(await readFile(f.lifePath),lifeBefore);
  // If the exact registration is independently replaced, do not expose its IDs.
  const life=JSON.parse(lifeBefore);life.members.qa={...life.members.qa,executionId:"b3355183-42ff-455d-9ec7-21d2da3961dc",sessionId:"replacement-secret"};
  await writeFile(f.lifePath,JSON.stringify(life));
  const mismatch=(await (await f.get()).json()).candidates[0];
  assert.equal(mismatch.reasonCode,"registration_mismatch");assert.equal(mismatch.registration,undefined);
  assert.doesNotMatch(JSON.stringify(mismatch),/replacement-secret/);
  const duplicate=JSON.parse(lifeBefore);duplicate.members.other={...duplicate.members.other,sessionId,executionId};
  await writeFile(f.lifePath,JSON.stringify(duplicate));
  assert.equal((await (await f.get()).json()).candidates[0].reasonCode,"registration_mismatch");
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});
test("corrupt marker fails closed; stale/duplicate scopes and forged decoded results never look actionable",async t=>{
  const f=await setup(t);
  f.config.members.push({name:"qa",agentId:"qa",joinedAt:1,scopedStartIntent:{version:1,agentId:"foreign",admittedAt:1,token:"secret"}});
  await writeFile(f.configPath,JSON.stringify(f.config));
  const response=await f.get();assert.equal(response.status,200);
  const envelope=await response.json();
  assert.deepEqual(decodeStartRecoveryObservation(envelope,f.request).candidates,[{name:"qa",memberId:"qa",admittedAt:null,status:"blocked",reasonCode:"marker_invalid"}]);
  assert.doesNotMatch(JSON.stringify(envelope),/foreign|secret|token/);
  assert.equal((await f.get({...f.identity,leadSessionId:"different-lead"})).status,409);
  const duplicate=await f.get([["incarnationId",f.identity.incarnationId],["leadSessionId",f.identity.leadSessionId],["leadSessionId","other"]]);
  assert.equal(duplicate.status,400);
  f.config.createdAt++;
  await writeFile(f.configPath,JSON.stringify(f.config));
  assert.equal((await f.get()).status,409);
  assert.equal(typeof recovery.POST,"undefined");
  assert.equal(decodeStartRecoveryObservation({...envelope,candidates:[{...envelope.candidates[0],status:"reconcilable"}]},f.request),null);
  assert.equal(decodeStartRecoveryObservation({...envelope,candidates:[envelope.candidates[0],envelope.candidates[0]]},f.request),null);
  assert.equal(decodeStartRecoveryObservation({...envelope,team:"different"},f.request),null);
  assert.match(startRecoveryUrl(f.request),/^\/api\/teams\/start-check\/members\/start-recovery\?/);
  assert.deepEqual(f.calls,{start:0,get:0,revive:0,stop:0,wake:0});
});


test("exact terminal-looking start reply is retained for review but never becomes an adopted member or a retry",async t=>{
  const f=await setup(t);
  f.host.start=async req=>{f.calls.start++;return {
    sessionId,executionId,teamName:req.teamName,agentName:req.agentName,status:"completed",result:"private-output"};};
  const added=await f.add();assert.equal((await added.json()).results[0].status,"uncertain");
  engine.dropLifecycle(team);
  const body=await (await f.get()).json(),row=body.candidates[0];
  assert.equal(row.reasonCode,"registration_missing");assert.equal(row.receipt.sessionId,sessionId);
  assert.equal(row.registration,undefined);
  assert.doesNotMatch(JSON.stringify(body),/private-output/);
  assert.equal(JSON.parse(await readFile(f.lifePath,"utf8")).members.qa,undefined);
  assert.equal((await (await f.add()).json()).results[0].status,"uncertain");
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});

test("exact live host observation enriches blocked evidence without granting an unlock",async t=>{
  const f=await setup(t);
  const registry=engine.getLifecycle(team,f.host);
  registry.verifyRegistration=async()=>{throw Error("hold intentionally remains");};
  assert.equal((await (await f.add()).json()).results[0].status,"uncertain");
  const bytes=await readFile(f.configPath);
  f.host.observeActiveExecution=expected=>({...expected,status:"running"});
  const envelope=await (await f.get()).json();
  const confirmed=decodeStartRecoveryObservation(envelope,f.request).candidates[0];
  assert.equal(decodeStartRecoveryObservation({...envelope,candidates:[{...confirmed,hostObservation:undefined}]},f.request),null);
  assert.equal(decodeStartRecoveryObservation({...envelope,candidates:[{...confirmed,hostObservation:{...confirmed.hostObservation,executionId:"foreign"}}]},f.request),null);
  assert.equal(confirmed.status,"blocked");
  assert.equal(confirmed.reasonCode,"host_observation_confirmed");
  assert.deepEqual(confirmed.hostObservation,{sessionId,executionId,status:"running"});
  f.host.observeActiveExecution=expected=>({...expected,executionId:"foreign",status:"running"});
  const foreign=(await (await f.get()).json()).candidates[0];
  assert.equal(foreign.reasonCode,"host_proof_unavailable");
  assert.equal(foreign.hostObservation,undefined);
  assert.deepEqual(await readFile(f.configPath),bytes);
  assert.equal((await (await f.add()).json()).results[0].status,"uncertain");
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});
