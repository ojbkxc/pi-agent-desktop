import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,readFile,rename,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const {POST}=await jiti.import("./route.ts");
const engine=await jiti.import("@/lib/team-engine/index.ts");
const {readMailbox}=await jiti.import("@/lib/team-engine/teammateMailbox.ts");

const teams=["scope-alpha","scope-beta"];
async function setup(t,host) {
  const root=await mkdtemp(join(tmpdir(),"assignment-scope-"));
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
  const plan={planId:"plan-"+number,incarnationId:identity.incarnationId,sessionId:identity.leadSessionId,createdAt:number,state:"running",members:[]};
  const life={version:1,members:{alice:{name:"alice",sessionId:target.expectedSessionId,status,generation:number,updatedAt:number}}};
  const ticket={schemaVersion:2,id:"same-ticket",teamName:team,subject:"job-"+team+"-"+number,status:"open",createdAt:number,updatedAt:number,
    createdBy:"lead",assignments:[],mandates:[],subscribers:[],thread:[],dependsOn:[],dependents:[]};
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  await writeFile(join(dir,"plan.json"),JSON.stringify(plan));
  await writeFile(join(dir,"lifecycle.json"),JSON.stringify(life));
  await writeFile(join(dir,"tickets","same-ticket.json"),JSON.stringify(ticket));
  return {dir,team,identity,target,ticket};
}
const post=(f,overrides={})=>POST(new Request(`http://localhost/api/teams/${f.team}/assignments`,{
  method:"POST",headers:{host:"localhost","content-type":"application/json"},
  body:JSON.stringify({clientRequestId:"same-request",ticketId:"same-ticket",toMember:"alice",identity:f.identity,target:f.target,...overrides}),
}),{params:Promise.resolve({team:f.team})});
const readTicket=async f=>JSON.parse(await readFile(join(f.dir,"tickets","same-ticket.json"),"utf8"));
const readSidecar=async f=>JSON.parse(await readFile(join(f.dir,"tickets","same-ticket.dispatch.json"),"utf8"));

test("scoped HTTP assignment pin prevents old lead, member, session and cross-team replay",async t=>{
  const host=fakeHost();
  const root=await setup(t,host);
  const a=await create(root,teams[0]),b=await create(root,teams[1]);
  for(const [fixture,overrides] of [
    [a,{identity:b.identity}],[b,{target:a.target}],[a,{target:{...a.target,expectedSessionId:"other"}}],
    [a,{target:{...a.target,memberId:"different"}}],
  ]){
    const response=await post(fixture,overrides);
    assert.equal(response.status,409);
    assert.equal((await response.json()).code,"team_scope_changed");
  }
  assert.equal((await post(a,{target:undefined})).status,400);
  assert.deepEqual(await readTicket(a),a.ticket);
  assert.deepEqual(await readTicket(b),b.ticket);
  assert.deepEqual(host.calls.wake,[]);
  assert.deepEqual(await readMailbox("alice",a.team),[]);
});
test("scoped parked assignment buffers once; durable sidecar same-ID replay never starts/revives",async t=>{
  const host=fakeHost();
  const root=await setup(t,host);
  const f=await create(root,teams[0],1,"parked");
  const response=await post(f);
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.team,f.team);assert.equal(body.action,"assign");assert.equal(body.clientRequestId,"same-request");
  assert.deepEqual(body.identity,f.identity);assert.deepEqual(body.target,f.target);
  assert.equal(body.assignment.assignee,"alice");assert.equal(body.delivery.to,"alice");assert.equal(body.delivery.outcome,"buffered");
  const persisted=await readSidecar(f);
  assert.equal(persisted.records[0].scope.incarnationId,f.identity.incarnationId);
  assert.equal(persisted.records[0].scope.memberId,f.target.memberId);
  assert.equal((await readMailbox("alice",f.team)).length,1);
  engine.dropBus(f.team);engine.dropLifecycle(f.team);
  const retry=await post(f);
  assert.equal(retry.status,200);
  assert.equal((await retry.json()).delivery.skipped,"already-delivered");
  const unscoped=await post(f,{identity:undefined,target:undefined});
  assert.equal(unscoped.status,409);
  assert.equal((await unscoped.json()).code,"team_scope_changed");
  assert.equal((await readMailbox("alice",f.team)).length,1);
  assert.deepEqual(host.calls.revive,[]);assert.deepEqual(host.calls.start,[]);assert.deepEqual(host.calls.wake,[]);
});
test("actual guarded wake held across same-name rebuild: old receipt cannot claim new mailbox or rewrite new ticket",async t=>{
  const host=fakeHost(), entered=Promise.withResolvers(), release=Promise.withResolvers();
  host.wake=async req=>{
    host.calls.wake.push(req);
    if(req.sessionId==="worker-scope-alpha-1") {entered.resolve(); await release.promise;}
    return true;
  };
  const root=await setup(t,host);
  const old=await create(root,teams[0]), other=await create(root,teams[1]);
  const inFlight=post(old);
  try {
    await Promise.race([entered.promise,inFlight.then(res=>{throw Error("early response "+res.status);})]);
    assert.equal((await readSidecar(old)).records[0].outcome,"pending-send");
    // An independent team with same ticket/member/request strings still runs.
    const parallel=await post(other);
    assert.equal(parallel.status,200);
    assert.equal((await parallel.json()).delivery.outcome,"woken");
    // Replace the whole directory and registry while the old host is held.
    await rename(old.dir,join(root,"retired-alpha"));
    engine.dropBus(old.team);engine.dropLifecycle(old.team);
    const replacement=await create(root,old.team,2);
    const before=await readTicket(replacement);
    release.resolve();
    const uncertain=await inFlight;
    assert.equal(uncertain.status,409);
    assert.equal((await uncertain.json()).code,"assignment_delivery_uncertain");
    assert.deepEqual(await readTicket(replacement),before);
    assert.deepEqual(await readMailbox("alice",replacement.team),[]);
    const oldReplay=await post(old);
    assert.equal(oldReplay.status,409);
    assert.equal((await oldReplay.json()).code,"team_scope_changed");
    const current=await post(replacement);
    assert.equal(current.status,200);
    const result=await current.json();
    assert.equal(result.delivery.outcome,"woken");
    assert.equal((await readSidecar(replacement)).records[0].scope.incarnationId,replacement.identity.incarnationId);
    assert.equal((await readMailbox("alice",replacement.team)).length,1);
    assert.equal((await readMailbox("alice",other.team)).length,1);
    assert.deepEqual(host.calls.wake.map(w=>w.sessionId),["worker-scope-alpha-1","worker-scope-beta-1","worker-scope-alpha-2"]);
    assert.ok(host.calls.wake[2].text.includes("job-scope-alpha-2"));
    assert.ok(!host.calls.wake[2].text.includes("job-scope-alpha-1"));
  } finally {release.resolve(); await inFlight.catch(()=>{});}
});

