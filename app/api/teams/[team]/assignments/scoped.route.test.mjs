import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,readFile,rename,rm,writeFile,readdir,lstat,symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const {POST}=await jiti.import("./route.ts");
const {GET:observeReceipt}=await jiti.import("./receipt/route.ts");
const {GET:observeRecovery}=await jiti.import("./recovery/route.ts");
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
  assert.equal((await readTicket(f)).assignments[0].custody,undefined,"stale registry must not create custody");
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


async function strictPlan(f){
  const path=join(f.dir,"plan.json"),plan=JSON.parse(await readFile(path,"utf8"));
  await writeFile(path,JSON.stringify({...plan,schemaVersion:1,teamName:f.team,revision:1,updatedAt:1,workDir:"/synthetic",
    leaderRuntime:{providerId:"fixture",modelId:"fixture"},tasks:[]}));
}
function observe(f,over={},headers={host:"localhost"}){
  const fields={ticketId:"same-ticket",clientRequestId:"same-request",rowKey:"assign:same-ticket::",action:"assign",
    ...f.identity,name:f.target.name,memberId:f.target.memberId,expectedSessionId:f.target.expectedSessionId??"",...over};
  const query=new URLSearchParams(fields);
  return observeReceipt(new Request(`http://localhost/api/teams/${f.team}/assignments/receipt?${query}`,{headers}),{params:Promise.resolve({team:f.team})});
}
async function observedTree(path){
  const entries=[];
  for(const name of (await readdir(path)).sort()){
    const file=join(path,name),stat=await lstat(file);
    entries.push([name,stat.mtimeMs,stat.size,stat.isDirectory()?await observedTree(file):await readFile(file,"utf8")]);
  }
  return entries;
}
test("real scoped POST durable receipt can be read without a second effect or a current recipient lookup",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const a=await create(root,teams[0]),b=await create(root,teams[1]);
  await strictPlan(a);await strictPlan(b);
  assert.equal((await post(a)).status,200); // simulate lost client response
  const raw=await readSidecar(a),assignment=await readTicket(a),calls=structuredClone(host.calls);
  // A later recipient session replacement must not relabel original scope.
  const life=join(a.dir,"lifecycle.json");
  const current=JSON.parse(await readFile(life,"utf8"));current.members.alice.sessionId="replacement-session";
  await writeFile(life,JSON.stringify(current));
  await writeRuntime(a,runtimeRecord(a,"paused",1)); // readback is not runtime effect admission
  const before=await observedTree(root);
  const response=await observe(a);
  assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");
  const body=await response.json();
  assert.equal(body.state,"confirmed");assert.equal(body.outcome,raw.records[0].outcome);
  assert.deepEqual(body.target,a.target);
  assert.deepEqual(body.receipt,{assignmentId:assignment.assignments[0].id,status:assignment.assignments[0].status,updatedAt:assignment.assignments[0].updatedAt});
  assert.doesNotMatch(JSON.stringify(body),/replacement-session|\/synthetic|job-scope|wakeAttemptId|"note"|"error"/);
  assert.deepEqual(host.calls,calls);
  assert.deepEqual(await observedTree(root),before);
  for(const over of [{rowKey:"assign:same-ticket:wrong:"},{memberId:"wrong"},{expectedSessionId:"replacement-session"},{action:"reassign"},{clientRequestId:"wrong"}]){
    const wrong=await observe(a,over);assert.equal(wrong.status,200);assert.equal((await wrong.json()).state,"unconfirmed");
  }
  assert.equal((await (await observe(b)).json()).state,"unconfirmed");
  assert.equal((await observe(a,{}, {host:"localhost",origin:"https://attacker.invalid"})).status,403);
  const replacement=await create(root,teams[0],2);await strictPlan(replacement);
  assert.equal((await observe(a)).status,409);
  assert.equal((await (await observe(replacement)).json()).state,"unconfirmed");
});

