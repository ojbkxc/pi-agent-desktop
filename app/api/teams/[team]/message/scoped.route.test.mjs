import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,cp,readFile,rename,rm,writeFile,readdir,lstat,symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const {POST}=await jiti.import("./route.ts");
const {GET}=await jiti.import("./receipt/route.ts");
const {directMessageAdmissionName,directMessageReceiptName}=await jiti.import("@/lib/agent-teams-direct-message-journal.ts");
const engine=await jiti.import("@/lib/team-engine/index.ts");
const {readMailbox}=await jiti.import("@/lib/team-engine/teammateMailbox.ts");

const teams=["scope-alpha","scope-beta"];
async function setup(t,host) {
  const root=await mkdtemp(join(tmpdir(),"message-scope-"));
  const previous=process.env.PI_TEAM_DIR, ttl=process.env.PI_TEAM_IDLE_TTL_MS, oldHost=engine.getInjectedHost();
  process.env.PI_TEAM_DIR=root;process.env.PI_TEAM_IDLE_TTL_MS="0";
  engine.setInjectedHost(host);
  for(const team of teams){engine.dropBus(team);engine.dropLifecycle(team);}
  t.after(async()=>{
    for(const team of teams){engine.dropBus(team);engine.dropLifecycle(team);}
    engine.setInjectedHost(oldHost);
    if(previous===undefined)delete process.env.PI_TEAM_DIR;else process.env.PI_TEAM_DIR=previous;
    if(ttl===undefined)delete process.env.PI_TEAM_IDLE_TTL_MS;else process.env.PI_TEAM_IDLE_TTL_MS=ttl;
    await rm(root,{recursive:true,force:true});
  });
  return root;
}
function fakeHost() {
  const calls={wake:[],revive:[],start:[]};
  return {kind:"subagent",calls,
    async start(req){calls.start.push(req);throw Error("unexpected fresh start");},
    async revive(req){calls.revive.push(req);throw Error("unexpected scoped revival");},
    async get(){return null;},async stop(){throw Error("unexpected stop");},async steer(){throw Error("unexpected steer");},
    async wake(req){calls.wake.push(req);return true;},onFinish(){return ()=>{};}};
}
async function create(root,team,number=1,status="idle") {
  const dir=join(root,team);
  await mkdir(join(dir,"tickets"),{recursive:true});
  const config={name:team,leadSessionId:"lead-"+team+"-"+number,createdAt:number,leadAgentId:"lead",
    members:[{name:"team-lead",agentId:"lead",joinedAt:number},{name:"alice",agentId:"m-alice-"+number,joinedAt:number}]};
  const identity={incarnationId:createHash("sha256").update(JSON.stringify([team,config.leadSessionId,number])).digest("hex"),
    leadSessionId:config.leadSessionId};
  const target={name:"alice",memberId:"m-alice-"+number,expectedSessionId:"worker-"+team+"-"+number};
  const plan={schemaVersion:1,planId:"plan-"+number,teamName:team,incarnationId:identity.incarnationId,sessionId:identity.leadSessionId,
    revision:1,createdAt:number,updatedAt:number,state:"running",workDir:root,leaderRuntime:{providerId:"fixture",modelId:"fixture"},members:[],tasks:[]};
  const life={version:1,members:{alice:{name:"alice",sessionId:target.expectedSessionId,status,generation:number,updatedAt:number}}};
  const ticket={schemaVersion:2,id:"same-ticket",teamName:team,subject:"job-"+team+"-"+number,status:"open",createdAt:number,updatedAt:number,
    createdBy:"lead",assignments:[],mandates:[],subscribers:[],thread:[],dependsOn:[],dependents:[]};
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  await writeFile(join(dir,"plan.json"),JSON.stringify(plan));
  await writeFile(join(dir,"lifecycle.json"),JSON.stringify(life));
  await writeFile(join(dir,"tickets","same-ticket.json"),JSON.stringify(ticket));
  return {dir,team,identity,target,ticket};
}