test("mailbox lock wait spanning same-name recreation cannot persist old body in new inbox",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const old=await create(root,teams[0]);
  const oldInbox=join(old.dir,"inboxes");
  await mkdir(oldInbox);
  await writeFile(join(oldInbox,"alice.json"),"[]");
  // A real inbox lock held across the queued write, with no foreign process.
  await mkdir(join(oldInbox,"alice.json.lock"));
  const pending=post(old);
  const deadline=Date.now()+5000;
  let admitted=false;
  while(Date.now()<deadline){
    try { admitted=(await readSidecar(old)).records[0].outcome==="pending-send"; } catch { /* not yet admitted */ }
    if(admitted)break;
    await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.ok(admitted,"pending delivery admission not observed");
  await rename(old.dir,join(root,"retired-locked"));
  engine.dropBus(old.team);engine.dropLifecycle(old.team);
  const replacement=await create(root,old.team,2);
  const inbox=join(replacement.dir,"inboxes");
  await mkdir(inbox);
  const sentinel=[{id:"new-mail",from:"human",text:"new-only",timestamp:new Date().toISOString(),read:false}];
  await writeFile(join(inbox,"alice.json"),JSON.stringify(sentinel));
  const response=await pending;
  assert.equal(response.status,409);
  assert.equal((await response.json()).code,"assignment_delivery_uncertain");
  assert.deepEqual(await readTicket(replacement),replacement.ticket);
  assert.deepEqual(JSON.parse(await readFile(join(inbox,"alice.json"),"utf8")),sentinel);
  assert.deepEqual(host.calls.wake,[]);
});

test("same session string in stale lifecycle registry does not authorize a wake",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const f=await create(root,teams[0]);
  const old=engine.getLifecycle(f.team,host);
  assert.equal((await old.get("alice")).generation,1);
  const lifecycle=JSON.parse(await readFile(join(f.dir,"lifecycle.json"),"utf8"));
  lifecycle.members.alice.generation=2; // fresh durable view, stale in-memory entry
  await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(lifecycle));
  const response=await post(f);
  assert.equal(response.status,200);
  const body=await response.json();
  assert.equal(body.delivery.outcome,"buffered");
  assert.deepEqual(host.calls.wake,[]);
  assert.equal((await readMailbox("alice",f.team)).length,1);
});