test("held/pending, failed, missing and corrupt evidence never become confirmed or replay",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const a=await create(root,teams[0]);
  await strictPlan(a);
  // Force actual host-delivery uncertainty after the durable pending intent.
  host.wake=async req=>{host.calls.wake.push(req);throw Error("fixture transport uncertain after handoff");};
  // A parked/no wake path can still buffer; use the actual recorded dispatch
  // then replace only synthetic sidecar outcome to cover all read states.
  await post(a);
  const path=join(a.dir,"tickets","same-ticket.dispatch.json"),original=await readSidecar(a);
  const calls=structuredClone(host.calls);
  for(const state of ["pending-send","failed"]){
    await writeFile(path,JSON.stringify({records:[{...original.records[0],outcome:state}]}));
    const response=await observe(a);assert.equal(response.status,200);
    const body=await response.json();assert.equal(body.state,"unconfirmed");assert.equal(body.reason,state);
    assert.equal(body.receipt,undefined);
  }
  await writeFile(path,JSON.stringify({records:[{...original.records[0],outcome:"prepared",prepared:{before:"a".repeat(64),after:"b".repeat(64),assignedAt:1,replacedAt:null}}]}));
  assert.equal((await (await observe(a)).json()).reason,"prepared");
  await writeFile(path,JSON.stringify({records:[...original.records,...original.records]}));
  assert.equal((await observe(a)).status,503);
  await writeFile(path,JSON.stringify(original));
  const marker=join(a.dir,"tickets",".lifecycle.json");
  await writeFile(marker,JSON.stringify({generation:1,deleted:true}));
  assert.equal((await observe(a)).status,503);
  await rm(marker);
  await rm(path);
  assert.equal((await (await observe(a)).json()).reason,"missing");
  if(process.platform!=="win32"){
    const outside=join(root,"foreign.json");await writeFile(outside,JSON.stringify(original));await symlink(outside,path);
    assert.equal((await observe(a)).status,503);
  }
  assert.deepEqual(host.calls,calls);
});


test("actual admitted host wake pending is observable without touching the in-flight operation",async t=>{
  const host=fakeHost(),entered=Promise.withResolvers(),release=Promise.withResolvers();
  host.wake=async req=>{host.calls.wake.push(req);entered.resolve();await release.promise;throw Error("fixture transport unknown");};
  const root=await setup(t,host),f=await create(root,teams[0]);await strictPlan(f);
  const work=post(f);
  try{
    await Promise.race([entered.promise,work.then(res=>{throw Error("early response "+res.status);})]);
    const before=await observedTree(root),observed=await observe(f);
    assert.equal(observed.status,200);assert.equal((await observed.json()).reason,"pending-send");
    assert.deepEqual(await observedTree(root),before);
    assert.equal(host.calls.wake.length,1);
    release.resolve();
    const rejected=await work;assert.equal(rejected.status,409);
    assert.equal((await rejected.json()).code,"assignment_delivery_uncertain");
    assert.equal((await (await observe(f)).json()).reason,"pending-send");
    assert.equal(host.calls.wake.length,1);
  }finally{release.resolve();await work.catch(()=>{});}
});
test("reassign readback checks the exact displaced assignment revision without repeating action",async t=>{
  const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0]);await strictPlan(f);
  const ticket={...f.ticket,assignments:[{id:"old",assignee:"former-member",status:"pending",createdAt:7,updatedAt:7}]};
  await writeFile(join(f.dir,"tickets","same-ticket.json"),JSON.stringify(ticket));
  const postResult=await post(f,{assignmentId:"old",expectedUpdatedAt:7,clientRequestId:"reassign-request"});
  assert.equal(postResult.status,200);
  const before=await readTicket(f),calls=structuredClone(host.calls);
  const request={action:"reassign",clientRequestId:"reassign-request",rowKey:"reassign:same-ticket:old:7"};
  const confirmed=await observe(f,request);assert.equal(confirmed.status,200);assert.equal((await confirmed.json()).state,"confirmed");
  const wrong=await observe(f,{...request,rowKey:"reassign:same-ticket:old:8"});
  assert.equal((await wrong.json()).reason,"operation-mismatch");
  assert.deepEqual(await readTicket(f),before);assert.deepEqual(host.calls,calls);
});

