import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,readFile,rename,rm,writeFile} from "node:fs/promises";
import {readdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const recovery=await jiti.import("./route.ts");
const history=await jiti.import("./receipt/route.ts");
const membersRoute=await jiti.import("../route.ts");
const engine=await jiti.import("@/lib/team-engine/index.ts");
const {decodeStartRecoveryObservation,startRecoveryUrl,startRecoveryReconcileRequest,startRecoveryReconcileBody,
  startRecoveryReceiptUrl,decodeStartRecoveryReconcileReceipt}=await jiti.import("@/lib/team-contract/member-start-recovery.ts");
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
  f.host.observeActiveExecution=expected=>({...expected,status:"running"});
  const observed=(await (await f.get()).json()).candidates[0];
  assert.equal(observed.reasonCode,"registration_missing");assert.equal(observed.hostObservation.executionId,executionId);
  assert.equal(observed.reconciliationKey,undefined);
  const missing=await reconcile({action:"reconcile-start",identity:f.identity,reconciliationKey:"a".repeat(64),target:{
    name:row.name,memberId:row.memberId,admittedAt:row.admittedAt,sessionId,executionId,
    observedAt:row.receipt.observedAt,generation:1,status:"idle"}});
  assert.equal(missing.status,409);
  assert.equal(JSON.parse(await readFile(f.lifePath,"utf8")).members.qa,undefined);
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
  assert.equal(typeof recovery.POST,"function"); // explicit review only; GET still never mutates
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

async function registeredHold(f){
  const registry=engine.getLifecycle(team,f.host),verify=registry.verifyRegistration.bind(registry);
  registry.verifyRegistration=async()=>{throw Error("fixture interrupted marker release");};
  try{assert.equal((await (await f.add()).json()).results[0].status,"uncertain");}
  finally{registry.verifyRegistration=verify;}
  f.host.observeActiveExecution=expected=>({...expected,status:"running"});
  const envelope=await (await f.get()).json();
  const candidate=decodeStartRecoveryObservation(envelope,f.request).candidates[0];
  assert.equal(candidate.status,"blocked");assert.equal(candidate.reasonCode,"host_observation_confirmed");
  assert.match(candidate.reconciliationKey,/^[a-f0-9]{64}$/);
  return {action:"reconcile-start",identity:f.identity,reconciliationKey:candidate.reconciliationKey,target:{
    name:candidate.name,memberId:candidate.memberId,admittedAt:candidate.admittedAt,
    sessionId:candidate.receipt.sessionId,executionId:candidate.receipt.executionId,observedAt:candidate.receipt.observedAt,
    generation:candidate.registration.generation,status:candidate.registration.status}};
}
function reconcile(body,host="localhost",contentType="application/json"){
  return recovery.POST(new Request("http://localhost/api/teams/"+team+"/members/start-recovery",{
    method:"POST",headers:{host,"content-type":contentType},body:JSON.stringify(body)
  }),{params:Promise.resolve({team})});
}
test("explicit reconciliation releases only the exact already registered start and leaves a durable provenance receipt",async t=>{
  const f=await setup(t),body=await registeredHold(f);
  const lifecycleBefore=await readFile(f.lifePath);
  const prior=JSON.parse(await readFile(f.configPath,"utf8")).members.find(row=>row.name==="qa");
  const concurrent=await Promise.all([reconcile(body),reconcile(body)]);
  assert.deepEqual(concurrent.map(response=>response.status).sort(),[200,409]);
  const result=concurrent.find(response=>response.status===200);
  const receipt=await result.json();
  assert.equal(receipt.status,"reconciled");assert.equal(receipt.action,"reconcile-start");
  assert.deepEqual(receipt.target,body.target);assert.equal(receipt.reconciliationKey,body.reconciliationKey);
  const bytes=await readFile(f.configPath),row=JSON.parse(bytes).members.find(item=>item.name==="qa");
  assert.equal(row.scopedStartIntent,undefined);
  assert.deepEqual(row.scopedStartReconciliation.originalIntent,prior.scopedStartIntent);
  assert.deepEqual(row.scopedStartReconciliation.target,body.target);
  assert.equal(row.scopedStartReconciliation.reconciledAt,receipt.reconciledAt);
  assert.deepEqual(await readFile(f.lifePath),lifecycleBefore);
  assert.deepEqual((await (await f.get()).json()).candidates,[]);
  // Duplicate and stale commands do not clear another marker or replay a start.
  const duplicate=await reconcile(body);assert.equal(duplicate.status,409);
  assert.deepEqual(await readFile(f.configPath),bytes);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});
test("missing, foreign, stale or unauthorized proof never releases the reconciliation hold",async t=>{
  const f=await setup(t),body=await registeredHold(f),before=await readFile(f.configPath);
  assert.equal((await reconcile(body,"attacker.invalid")).status,403);
  assert.equal((await reconcile(body,"localhost","text/plain")).status,415);
  assert.equal((await reconcile({...body,target:{...body.target,extra:"unapproved"}})).status,400);
  assert.equal((await reconcile({...body,identity:{...body.identity,leadSessionId:"foreign"}})).status,409);
  assert.equal((await reconcile({...body,target:{...body.target,memberId:"foreign"}})).status,409);
  assert.equal((await reconcile({...body,reconciliationKey:"0".repeat(64)})).status,409);
  f.host.observeActiveExecution=expected=>({...expected,executionId:"foreign",status:"running"});
  assert.equal((await reconcile(body)).status,409);
  f.host.observeActiveExecution=expected=>({...expected,status:"running"});
  // A paused revision is not the reviewed running epoch.
  await writeFile(join(f.dir,"runtime-control.json"),JSON.stringify({schemaVersion:1,teamName:team,
    leadSessionId:f.identity.leadSessionId,incarnationId:f.identity.incarnationId,revision:2,epoch:1,status:"paused",
    ownerId:"session:"+f.identity.leadSessionId,updatedAt:2,pausedAt:2}));
  const paused=(await (await f.get()).json()).candidates[0];
  assert.equal(paused.reasonCode,"host_observation_confirmed");assert.equal(paused.reconciliationKey,undefined);
  assert.equal((await reconcile(body)).status,409);
  const resumedPath=join(f.dir,"runtime-control.json"),resumed=JSON.parse(await readFile(resumedPath,"utf8"));
  resumed.status="running";resumed.revision++;resumed.epoch++;
  await writeFile(resumedPath,JSON.stringify(resumed));
  assert.notEqual((await (await f.get()).json()).candidates[0].reconciliationKey,body.reconciliationKey);
  assert.equal((await reconcile(body)).status,409);
  await rm(resumedPath);
  engine.dropLifecycle(team);
  assert.equal((await reconcile(body)).status,409);
  assert.equal(engine.peekLifecycle(team),undefined);
  assert.deepEqual(await readFile(f.configPath),before);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});
test("proof disappearing at actual atomic config rename boundary preserves exact pending marker",async t=>{
  const f=await setup(t),body=await registeredHold(f),before=await readFile(f.configPath);
  let sawTemp=false;
  f.host.observeActiveExecution=expected=>{
    if(readdirSync(f.dir).some(name=>/^config\.json\..+\.tmp$/.test(name))){sawTemp=true;return null;}
    return {...expected,status:"running"};
  };
  const result=await reconcile(body);
  assert.equal(result.status,409);assert.equal(sawTemp,true);
  assert.deepEqual(await readFile(f.configPath),before);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});
test("copied same-name directory and genuine generation change cannot reuse a reviewed key",async t=>{
  const f=await setup(t),body=await registeredHold(f);
  const config=await readFile(f.configPath),plan=await readFile(f.planPath),life=await readFile(f.lifePath);
  const changed=JSON.parse(life);changed.members.qa.generation++;
  await writeFile(f.lifePath,JSON.stringify(changed));
  assert.equal((await reconcile(body)).status,409);
  await writeFile(f.lifePath,life);
  const oldDir=f.dir+"-retired";
  await rename(f.dir,oldDir);await mkdir(f.dir);
  await writeFile(f.configPath,config);await writeFile(f.planPath,plan);await writeFile(f.lifePath,life);
  assert.notEqual((await (await f.get()).json()).candidates[0].reconciliationKey,body.reconciliationKey);
  assert.equal((await reconcile(body)).status,409);
  assert.deepEqual(await readFile(f.configPath),config);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});

test("actual native host adapter exact active execution authorizes only explicit existing-registration reconciliation",async t=>{
  const f=await setup(t);
  const {createSubagentTeamHost}=await jiti.import("@/lib/pi-team-host.ts");
  const deferred=Promise.withResolvers();
  let starts=0,legacyGets=0,active=false,run;
  const controller={
    extensionRuntime:{async start(){starts++;active=true;run={sessionId,status:"running",sessionPath:"/synthetic/native"};
      return {run,completion:deferred.promise};}},
    observeActiveExecution(id,completion){return active&&id===sessionId&&completion===deferred.promise?{sessionId,status:"running"}:null;},
    async get(){legacyGets++;throw Error("legacy get is not reconciliation evidence");},
  };
  const host=createSubagentTeamHost(controller,{getContext:()=>({})});
  engine.setInjectedHost(host);
  const registry=engine.getLifecycle(team,host),verify=registry.verifyRegistration.bind(registry);
  registry.verifyRegistration=async()=>{throw Error("fixture marker-release interruption");};
  try{
    assert.equal((await (await f.add()).json()).results[0].status,"uncertain");
    registry.verifyRegistration=verify;
    const candidate=decodeStartRecoveryObservation(await (await f.get()).json(),f.request).candidates[0];
    assert.equal(candidate.reasonCode,"host_observation_confirmed");
    assert.notEqual(candidate.receipt.executionId,executionId); // actual native binding generated its own ID
    assert.deepEqual(candidate.hostObservation,{sessionId,executionId:candidate.receipt.executionId,status:"running"});
    const body={action:"reconcile-start",identity:f.identity,reconciliationKey:candidate.reconciliationKey,target:{
      name:candidate.name,memberId:candidate.memberId,admittedAt:candidate.admittedAt,
      sessionId:candidate.receipt.sessionId,executionId:candidate.receipt.executionId,observedAt:candidate.receipt.observedAt,
      generation:candidate.registration.generation,status:candidate.registration.status}};
    const result=await reconcile(body);
    assert.equal(result.status,200,JSON.stringify(await result.clone().json()));
    assert.equal((await result.json()).status,"reconciled");
    assert.equal(starts,1);assert.equal(legacyGets,0);
  }finally{active=false;deferred.resolve({...run,status:"completed"});await deferred.promise;}
});

function historyGet(request,host="localhost",url=startRecoveryReceiptUrl(request)){
  return history.GET(new Request("http://localhost"+url,{headers:{host}}),{params:Promise.resolve({team:request.team})});
}
const historicalRequest=(body)=>({team,identity:body.identity,target:body.target,reconciliationKey:body.reconciliationKey});

test("lost explicit reconciliation response is recovered from exact v2 durable historical receipt with no host or lifecycle access",async t=>{
  const f=await setup(t),body=await registeredHold(f),request=historicalRequest(body);
  const candidate=decodeStartRecoveryObservation(await (await f.get()).json(),f.request).candidates[0];
  assert.deepEqual(startRecoveryReconcileRequest(f.request,candidate),request);
  assert.deepEqual(startRecoveryReconcileBody(request),body);
  const before=await historyGet(request);assert.equal(before.status,409);
  // Simulate a lost response: only perform the explicit original request,
  // discard its payload, then recover solely from historical durable evidence.
  const committed=await reconcile(body);assert.equal(committed.status,200);
  const bytes=await readFile(f.configPath),saved=JSON.parse(bytes).members.find(row=>row.name==="qa").scopedStartReconciliation;
  assert.equal(saved.version,2);assert.ok(saved.scope.directoryIdentity);assert.equal(saved.scope.rawTeamName,team);
  assert.equal(saved.scope.planId,"p1");
  engine.dropLifecycle(team);engine.dropBus(team);
  let observations=0;
  f.host.observeActiveExecution=()=>{observations++;throw Error("history must not use active proof");};
  await rm(f.lifePath); // historical acknowledgement is not current lifecycle
  const response=await historyGet(request);
  assert.equal(response.status,200);assert.equal(response.headers.get("Cache-Control"),"no-store");
  const envelope=await response.json(),verified=decodeStartRecoveryReconcileReceipt(envelope,request);
  assert.deepEqual(verified,{...request,action:"reconcile-start",status:"reconciled",reconciledAt:saved.reconciledAt});
  assert.doesNotMatch(JSON.stringify(envelope),/directoryIdentity|originalIntent|sessionFileSha256|private-session-file/);
  assert.equal(decodeStartRecoveryReconcileReceipt({...envelope,status:"uncertain"},request),null);
  assert.equal(decodeStartRecoveryReconcileReceipt({...envelope,ok:false},request),null);
  assert.equal(decodeStartRecoveryReconcileReceipt({...envelope,reconciliationKey:"f".repeat(64)},request),null);
  assert.equal(decodeStartRecoveryReconcileReceipt({...envelope,target:{...envelope.target,generation:9}},request),null);
  assert.equal(engine.peekLifecycle(team),undefined);
  assert.equal(engine.peekBus(team),undefined);
  assert.equal((await reconcile(body)).status,409); // no repeated write
  assert.equal((await historyGet(request)).status,200);
  assert.deepEqual(await readFile(f.configPath),bytes);
  assert.equal(observations,0);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});

test("missing or conflicting historical record, forged target/key and copied v2 scope all remain uncertain",async t=>{
  const f=await setup(t),body=await registeredHold(f),request=historicalRequest(body);
  assert.equal((await reconcile(body)).status,200);
  const original=await readFile(f.configPath),plan=await readFile(f.planPath);
  const make=()=>JSON.parse(original);
  const reject=async value=>{
    await writeFile(f.configPath,JSON.stringify(value));
    const before=await readFile(f.configPath),response=await historyGet(request);
    assert.equal(response.status,409,JSON.stringify(await response.clone().json()));
    assert.equal((await response.json()).status,"uncertain");
    assert.deepEqual(await readFile(f.configPath),before);
  };
  // Mere disappearance of the pending marker is not a reconciliation receipt.
  const absent=make();delete absent.members.find(row=>row.name==="qa").scopedStartReconciliation;
  await reject(absent);
  const old=make(),legacy=old.members.find(row=>row.name==="qa").scopedStartReconciliation;
  legacy.version=1;delete legacy.scope;
  await reject(old);
  const foreign=make();foreign.members.find(row=>row.name==="qa").scopedStartReconciliation.originalIntent.agentId="foreign";
  await reject(foreign);
  const replaced=make();replaced.members.find(row=>row.name==="qa").agentId="new-member";
  await reject(replaced);
  const duplicate=make(),row=duplicate.members.find(row=>row.name==="qa");
  duplicate.members.find(item=>item.name==="other").scopedStartReconciliation=structuredClone(row.scopedStartReconciliation);
  await reject(duplicate);
  const pending=make(),held=pending.members.find(row=>row.name==="qa");
  held.scopedStartIntent=held.scopedStartReconciliation.originalIntent;
  await reject(pending);
  await writeFile(f.configPath,original);
  assert.equal((await historyGet({...request,reconciliationKey:"a".repeat(64)})).status,409);
  assert.equal((await historyGet({...request,target:{...request.target,memberId:"other"}})).status,409);
  assert.equal((await historyGet({...request,target:{...request.target,generation:2}})).status,409);
  assert.equal((await historyGet({...request,identity:{...request.identity,leadSessionId:"foreign"}})).status,409);
  const changedPlan=JSON.parse(plan);changedPlan.planId="replacement";
  await writeFile(f.planPath,JSON.stringify(changedPlan));
  assert.equal((await historyGet(request)).status,409);
  await writeFile(f.planPath,plan);
  // Copy exact durable bytes (including key/receipt) into a new same-name
  // directory. Original physical identity, not a reusable name, must match.
  await rename(f.dir,f.dir+"-retired");await mkdir(f.dir);
  await writeFile(f.configPath,original);await writeFile(f.planPath,plan);
  assert.equal((await historyGet(request)).status,409);
  assert.deepEqual(await readFile(f.configPath),original);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});

test("historical receipt query is scoped, bounded and strictly read-only even for malformed requests",async t=>{
  const f=await setup(t),body=await registeredHold(f),request=historicalRequest(body);
  const url=startRecoveryReceiptUrl(request);
  const before=await readFile(f.configPath);
  assert.equal((await historyGet(request,"attacker.invalid")).status,403);
  for(const malformed of [url+"&generation=1",url+"&unknown=1",url.replace(/generation=\d+/,"generation=1e1"),url.replace(/status=[^&]+/,"status=aborted"),url+"&oversized="+"x".repeat(17000)]){
    assert.equal((await historyGet(request,"localhost",malformed)).status,400);
  }
  assert.equal(typeof history.POST,"undefined");
  assert.equal((await historyGet(request)).status,409);
  assert.deepEqual(await readFile(f.configPath),before);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});

test("historical readback loses its exact proof if the team directory is replaced during bounded final verification",async t=>{
  const f=await setup(t),body=await registeredHold(f),request=historicalRequest(body);
  assert.equal((await reconcile(body)).status,200);
  const config=await readFile(f.configPath),plan=await readFile(f.planPath);
  const {SnapshotReader}=await jiti.import("@/lib/team-contract/read-legacy-execution.ts");
  const original=SnapshotReader.prototype.verify;
  let raced=false;
  SnapshotReader.prototype.verify=async function(){
    if(!raced){
      raced=true;
      await rename(f.dir,f.dir+"-retired");
      await mkdir(f.dir);await writeFile(f.configPath,config);await writeFile(f.planPath,plan);
    }
    return original.call(this);
  };
  try{
    const result=await historyGet(request);
    assert.ok([409,503].includes(result.status));
    assert.equal((await result.json()).status,"uncertain");
    assert.equal(raced,true);
  }finally{SnapshotReader.prototype.verify=original;}
  assert.deepEqual(await readFile(f.configPath),config);
  assert.deepEqual(f.calls,{start:1,get:0,revive:0,stop:0,wake:0});
});