const runtimeRecord=(f,status="running",revision=1)=>({
  schemaVersion:1,teamName:f.team,...f.identity,revision,epoch:revision,status,
  ownerId:"session:"+f.identity.leadSessionId,updatedAt:revision,
});
const writeRuntime=(f,record)=>writeFile(join(f.dir,"runtime-control.json"),JSON.stringify(record));
const assertRuntimeBlocked=async (response,f)=>{
  assert.equal(response.status,409);
  const payload=await response.json();
  assert.equal(payload.code,"assignment_runtime_blocked");
  assert.equal(payload.ok,false);
  assert.deepEqual(payload.identity,f.identity);
  assert.deepEqual(payload.target,f.target);
};

test("runtime gate rejects paused/partial/malformed/stale and in-progress control without effects; other team remains live",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const f=await create(root,teams[0]),other=await create(root,teams[1]);
  const path=join(f.dir,"runtime-control.json");
  for(const record of [
    runtimeRecord(f,"paused"),runtimeRecord(f,"partial"),
    {...runtimeRecord(f),incarnationId:other.identity.incarnationId},
    {...runtimeRecord(f),leadSessionId:other.identity.leadSessionId,ownerId:"session:"+other.identity.leadSessionId},
    {...runtimeRecord(f),schemaVersion:2},{...runtimeRecord(f),ownerId:"wrong"},
  ]) {
    await writeRuntime(f,record);
    await assertRuntimeBlocked(await post(f),f);
  }
  await writeFile(path,"{");
  await assertRuntimeBlocked(await post(f),f);
  await rm(path);
  await mkdir(path);
  await assertRuntimeBlocked(await post(f),f);
  await rm(path,{recursive:true});
  await mkdir(path+".lock");
  await assertRuntimeBlocked(await post(f),f);
  await rm(path+".lock",{recursive:true});
  // Legacy caller cannot evade the runtime gate by omitting identity/target.
  await writeRuntime(f,runtimeRecord(f,"paused"));
  const legacy=await post(f,{identity:undefined,target:undefined});
  assert.equal(legacy.status,409);
  assert.equal((await legacy.json()).code,"assignment_runtime_blocked");
  assert.deepEqual(await readTicket(f),f.ticket);
  await assert.rejects(readSidecar(f),{code:"ENOENT"});
  assert.deepEqual(await readMailbox("alice",f.team),[]);
  assert.deepEqual(host.calls.wake,[]);
  const parallel=await post(other);
  assert.equal(parallel.status,200);
  assert.equal((await parallel.json()).delivery.outcome,"woken");
  await writeRuntime(f,runtimeRecord(f,"running",2));
  const resumed=await post(f);
  assert.equal(resumed.status,200);
  assert.equal((await resumed.json()).delivery.outcome,"woken");
  const before=await readSidecar(f), ticket=await readTicket(f);
  await writeRuntime(f,runtimeRecord(f,"paused",3));
  const known=await post(f);
  assert.equal(known.status,200);
  assert.equal((await known.json()).delivery.skipped,"already-delivered");
  assert.deepEqual(await readTicket(f),ticket);
  assert.deepEqual(await readSidecar(f),before);
  assert.equal((await readMailbox("alice",f.team)).length,1);
  assert.equal(host.calls.wake.length,2);
});

test("runtime transition while waiting for mailbox lock does not deliver; durable uncertainty never retries",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const f=await create(root,teams[0]);
  const inbox=join(f.dir,"inboxes");
  await mkdir(inbox);
  await writeFile(join(inbox,"alice.json"),"[]");
  const inboxLock=join(inbox,"alice.json.lock");
  await mkdir(inboxLock);
  const pending=post(f);
  try {
    const deadline=Date.now()+5000;
    let admitted=false;
    while(Date.now()<deadline){
      try{admitted=(await readSidecar(f)).records[0].outcome==="pending-send";}catch{}
      if(admitted)break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.ok(admitted);
    // Simulates a concurrent external control writer, not an in-process
    // runtime-control route (which shares the per-team queue).
    await writeRuntime(f,runtimeRecord(f,"paused"));
  } finally {await rm(inboxLock,{recursive:true,force:true});}
  const refused=await pending;
  assert.equal(refused.status,409);
  assert.equal((await refused.json()).code,"assignment_delivery_uncertain");
  assert.deepEqual(await readMailbox("alice",f.team),[]);
  assert.deepEqual(host.calls.wake,[]);
  const durable=await readSidecar(f);
  assert.equal(durable.records[0].outcome,"pending-send");
  // Resuming cannot turn an unresolved prior attempt into a fresh dispatch.
  await writeRuntime(f,runtimeRecord(f,"running",2));
  const replay=await post(f);
  assert.equal(replay.status,409);
  assert.equal((await replay.json()).code,"assignment_delivery_uncertain");
  assert.deepEqual(await readSidecar(f),durable);
  assert.deepEqual(await readMailbox("alice",f.team),[]);
  assert.deepEqual(host.calls.wake,[]);
});