test("a true guarded wake acknowledgement after durable pause is not confirmed by an old epoch",async t=>{
 const {drainTeamExecutionReservations}=await jiti.import("@/lib/team-engine/teamExecutionReservations.ts");
 const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0]);
 const entered=Promise.withResolvers(),release=Promise.withResolvers();
 host.wake=async req=>{host.calls.wake.push(req);entered.resolve();await release.promise;return true;};
 const flight=post(f);
 try{
   await Promise.race([entered.promise,flight.then(r=>{throw Error("early "+r.status);})]);
   const held=await readMailbox("alice",f.team);assert.equal(held.length,1);assert.equal(typeof held[0].wakeAttemptId,"string");
   await writeRuntime(f,runtimeRecord(f,"partial",1));
   const drain=drainTeamExecutionReservations(f.dir,1000);
   release.resolve();
   const response=await flight;assert.equal(response.status,409);
   assert.equal((await response.json()).code,"assignment_delivery_uncertain");
   assert.deepEqual(await drain,{drained:false,pending:0,uncertain:1});
   assert.deepEqual(await readMailbox("alice",f.team),held);
   assert.equal((await readSidecar(f)).records[0].outcome,"pending-send");
   await writeRuntime(f,runtimeRecord(f,"running",2));
   const duplicate=await post(f);assert.equal(duplicate.status,409);
   assert.equal(host.calls.wake.length,1);
 }finally{release.resolve();await flight.catch(()=>{});}
});

test("scoped desktop assign persists original tracked custody, never binds replay to a replacement",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const f=await create(root,teams[0]);
  const lifecycle=engine.getLifecycle(f.team,host);
  const executionId="b3e0f8b5-7cf0-4564-adf6-5b62ec968bd4";
  await lifecycle.adopt("alice",{sessionId:f.target.expectedSessionId,executionId});
  const response=await post(f);
  assert.equal(response.status,200);
  const original=(await readTicket(f)).assignments[0];
  assert.equal(original.custody.sessionId,f.target.expectedSessionId);
  assert.equal(original.custody.executionId,executionId);
  assert.deepEqual((await readSidecar(f)).records[0].custody,original.custody);
  await lifecycle.adopt("alice",{sessionId:"replacement",executionId:"66f46cfb-3a10-4b5d-947c-10e355f44081"});
  assert.equal((await post(f,{target:{...f.target,expectedSessionId:"replacement"}})).status,409);
  assert.deepEqual((await readTicket(f)).assignments[0],original);
  assert.equal(host.calls.wake.length,1);
});

test("explicit same-name custody recovery creates a new attempt, historical receipt and restart replay remain read-only",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const f=await create(root,teams[0]);
  const lifecycle=engine.getLifecycle(f.team,host);
  await lifecycle.adopt("alice",{sessionId:f.target.expectedSessionId,executionId:"2a6f2bde-244e-4c6f-b6a8-52923692f584"});
  assert.equal((await post(f)).status,200);
  await strictPlan(f);
  const old=(await readTicket(f)).assignments[0];
  const base={clientRequestId:"recover",assignmentId:old.id,expectedUpdatedAt:old.updatedAt,recoverCustody:true};
  // A same-session, same-execution pending assignment is not recoverable.
  assert.equal((await post(f,base)).status,409);
  await lifecycle.adopt("alice",{sessionId:"replacement",executionId:"4ca6b279-1853-49eb-9373-fe5ce5a104fc"});
  const recovery={...base,target:{...f.target,expectedSessionId:"replacement"}};
  assert.equal((await post(f,{...recovery,recoverCustody:undefined})).status,409);
  const result=await post(f,recovery);
  assert.equal(result.status,200,JSON.stringify(await result.clone().json()));
  const body=await result.json();
  assert.equal(body.recoverCustody,true);
  const ticket=await readTicket(f);
  assert.equal(ticket.assignments[0].status,"ended");
  assert.equal(ticket.assignments[0].outcome,"cancelled");
  assert.notEqual(ticket.assignments[1].id,old.id);
  assert.equal(ticket.assignments[1].custody.sessionId,"replacement");
  assert.equal((await readSidecar(f)).records[1].recoverCustody,true);
  const observation={clientRequestId:"recover",action:"reassign",rowKey:`reassign:same-ticket:${old.id}:${old.updatedAt}`,expectedSessionId:"replacement"};
  const wrong=await observe(f,observation);
  assert.equal((await wrong.json()).state,"unconfirmed");
  const readback=await observe(f,{...observation,recoverCustody:"1"});
  assert.equal(readback.status,200);
  const evidence=await readback.json();
  assert.equal(evidence.state,"confirmed");
  assert.equal(evidence.recoverCustody,true);
  assert.equal(evidence.receipt.assignmentId,ticket.assignments[1].id);
  assert.equal(host.calls.wake.length,2);
  engine.dropBus(f.team);engine.dropLifecycle(f.team);
  const retry=await post(f,recovery);
  assert.equal(retry.status,200);
  assert.equal((await retry.json()).delivery.skipped,"already-delivered");
  assert.equal((await post(f,{...recovery,recoverCustody:undefined})).status,409);
  assert.equal(host.calls.wake.length,2);
  assert.deepEqual(await readTicket(f),ticket);
});

