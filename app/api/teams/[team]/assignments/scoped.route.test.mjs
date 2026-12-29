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