const post=(f,overrides={})=>POST(new Request(`http://localhost/api/teams/${f.team}/message`,{
 method:"POST",headers:{host:"localhost","content-type":"application/json"},
 body:JSON.stringify({clientRequestId:"request-fixture-001",to:"alice",text:"synthetic message",mode:"followup",identity:f.identity,target:f.target,...overrides}),
}),{params:Promise.resolve({team:f.team})});
const markerNames=async f=>(await readdir(f.dir)).filter(n=>n.startsWith("desktop-message-")&&!n.endsWith(".receipt.json")&&!n.endsWith(".tmp"));
const operation=(f,mode="followup",clientRequestId="request-fixture-001")=>({team:f.team,identity:f.identity,target:f.target,mode,clientRequestId});
const observe=(request,headers={host:"localhost"})=>{
 const query=new URLSearchParams({clientRequestId:request.clientRequestId,mode:request.mode,incarnationId:request.identity.incarnationId,
  leadSessionId:request.identity.leadSessionId,name:request.target.name,memberId:request.target.memberId,expectedSessionId:request.target.expectedSessionId??""});
 return GET(new Request(`http://localhost/api/teams/${request.team}/message/receipt?${query}`,{headers}),{params:Promise.resolve({team:request.team})});
};
const readObservation=async request=>{
 const response=await observe(request);assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");
 const text=await response.text();assert.doesNotMatch(text,/synthetic message|fixture.*transport lost/);
 return JSON.parse(text);
};
test("real scoped parked followup buffers once and exact duplicate and wrong team/session do not revive or wake",async t=>{
 const host=fakeHost(),root=await setup(t,host);
 const a=await create(root,teams[0],1,"parked"),b=await create(root,teams[1]);
 for(const over of [{identity:b.identity},{target:{...a.target,expectedSessionId:"foreign"}},{target:{...a.target,memberId:"other"}}]){
   const rejected=await post(a,over);assert.equal(rejected.status,409);assert.equal((await rejected.json()).outcome,"rejected");
 }
 assert.equal((await markerNames(a)).length,0);
 const first=await post(a),receipt=await first.json();assert.equal(first.status,200);assert.equal(receipt.outcome,"buffered");
 assert.deepEqual(receipt.identity,a.identity);assert.deepEqual(receipt.target,a.target);assert.equal(receipt.clientRequestId,"request-fixture-001");
 const marker=await markerNames(a);assert.equal(marker.length,1);
 assert.doesNotMatch(await readFile(join(a.dir,marker[0]),"utf8"),/synthetic message/);
 engine.dropBus(a.team);engine.dropLifecycle(a.team);
 const duplicate=await post(a);assert.equal(duplicate.status,409);assert.equal((await duplicate.json()).outcome,"unknown");
 assert.equal((await readMailbox("alice",a.team)).length,1);
 const op=operation(a),recorded=await readObservation(op);
 assert.equal(recorded.state,"confirmed");assert.equal(recorded.receipt.outcome,"buffered");assert.equal(recorded.receipt.messageId,receipt.messageId);
 assert.deepEqual(recorded.identity,a.identity);assert.deepEqual(recorded.target,a.target);
 assert.deepEqual(host.calls,{wake:[],revive:[],start:[]});
});
test("attempted steer/interrupt throws never fall through to followup; legacy too",async t=>{
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"running");
 let steers=0,stops=0;
 host.steer=async()=>{steers++;throw Error("transport lost after applied steer");};
 host.stop=async()=>{stops++;throw Error("transport lost after stop");};
 for(const [mode,requestId] of [["steer","request-fixture-002"],["interrupt","request-fixture-003"]]){
  const first=await post(f,{mode,clientRequestId:requestId});assert.equal(first.status,409);assert.equal((await first.json()).outcome,"unknown");
  const retry=await post(f,{mode,clientRequestId:requestId});assert.equal(retry.status,409);
  const legacy=await post(f,{mode,clientRequestId:undefined,identity:undefined,target:undefined});
  assert.equal(legacy.status,409);assert.equal((await legacy.json()).outcome,"unknown");
 }
 assert.equal(steers,2);assert.equal(stops,2);assert.deepEqual(await readMailbox("alice",f.team),[]);
 assert.deepEqual(host.calls.wake,[]);
});
test("in-flight steer duplicate and late same-name rebuild never steer or append audit to replacement",async t=>{
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"running"),other=await create(root,teams[1],1,"running");
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),calls=[];
 host.steer=async id=>{calls.push(id);if(id===f.target.expectedSessionId){entered.resolve();await release.promise;}};
 const flight=post(f,{mode:"steer"});
 try{
   await Promise.race([entered.promise,flight.then(r=>{throw Error("early "+r.status);})]);
   const duplicate=await post(f,{mode:"steer"});assert.equal(duplicate.status,409);
   const pending=await readObservation(operation(f,"steer"));assert.equal(pending.state,"unconfirmed");assert.equal(pending.reason,"pending");
   const parallel=await post(other,{mode:"steer"});assert.equal(parallel.status,200);assert.equal((await parallel.json()).outcome,"steered");
   const committed=await readObservation(operation(other,"steer"));assert.equal(committed.state,"confirmed");assert.equal(committed.receipt.outcome,"steered");
   await rename(f.dir,join(root,"retired-alpha"));engine.dropBus(f.team);engine.dropLifecycle(f.team);
   const replacement=await create(root,f.team,2,"running");
   release.resolve();const late=await flight;assert.equal(late.status,409);assert.equal((await late.json()).outcome,"unknown");
   assert.deepEqual(await readMailbox("alice",replacement.team),[]);
   assert.equal((await markerNames(replacement)).length,0);
   assert.equal((await observe(operation(f,"steer"))).status,409);
   const stale=await post(f,{mode:"steer"});assert.equal(stale.status,409);assert.equal((await stale.json()).outcome,"rejected");
   assert.deepEqual(calls,[f.target.expectedSessionId,other.target.expectedSessionId]);
 }finally{release.resolve();await flight.catch(()=>{});}
});
test("runtime-control lock and forged target reject before host or mailbox admission",async t=>{
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"running");
 await writeFile(join(f.dir,"runtime-control.json.lock"),"paused-admission");
 const response=await post(f,{mode:"interrupt"});assert.equal(response.status,409);assert.equal((await response.json()).outcome,"rejected");
 assert.deepEqual(await readMailbox("alice",f.team),[]);assert.equal((await markerNames(f)).length,0);
 assert.deepEqual(host.calls.wake,[]);
});