test("explicit recovery supports an unbound legacy pending row but blocks any unresolved ticket delivery",async t=>{
  const host=fakeHost(),root=await setup(t,host);
  const legacy=await create(root,teams[0]), blocked=await create(root,teams[1]);
  const old={id:"legacy",assignee:"alice",status:"pending",createdAt:1,updatedAt:1};
  await writeFile(join(legacy.dir,"tickets","same-ticket.json"),JSON.stringify({...legacy.ticket,assignments:[old]}));
  await engine.getLifecycle(legacy.team,host).adopt("alice",{sessionId:legacy.target.expectedSessionId,executionId:"857b5550-8905-4740-87aa-d9689fc7b0b9"});
  assert.equal((await post(legacy,{assignmentId:"legacy",expectedUpdatedAt:1,recoverCustody:true})).status,200);
  const fixed=await readTicket(legacy);
  assert.equal(fixed.assignments[0].status,"ended");
  assert.equal(fixed.assignments[0].custody,undefined);
  assert.ok(fixed.assignments[1].custody?.executionId);

  host.wake=async()=>{throw Error("unknown transport");};
  const attempted=await post(blocked);
  assert.equal(attempted.status,409);
  assert.equal((await readSidecar(blocked)).records[0].outcome,"pending-send");
  const unresolved=await readTicket(blocked);
  // Simulate an older tool or manual operator marking the old row ended.
  unresolved.assignments[0].status="ended";
  unresolved.assignments[0].outcome="cancelled";
  await writeFile(join(blocked.dir,"tickets","same-ticket.json"),JSON.stringify(unresolved));
  const next=await post(blocked,{clientRequestId:"different"});
  assert.equal(next.status,409);
  assert.equal((await next.json()).code,"assignment_delivery_uncertain");
  assert.deepEqual(await readTicket(blocked),unresolved);
  assert.equal((await readSidecar(blocked)).records.length,1);
});