test("previous definite inbox rejection cannot be manually retried while paused",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const oldMax=process.env.PI_TEAM_MAX_UNREAD;
  process.env.PI_TEAM_MAX_UNREAD="1";
  t.after(()=>{if(oldMax===undefined)delete process.env.PI_TEAM_MAX_UNREAD;else process.env.PI_TEAM_MAX_UNREAD=oldMax;});
  const f=await create(root,teams[0]);
  const dir=join(f.dir,"inboxes"), file=join(dir,"alice.json");
  await mkdir(dir);
  await writeFile(file,JSON.stringify([{id:"fixture-capacity",from:"human",text:"other job",timestamp:new Date().toISOString(),read:false}]));
  const rejected=await post(f);
  assert.equal(rejected.status,200);
  assert.equal((await rejected.json()).delivery.outcome,"failed");
  const before=await readSidecar(f), ticket=await readTicket(f);
  assert.equal(before.records[0].outcome,"failed");
  await writeRuntime(f,runtimeRecord(f,"paused",1));
  await writeFile(file,"[]");
  await assertRuntimeBlocked(await post(f),f);
  assert.deepEqual(await readSidecar(f),before);
  assert.deepEqual(await readTicket(f),ticket);
  assert.deepEqual(host.calls.wake,[]);
  assert.deepEqual(await readMailbox("alice",f.team),[]);
  await writeRuntime(f,runtimeRecord(f,"running",2));
  const retry=await post(f);
  assert.equal(retry.status,200);
  assert.equal((await retry.json()).delivery.outcome,"woken");
  assert.equal((await readSidecar(f)).records[0].assignmentId,before.records[0].assignmentId);
  assert.equal(host.calls.wake.length,1);
});

test("guarded assignment host wake participates in bounded same-team drain; late failure stays uncertain",async t=>{
  const {drainTeamExecutionReservations}=await jiti.import("@/lib/team-engine/teamExecutionReservations.ts");
  const host=fakeHost(),entered=Promise.withResolvers(),release=Promise.withResolvers();
  host.wake=async req=>{
    host.calls.wake.push(req);
    if(req.sessionId==="worker-scope-alpha-1"){entered.resolve();await release.promise;}
    return true;
  };
  const root=await setup(t,host),f=await create(root,teams[0]),other=await create(root,teams[1]);
  const pending=post(f);
  try{
    await Promise.race([entered.promise,pending.then(res=>{throw Error("early assignment response "+res.status);})]);
    // Fixture simulates the durable close step of the runtime controller.
    // The real HTTP assignment route and built-in bus/host boundary are used.
    await writeRuntime(f,runtimeRecord(f,"partial",1));
    assert.deepEqual(await drainTeamExecutionReservations(f.dir,5),{drained:false,pending:1,uncertain:0});
    assert.deepEqual(await drainTeamExecutionReservations(other.dir,0),{drained:true,pending:0,uncertain:0});
    const parallel=await post(other);
    assert.equal(parallel.status,200);
    assert.equal((await parallel.json()).delivery.outcome,"woken");
    const drain=drainTeamExecutionReservations(f.dir,1000);
    release.reject(Error("faux host transport result unknown"));
    assert.deepEqual(await drain,{drained:false,pending:0,uncertain:1});
    const response=await pending;
    assert.equal(response.status,409);
    assert.equal((await response.json()).code,"assignment_delivery_uncertain");
    assert.equal((await readSidecar(f)).records[0].outcome,"pending-send");
    assert.equal((await readMailbox("alice",f.team)).length,1);
    await writeRuntime(f,runtimeRecord(f,"running",2));
    const replay=await post(f);
    assert.equal(replay.status,409);
    assert.equal((await replay.json()).code,"assignment_delivery_uncertain");
    assert.deepEqual(host.calls.wake.map(call=>call.sessionId),["worker-scope-alpha-1","worker-scope-beta-1"]);
    assert.deepEqual(await drainTeamExecutionReservations(f.dir,0),{drained:true,pending:0,uncertain:0});
  }finally{release.resolve();await pending.catch(()=>{});}
});