test("readback after lost HTTP response proves only persisted original receipt; paused state read-only",async t=>{
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"idle");
 const op=operation(f);
 assert.equal((await readObservation(op)).reason,"missing");
 assert.equal((await post(f)).status,200); // response body deliberately ignored
 assert.equal(host.calls.wake.length,1);
 await writeFile(join(f.dir,"runtime-control.json.lock"),"closing");
 const before=await readdir(f.dir);
 const result=await readObservation(op);
 assert.equal(result.state,"confirmed");assert.equal(result.receipt.outcome,"woken");assert.equal(result.receipt.interrupted,false);
 assert.equal(host.calls.wake.length,1);assert.deepEqual(await readdir(f.dir),before);
 assert.equal((await observe(op,{host:"localhost",origin:"https://untrusted.example"})).status,403);
 assert.equal((await readObservation({...op,mode:"steer"})).reason,"operation-mismatch");
 assert.equal((await readObservation({...op,target:{...op.target,memberId:"reused"}})).reason,"operation-mismatch");
 // Same team/member/session strings with different joinedAt is a replacement,
 // never a valid receipt to unlock its current operation.
 const conf=JSON.parse(await readFile(join(f.dir,"config.json"),"utf8"));conf.members[1].joinedAt=2;
 await writeFile(join(f.dir,"config.json"),JSON.stringify(conf));
 assert.equal((await readObservation(op)).reason,"operation-mismatch");
});
test("legacy, corrupt, contradictory and interrupted writes never become a confirmed receipt",async t=>{
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"running");
 const op=operation(f,"steer");
 host.steer=async()=>{throw Error("uncertain after application");};
 assert.equal((await post(f,{mode:"steer"})).status,409);
 assert.equal((await readObservation(op)).reason,"pending");
 const marker=join(f.dir,directMessageAdmissionName(op)),receipt=join(f.dir,directMessageReceiptName(op));
 assert.equal(await lstat(receipt).catch(e=>e.code),"ENOENT");
 await writeFile(receipt,"{");
 assert.equal((await readObservation(op)).reason,"unreadable");
 await writeFile(receipt,JSON.stringify({version:1,...op,admissionDigest:"forged",receipt:{modeUsed:"steer",outcome:"steered",messageId:null,interrupted:false,recordedAt:Date.now()}}));
 assert.equal((await readObservation(op)).reason,"operation-mismatch");
 await writeFile(marker,JSON.stringify({version:1,identity:op.identity,target:op.target,mode:op.mode,clientRequestId:op.clientRequestId}));
 assert.equal((await readObservation(op)).reason,"legacy");
});