test("recovery availability is exact and read-only, only current explicit recoverable pending row is listed",async t=>{
  const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0]);
  await strictPlan(f);
  const lifecycle=engine.getLifecycle(f.team,host);
  await lifecycle.adopt("alice",{sessionId:f.target.expectedSessionId,executionId:"5de8402a-ec6d-4f83-9f74-32a78ff8a361"});
  assert.equal((await post(f)).status,200);
  const old=(await readTicket(f)).assignments[0];
  const get=(identity=f.identity,headers={host:"localhost"})=>observeRecovery(
    new Request(`http://localhost/api/teams/${f.team}/assignments/recovery?${new URLSearchParams(identity)}`,{headers}),{params:Promise.resolve({team:f.team})});
  assert.equal((await get({...f.identity,leadSessionId:"foreign"})).status,409);
  let result=await get();
  assert.equal(result.status,200);assert.deepEqual((await result.json()).candidates,[]);
  await lifecycle.adopt("alice",{sessionId:"replacement",executionId:"07a28284-ffd2-4c65-a26b-8a78c4a8a7d2"});
  const before=await observedTree(root),calls=structuredClone(host.calls);
  result=await get();assert.equal(result.status,200,JSON.stringify(await result.clone().json()));
  const envelope=await result.json();
  const candidate={ticketId:f.ticket.id,assignmentId:old.id,expectedUpdatedAt:old.updatedAt,subject:f.ticket.subject,
    target:{...f.target,expectedSessionId:"replacement"},rowKey:`reassign:${f.ticket.id}:${old.id}:${old.updatedAt}`};
  assert.deepEqual(envelope,{team:f.team,identity:f.identity,candidates:[candidate]});
  assert.deepEqual(await observedTree(root),before);assert.deepEqual(host.calls,calls);
  // A historic closed-but-running prerequisite cannot authorize custody
  // recovery, even though the candidate's exact new owner is otherwise valid.
  const parentPath=join(f.dir,"tickets","legacy-dep.json");
  const parent={...f.ticket,id:"legacy-dep",status:"ended",assignments:[{id:"unfinished",assignee:"retired",status:"running",createdAt:1,updatedAt:1}]};
  await writeFile(parentPath,JSON.stringify(parent));
  const dependent={...await readTicket(f),dependsOn:["legacy-dep"]};
  await writeFile(join(f.dir,"tickets","same-ticket.json"),JSON.stringify(dependent));
  const blockedTree=await observedTree(root),journalBefore=await readSidecar(f);
  const revisionBefore=await engine.readTicketsRevision(f.team);
  result=await get();assert.equal(result.status,200);assert.deepEqual((await result.json()).candidates,[]);
  assert.deepEqual(await observedTree(root),blockedTree);
  const blocked=await post(f,{clientRequestId:"blocked-recovery",assignmentId:candidate.assignmentId,expectedUpdatedAt:candidate.expectedUpdatedAt,target:candidate.target,recoverCustody:true});
  assert.equal(blocked.status,409);
  // Acquiring/releasing the existing real list lock changes directory
  // metadata; no actual ticket, journal, revision or host effect changes.
  assert.deepEqual(await readTicket(f),dependent);
  assert.deepEqual(JSON.parse(await readFile(parentPath,"utf8")),parent);
  assert.deepEqual(await readSidecar(f),journalBefore);
  assert.equal(await engine.readTicketsRevision(f.team),revisionBefore);
  assert.deepEqual(host.calls,calls);
  // Independent work must not be recovered onto a member whose other
  // historical ticket still records a running assignment.
  const independent={...dependent,dependsOn:[]};
  parent.assignments[0]={...parent.assignments[0],assignee:"alice"};
  await writeFile(parentPath,JSON.stringify(parent));
  await writeFile(join(f.dir,"tickets","same-ticket.json"),JSON.stringify(independent));
  const occupiedTree=await observedTree(root);
  result=await get();assert.equal(result.status,200);assert.deepEqual((await result.json()).candidates,[]);
  assert.deepEqual(await observedTree(root),occupiedTree);
  const occupied=await post(f,{clientRequestId:"occupied-recovery",assignmentId:candidate.assignmentId,expectedUpdatedAt:candidate.expectedUpdatedAt,target:candidate.target,recoverCustody:true});
  assert.equal(occupied.status,409);
  assert.deepEqual(await readTicket(f),independent);
  assert.deepEqual(JSON.parse(await readFile(parentPath,"utf8")),parent);
  assert.deepEqual(await readSidecar(f),journalBefore);
  assert.equal(await engine.readTicketsRevision(f.team),revisionBefore);
  assert.deepEqual(host.calls,calls);
  // Only in this synthetic fixture, settle the old assignment explicitly.
  // Cancellation is a legitimate closure; it is not a success assertion.
  parent.assignments[0]={...parent.assignments[0],status:"ended",outcome:"cancelled"};
  await writeFile(parentPath,JSON.stringify(parent));
  result=await get();assert.equal(result.status,200);assert.deepEqual((await result.json()).candidates,[candidate]);
  await writeRuntime(f,runtimeRecord(f,"paused",1));
  assert.equal((await get()).status,409);
  await writeRuntime(f,runtimeRecord(f,"running",2));
  // Existing real commit path repeats every guard; use candidate's exact fields.
  const accepted=await post(f,{clientRequestId:"explicit-recovery",assignmentId:candidate.assignmentId,expectedUpdatedAt:candidate.expectedUpdatedAt,target:candidate.target,recoverCustody:true});
  assert.equal(accepted.status,200);
  result=await get();assert.equal(result.status,200);assert.deepEqual((await result.json()).candidates,[]);
});

test("availability never lists stale registry, unresolved journal or dependency-blocked custody",async t=>{
  const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0]);await strictPlan(f);
  const lifecycle=engine.getLifecycle(f.team,host);
  await lifecycle.adopt("alice",{sessionId:f.target.expectedSessionId,executionId:"187754a1-19c4-408f-bf54-bb4593fb5036"});
  const get=()=>observeRecovery(new Request(`http://localhost/api/teams/${f.team}/assignments/recovery?${new URLSearchParams(f.identity)}`,{headers:{host:"localhost"}}),{params:Promise.resolve({team:f.team})});
  const old={id:"legacy",assignee:"alice",status:"pending",createdAt:1,updatedAt:1};
  const path=join(f.dir,"tickets","same-ticket.json");
  await writeFile(path,JSON.stringify({...f.ticket,assignments:[old],dependsOn:["missing"]}));
  assert.deepEqual((await (await get()).json()).candidates,[]);
  await writeFile(path,JSON.stringify({...f.ticket,assignments:[old]}));
  const journal=join(f.dir,"tickets","same-ticket.dispatch.json");
  await writeFile(journal,JSON.stringify({records:[{clientRequestId:"unknown",ticketId:f.ticket.id,assignmentId:"legacy",toMember:"alice",action:"assign",replacedAssignmentId:"",expectedUpdatedAt:null,note:"",outcome:"pending-send"}]}));
  assert.deepEqual((await (await get()).json()).candidates,[]);
  await writeFile(journal,"not-json");
  assert.equal((await get()).status,503);
  await writeFile(journal,JSON.stringify({records:[]}));
  const life=JSON.parse(await readFile(join(f.dir,"lifecycle.json"),"utf8"));
  life.members.alice.generation++;
  await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(life));
  assert.deepEqual((await (await get()).json()).candidates,[]);
  assert.equal(host.calls.wake.length,0);
});

async function scopedTicketTool(f,agentName,sessionId,host){
  const {createTeamRuntime,registerTeamTools}=await jiti.import("@/lib/team-engine/teamTools.ts");
  const {asCompatApi}=await jiti.import("@/lib/team-engine/compat.ts");
  const runtime=createTeamRuntime(host,{agentName,teamName:f.team},{getSessionInfo:()=>({sessionId,cwd:f.dir})});
  const defs=new Map();
  registerTeamTools(asCompatApi({registerTool:def=>defs.set(def.name,def),registerCommand(){},on(){},appendEntry(){}}),runtime);
  return {runtime,call:params=>defs.get("team_ticket").execute("fixture-ticket",{team_name:f.team,...params})};
}
async function holdAssignmentInbox(f){
  const inbox=join(f.dir,"inboxes");
  await mkdir(inbox,{recursive:true});
  await writeFile(join(inbox,"alice.json"),"[]");
  const lock=join(inbox,"alice.json.lock");
  await mkdir(lock);
  return async()=>rm(lock,{recursive:true,force:true});
}
async function waitPendingAssignment(f,flight){
  const deadline=Date.now()+5000;
  while(Date.now()<deadline){
    try {if((await readSidecar(f)).records[0].outcome==="pending-send")return (await readTicket(f)).assignments[0];}catch{}
    const early=await Promise.race([flight.then(response=>({response})),new Promise(ok=>setTimeout(()=>ok(null),10))]);
    if(early)throw Error("Early assignment response "+early.response.status);
  }
  throw Error("Pending assignment not observed");
}