test("copied exact old marker and receipt in replacement directory cannot reconcile original operation",async t=>{
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"idle"),op=operation(f);
 assert.equal((await post(f)).status,200);assert.equal((await readObservation(op)).state,"confirmed");
 const retired=join(root,"retired-clone");
 await rename(f.dir,retired);await cp(retired,f.dir,{recursive:true});
 engine.dropBus(f.team);engine.dropLifecycle(f.team);
 assert.equal((await readObservation(op)).reason,"operation-mismatch");
 assert.equal(host.calls.wake.length,1);
});

const directRuntime=(f,status,revision,epoch=revision)=>writeFile(join(f.dir,"runtime-control.json"),JSON.stringify({
 schemaVersion:1,teamName:f.team,...f.identity,revision,epoch,status,ownerId:"session:"+f.identity.leadSessionId,updatedAt:revision,
}));
test("old interrupt cannot admit a fresh followup after scope closes and reopens while its stop is held",async t=>{
 const {drainTeamExecutionReservations}=await jiti.import("@/lib/team-engine/teamExecutionReservations.ts");
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"running");
 await directRuntime(f,"running",1,1);
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),stops=[];
 host.stop=async id=>{stops.push(id);entered.resolve();await release.promise;};
 const flight=post(f,{mode:"interrupt"}),op=operation(f,"interrupt");
 try{
  await Promise.race([entered.promise,flight.then(r=>{throw Error("early "+r.status);})]);
  await directRuntime(f,"partial",2,2);
  assert.equal((await drainTeamExecutionReservations(f.dir,0)).drained,false);
  await directRuntime(f,"running",3,2); // newer explicitly opened runtime, not the original operation
  release.resolve();
  const response=await flight,body=await response.json();
  assert.equal(response.status,409);assert.equal(body.outcome,"unknown");
  assert.deepEqual(stops,[f.target.expectedSessionId]);assert.deepEqual(host.calls.wake,[]);
  assert.deepEqual(await readMailbox("alice",f.team),[]);
  assert.equal((await readObservation(op)).reason,"pending");
  const duplicate=await post(f,{mode:"interrupt"});assert.equal(duplicate.status,409);
  assert.equal(stops.length,1);assert.deepEqual(host.calls.wake,[]);
 }finally{release.resolve();await flight.catch(()=>{});}
});

test("a legacy interrupt that stopped a worker cannot start a followup in a later runtime epoch",async t=>{
 const {drainTeamExecutionReservations}=await jiti.import("@/lib/team-engine/teamExecutionReservations.ts");
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"running");
 await directRuntime(f,"running",1,1);
 const entered=Promise.withResolvers(),release=Promise.withResolvers(),stops=[];
 host.stop=async id=>{stops.push(id);entered.resolve();await release.promise;};
 const flight=post(f,{mode:"interrupt",clientRequestId:undefined,identity:undefined,target:undefined});
 try{
  await Promise.race([entered.promise,flight.then(r=>{throw Error("early "+r.status);})]);
  await directRuntime(f,"partial",2,2);
  assert.equal((await drainTeamExecutionReservations(f.dir,0)).drained,false);
  await directRuntime(f,"running",3,2);release.resolve();
  const response=await flight;assert.equal(response.status,409);assert.equal((await response.json()).outcome,"unknown");
  assert.deepEqual(stops,[f.target.expectedSessionId]);assert.deepEqual(host.calls.wake,[]);
  assert.deepEqual(await readMailbox("alice",f.team),[]);
 }finally{release.resolve();await flight.catch(()=>{});}
});
test("scoped interrupt may re-observe legitimate generation change in the original running epoch",async t=>{
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0],1,"running");
 await directRuntime(f,"running",1,1);
 const stops=[];
 host.stop=async id=>{
   stops.push(id);
   const entry=await engine.getLifecycle(f.team,host).markIdle("alice");
   assert.equal(entry.sessionId,f.target.expectedSessionId);assert.equal(entry.generation,2);
 };
 const response=await post(f,{mode:"interrupt"});assert.equal(response.status,200);
 const body=await response.json();assert.equal(body.outcome,"woken");assert.equal(body.modeUsed,"interrupt");assert.equal(body.interrupted,true);
 const observed=await readObservation(operation(f,"interrupt"));assert.equal(observed.state,"confirmed");assert.equal(observed.receipt.interrupted,true);
 assert.deepEqual(stops,[f.target.expectedSessionId]);assert.equal(host.calls.wake.length,1);
});