test("lead cannot cancel an admitted unresolved assignment while delivery waits on actual mailbox lock",async t=>{
  const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0]);
  await engine.getLifecycle(f.team,host).adopt("alice",{sessionId:f.target.expectedSessionId,executionId:"f35eef00-2cff-4fb4-8c65-08176fcc8941"});
  const lead=await scopedTicketTool(f,"team-lead",f.identity.leadSessionId,host);
  t.after(()=>lead.runtime.dispose());
  const release=await holdAssignmentInbox(f),flight=post(f);
  try{
    const assignment=await waitPendingAssignment(f,flight);
    const cancel={operation:"progress",ticket_id:f.ticket.id,assignment_id:assignment.id,status:"ended",outcome:"cancelled"};
    const denied=await lead.call(cancel);
    assert.equal(denied.isError,true,"unresolved delivery must not be falsely cancelled");
    assert.equal((await readTicket(f)).assignments[0].status,"pending");
    await release();
    assert.equal((await flight).status,200);
    assert.equal(host.calls.wake.length,1);
    assert.notEqual((await lead.call(cancel)).isError,true,"explicit cancellation allowed after confirmed delivery");
    assert.equal((await readTicket(f)).assignments[0].status,"ended");
  }finally{await release();await flight.catch(()=>{});}
});

test("actual worker progress while dispatch queues stops stale wake without fabricating a delivery outcome",async t=>{
  const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0]);
  await engine.getLifecycle(f.team,host).adopt("alice",{sessionId:f.target.expectedSessionId,executionId:"1417dc2d-5c59-4aeb-9ce8-136858a6a27d"});
  const worker=await scopedTicketTool(f,"alice",f.target.expectedSessionId,host);
  t.after(()=>worker.runtime.dispose());
  const release=await holdAssignmentInbox(f),flight=post(f);
  try{
    const assignment=await waitPendingAssignment(f,flight);
    assert.notEqual((await worker.call({operation:"progress",ticket_id:f.ticket.id,assignment_id:assignment.id,status:"running"})).isError,true);
    await release();
    const result=await flight;
    assert.equal(result.status,409);
    assert.equal((await result.json()).code,"assignment_delivery_uncertain");
    assert.equal((await readTicket(f)).assignments[0].status,"running");
    assert.equal((await readSidecar(f)).records[0].outcome,"pending-send");
    assert.equal(host.calls.wake.length,0);
    assert.deepEqual(await readMailbox("alice",f.team),[]);
    assert.equal((await post(f)).status,409);
  }finally{await release();await flight.catch(()=>{});}
});

test("real worker progress after admitted host wake still permits historical confirmed delivery receipt",async t=>{
  const host=fakeHost(),root=await setup(t,host),f=await create(root,teams[0]);
  await engine.getLifecycle(f.team,host).adopt("alice",{sessionId:f.target.expectedSessionId,executionId:"a92f9207-89f0-4a46-ab2a-2218d07aba5b"});
  const worker=await scopedTicketTool(f,"alice",f.target.expectedSessionId,host);
  t.after(()=>worker.runtime.dispose());
  host.wake=async req=>{
    host.calls.wake.push(req);
    const assignment=(await readTicket(f)).assignments[0];
    assert.notEqual((await worker.call({operation:"progress",ticket_id:f.ticket.id,assignment_id:assignment.id,status:"running"})).isError,true);
    return true;
  };
  const result=await post(f);
  assert.equal(result.status,200);
  assert.equal((await result.json()).delivery.outcome,"woken");
  assert.equal((await readTicket(f)).assignments[0].status,"running");
  assert.equal((await readSidecar(f)).records[0].outcome,"woken");
  assert.equal(host.calls.wake.length,1);
  assert.equal((await post(f)).status,200);
  assert.equal(host.calls.wake.length,1);
});
