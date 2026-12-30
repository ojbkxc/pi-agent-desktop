import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const route=await jiti.import("./route.ts");
const engine=await jiti.import("@/lib/team-engine/index.ts");
const {enqueueTeamMutation}=await jiti.import("@/lib/agent-teams-swimlane-store.ts");

const team="revive-team";
const qa={name:"qa",memberId:"m-qa",expectedSessionId:"s-qa"};
const carol={name:"carol",memberId:"p-carol",expectedSessionId:"s-carol"};
function identityOf(config) {
  return {incarnationId:createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex"),leadSessionId:config.leadSessionId};
}
function setupHost(overrides={}) {
  const calls={revive:[],start:[],get:[]};
  const live=new Set();
  const host={kind:"subagent",calls,
    async start(req){calls.start.push(req);throw Error("No fresh start in revive API");},
    async revive(req){calls.revive.push(req);live.add(req.sessionId);return {sessionId:req.sessionId,sessionFile:req.sessionFile,status:"running",teamName:req.teamName,agentName:req.agentName};},
    async get(id){calls.get.push(id);return live.has(id)?{sessionId:id,status:"running"}:null;},
    async stop(){throw Error("No stop during revive");},
    async steer(){throw Error("No steer during revive");},
    async wake(){throw Error("No wake during revive");},
    onFinish(){return ()=>{};},
    ...overrides};
  return host;
}
async function fixture(t,host=setupHost()) {
  const root=await mkdtemp(join(tmpdir(),"scoped-revive-"));
  const oldDir=process.env.PI_TEAM_DIR, oldTtl=process.env.PI_TEAM_IDLE_TTL_MS, oldPersist=process.env.PI_TEAM_PERSIST_LIFECYCLE;
  const oldHost=engine.getInjectedHost();
  process.env.PI_TEAM_DIR=root;
  process.env.PI_TEAM_IDLE_TTL_MS="0";
  process.env.PI_TEAM_PERSIST_LIFECYCLE="1";
  engine.setInjectedHost(host);
  engine.dropLifecycle(team);
  const dir=join(root,team);
  await mkdir(dir);
  const config={name:team,createdAt:1,leadSessionId:"lead",leadAgentId:"lead-id",members:[
    {name:"team-lead",agentId:"lead-id",sessionId:"lead",joinedAt:1,cwd:root},
    {name:"qa",agentId:"m-qa",joinedAt:1,cwd:root},
  ]};
  const identity=identityOf(config);
  const plan={planId:"p1",incarnationId:identity.incarnationId,sessionId:identity.leadSessionId,
    state:"running",createdAt:1,members:[{id:"p-carol",name:"carol"}],tasks:[],
    approvedSnapshot:{members:[{id:"p-carol",name:"carol"}]},
    launch:{status:"running",memberIds:{carol:"s-carol"}}};
  const lifecycle={version:1,members:{
    qa:{name:"qa",status:"parked",sessionId:"s-qa",generation:3,updatedAt:1,circuitBroken:true,consecutiveFailures:3},
    carol:{name:"carol",status:"aborted",sessionId:"s-carol",generation:7,updatedAt:1},
  }};
  await writeFile(join(dir,"config.json"),JSON.stringify(config));
  await writeFile(join(dir,"plan.json"),JSON.stringify(plan));
  await writeFile(join(dir,"lifecycle.json"),JSON.stringify(lifecycle));
  t.after(async()=>{
    engine.dropLifecycle(team);engine.dropBus(team);engine.setInjectedHost(oldHost);
    for(const [key,value] of [["PI_TEAM_DIR",oldDir],["PI_TEAM_IDLE_TTL_MS",oldTtl],["PI_TEAM_PERSIST_LIFECYCLE",oldPersist]]) {
      if(value===undefined)delete process.env[key];else process.env[key]=value;
    }
    await rm(root,{recursive:true,force:true});
  });
  return {dir,config,identity,plan,lifecycle,host};
}
function post(body) {
  return route.POST(new Request(`http://localhost/api/teams/${team}/members`,{
    method:"POST",headers:{"content-type":"application/json",host:"localhost"},body:JSON.stringify(body),
  }),{params:Promise.resolve({team})});
}
const request=(identity,targets=[qa])=>({action:"revive",names:targets.map(t=>t.name),resetCircuit:true,identity,targets});
const readLife=async dir=>JSON.parse(await readFile(join(dir,"lifecycle.json"),"utf8"));
test("scoped revival rejects malformed/duplicate/missing scope and incorrect target/session before any effect",async t=>{
  const f=await fixture(t);
  const before=await readFile(join(f.dir,"lifecycle.json"),"utf8");
  for(const body of [
    {...request(f.identity),targets:undefined},
    {...request(f.identity),identity:undefined},
    {...request(f.identity),resetCircuit:"true"},
    {...request(f.identity),names:["qa","qa"],targets:[qa,qa]},
    {...request(f.identity),targets:[{...qa,expectedSessionId:undefined}]},
  ]) assert.equal((await post(body)).status,400);
  for(const body of [
    request({...f.identity,incarnationId:"stale"}),
    request(f.identity,[{...qa,memberId:"p-carol"}]),
    request(f.identity,[{...qa,expectedSessionId:"another"}]),
    request(f.identity,[{...carol,expectedSessionId:null}]),
  ]){
    const response=await post(body);
    assert.equal(response.status,409);
    const result=await response.json();
    assert.equal(result.code,"team_scope_changed");
    assert.equal(result.results[0].status,"failed");
    assert.equal(result.results[0].sessionId,undefined);
  }
  assert.equal(await readFile(join(f.dir,"lifecycle.json"),"utf8"),before);
  assert.deepEqual(f.host.calls.revive,[]);
  assert.deepEqual(f.host.calls.start,[]);
});
test("plan-only stale approved ID or launch session rejects without host call",async t=>{
  const f=await fixture(t);
  for(const plan of [
    {...f.plan, state:"draft"},
    {...f.plan, approvedSnapshot:{members:[{id:"old-carol",name:"carol"}]}},
    {...f.plan, launch:{status:"running",memberIds:{carol:"another-session"}}},
  ]){
    await writeFile(join(f.dir,"plan.json"),JSON.stringify(plan));
    const response=await post(request(f.identity,[carol]));
    assert.equal(response.status,409);
    const body=await response.json();
    assert.equal(body.code,"team_scope_changed");
    assert.equal(body.results[0].status,"failed");
  }
  assert.deepEqual(f.host.calls.revive,[]);
});
test("real scoped route revives exact config and plan-only targets and returns actual scoped receipts",async t=>{
  const f=await fixture(t);
  const response=await post(request(f.identity,[qa,carol]));
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.team,team);assert.equal(result.action,"revive");assert.deepEqual(result.identity,f.identity);
  assert.deepEqual(result.results.map(r=>({name:r.name,memberId:r.memberId,expectedSessionId:r.expectedSessionId,status:r.status,sessionId:r.sessionId})),
    [qa,carol].map(r=>({...r,status:"revived",sessionId:r.expectedSessionId})));
  assert.deepEqual(f.host.calls.revive.map(r=>[r.teamName,r.agentName,r.sessionId]),
    [[team,"qa","s-qa"],[team,"carol","s-carol"]]);
  assert.deepEqual(f.host.calls.start,[]);
  const lifecycle=await readLife(f.dir);
  assert.equal(lifecycle.members.qa.generation,5);assert.equal(lifecycle.members.qa.circuitBroken,false);
  assert.equal(lifecycle.members.carol.generation,9);
  assert.equal(lifecycle.members.qa.scopedReviveIntent,undefined);
  assert.equal(lifecycle.members.carol.scopedReviveIntent,undefined);
  const repeated=await post(request(f.identity,[qa]));
  assert.equal(repeated.status,200);
  assert.equal(f.host.calls.revive.length,2); // verified already live; no new host effect
});
test("unknown transport must persist intent, refuse duplicate after lifecycle registry restart, and never fall through",async t=>{
  const host=setupHost();
  host.revive=async req=>{host.calls.revive.push(req);throw Error("transport lost after send");};
  const f=await fixture(t,host);
  const first=await post(request(f.identity));
  assert.equal(first.status,409);
  const a=await first.json();
  assert.equal(a.code,"revive_outcome_uncertain");assert.equal(a.results[0].status,"uncertain");
  assert.equal(a.results[0].sessionId,undefined);
  const persisted=await readLife(f.dir);
  assert.ok(persisted.members.qa.scopedReviveIntent.id);
  assert.equal(persisted.members.qa.generation,4);
  assert.equal(persisted.members.qa.status,"parked");
  engine.dropLifecycle(team);
  const second=await post(request(f.identity));
  assert.equal(second.status,409);
  assert.equal((await second.json()).results[0].status,"uncertain");
  const legacy=await post({action:"revive",names:["qa"],resetCircuit:true});
  assert.equal(legacy.status,409);
  assert.equal(host.calls.revive.length,1);
  assert.deepEqual(host.calls.start,[]);
  assert.deepEqual(await readLife(f.dir),persisted);
});
test("missing/foreign revival receipt never becomes a fabricated session",async t=>{
  const host=setupHost();
  host.revive=async req=>{host.calls.revive.push(req);return req.agentName==="qa"
    ? {status:"running"} : {sessionId:"foreign",status:"running"};};
  const f=await fixture(t,host);
  const response=await post(request(f.identity,[qa,carol]));
  assert.equal(response.status,409);
  const result=await response.json();
  assert.deepEqual(result.results.map(r=>r.status),["uncertain","uncertain"]);
  assert.ok(result.results.every(r=>r.sessionId===undefined));
  const life=await readLife(f.dir);
  assert.equal(life.members.qa.sessionId,"s-qa");
  assert.equal(life.members.carol.sessionId,"s-carol");
  assert.ok(life.members.qa.scopedReviveIntent);
  assert.ok(life.members.carol.scopedReviveIntent);
  assert.equal(host.calls.revive.length,2);
});
test("same-name recreation while host request is in flight cannot modify replacement lifecycle",async t=>{
  const host=setupHost();
  const f=await fixture(t,host);
  const replacementConfig={...f.config,createdAt:2};
  const replacementLife={version:1,members:{qa:{name:"qa",sessionId:"replacement",status:"running",generation:1,updatedAt:2}}};
  host.revive=async req=>{
    host.calls.revive.push(req);
    await writeFile(join(f.dir,"config.json"),JSON.stringify(replacementConfig));
    await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(replacementLife));
    engine.dropLifecycle(team);
    engine.getLifecycle(team,host);
    return {sessionId:req.sessionId,status:"running"};
  };
  const response=await post(request(f.identity));
  assert.equal(response.status,409);
  const body=await response.json();
  assert.equal(body.results[0].status,"uncertain");
  assert.equal(body.results[0].sessionId,undefined);
  assert.deepEqual(await readLife(f.dir),replacementLife);
  assert.deepEqual(JSON.parse(await readFile(join(f.dir,"config.json"),"utf8")),replacementConfig);
  assert.equal(host.calls.revive.length,1);
});
test("scope and generation are rechecked after waiting in team mutation queue",async t=>{
  const f=await fixture(t);
  const entered=Promise.withResolvers(), unblock=Promise.withResolvers();
  const blocker=enqueueTeamMutation(`team:${f.dir}`,async()=>{entered.resolve();await unblock.promise;});
  await entered.promise;
  const registry=engine.getLifecycle(team,f.host);
  const seen=Promise.withResolvers();
  const get=registry.get.bind(registry);
  registry.get=async name=>{const result=await get(name);seen.resolve();return result;};
  const pending=post(request(f.identity));
  try {
    await seen.promise;
    await registry.adopt("qa",{sessionId:"new-same-name-session"});
  } finally {unblock.resolve();await blocker;}
  const response=await pending;
  assert.equal(response.status,409);
  assert.equal((await response.json()).results[0].status,"failed");
  assert.deepEqual(f.host.calls.revive,[]);
  assert.equal((await readLife(f.dir)).members.qa.sessionId,"new-same-name-session");
});
test("active lifecycle snapshot without a matching host receipt is unknown, not a fresh revive",async t=>{
  const f=await fixture(t);
  const registry=engine.getLifecycle(team,f.host);
  await registry.markIdle("qa");
  const response=await post(request(f.identity));
  assert.equal(response.status,409);
  const result=await response.json();
  assert.equal(result.results[0].status,"uncertain");
  assert.equal(result.results[0].sessionId,undefined);
  assert.deepEqual(f.host.calls.revive,[]);
  assert.deepEqual(f.host.calls.start,[]);
});
for(const phase of ["admission","receipt"]) {
  test(`scope guard rechecks after temp write at ${phase} rename`,async t=>{
    const f=await fixture(t);
    const lifecycle=engine.getLifecycle(team,f.host);
    const entry=await lifecycle.get("qa");
    const replacement={version:1,members:{qa:{name:"qa",status:"running",sessionId:"replacement",generation:1,updatedAt:2}}};
    let observed=false;
    await assert.rejects(lifecycle.ensureLive("qa",{resetCircuit:true,scope:{
      expectedSessionId:entry.sessionId,expectedGeneration:entry.generation,expectedStatus:entry.status,
      async assertCurrent(){
        const files=(await readdir(f.dir)).filter(name=>name.startsWith("lifecycle.json.")&&name.endsWith(".tmp"));
        if(files.length===0)return;
        const expectedHostCalls=phase==="admission"?0:1;
        if(f.host.calls.revive.length!==expectedHostCalls)return;
        const temp=JSON.parse(await readFile(join(f.dir,files[0]),"utf8"));
        assert.equal(!!temp.members.qa.scopedReviveIntent,phase==="admission");
        observed=true;
        await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(replacement));
        throw Error("replacement before rename");
      },
    }}),error=>error.code===(phase==="admission"?"team_scope_changed":"revive_outcome_uncertain"));
    assert.equal(observed,true,"guard must observe an actual prepared temporary file before rename");
    assert.equal(f.host.calls.revive.length,phase==="admission"?0:1);
    assert.deepEqual(await readLife(f.dir),replacement);
    assert.deepEqual(f.host.calls.start,[]);
  });
}
test("unscoped legacy revival remains available",async t=>{
  const f=await fixture(t);
  const response=await post({action:"revive",names:["qa"],resetCircuit:true});
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.results[0].status,"revived");assert.equal(result.results[0].sessionId,"s-qa");
  assert.equal(f.host.calls.revive.length,1);
});

test("explicit scoped revive safely opens newer same-roster sibling evidence in a stale registry",async t=>{
  const f=await fixture(t);
  const registry=engine.getLifecycle(team,f.host);
  await registry.get("qa");
  const external=await readLife(f.dir);
  external.members.carol={...external.members.carol,generation:8,status:"parked",updatedAt:2};
  await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(external));
  await assert.rejects(registry.markRunning("qa"));
  assert.equal(await registry.hasReadFailure(),true);
  const response=await post(request(f.identity,[qa]));
  assert.equal(response.status,200);
  assert.equal((await response.json()).results[0].status,"revived");
  assert.equal(engine.peekLifecycle(team),registry); // no detached host listener
  assert.equal(await registry.hasReadFailure(),false);
  assert.deepEqual(f.host.calls.revive.map(r=>r.sessionId),["s-qa"]);
  assert.deepEqual((await readLife(f.dir)).members.carol,external.members.carol);
});

test("scoped refresh never adopts an external writer's erased unknown intent",async t=>{
  const host=setupHost();
  host.revive=async r=>{host.calls.revive.push(r);throw Error("host outcome unknown");};
  const f=await fixture(t,host);
  const first=await post(request(f.identity));
  assert.equal(first.status,409);
  assert.equal((await first.json()).code,"revive_outcome_uncertain");
  const registry=engine.peekLifecycle(team);
  const external=await readLife(f.dir);
  assert.ok(external.members.qa.scopedReviveIntent);
  delete external.members.qa.scopedReviveIntent;
  external.members.qa.generation++;
  await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(external));
  const bytes=await readFile(join(f.dir,"lifecycle.json"));
  const second=await post(request(f.identity));
  assert.equal(second.status,409);
  assert.notEqual((await second.json()).results[0].status,"revived");
  assert.deepEqual(host.calls.revive.map(r=>r.sessionId),["s-qa"]);
  assert.deepEqual(await readFile(join(f.dir,"lifecycle.json")),bytes);
  assert.ok((await registry.get("qa")).scopedReviveIntent);
});

test("same-directory roster replacement and generation rollback cannot reopen stale admission",async t=>{
  const f=await fixture(t);
  const registry=engine.getLifecycle(team,f.host);
  await registry.get("qa");
  const external=await readLife(f.dir);
  external.members.carol.generation=6;
  await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(external));
  const rolledBack=await post(request(f.identity));
  assert.equal(rolledBack.status,409);
  external.members.carol.generation=8;
  await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(external));
  f.config.members[1].agentId="replaced-id";
  await writeFile(join(f.dir,"config.json"),JSON.stringify(f.config));
  const replaced=await post(request(f.identity,[{...qa,memberId:"replaced-id"}]));
  assert.equal(replaced.status,409);
  assert.deepEqual(f.host.calls.revive,[]);
});

test("explicit refresh cannot reopen stale admission while an old stop effect is in flight",{timeout:15000},async t=>{
  const host=setupHost();
  let entered,finish;
  const seen=new Promise(resolve=>{entered=resolve;});
  const held=new Promise(resolve=>{finish=resolve;});
  host.stop=async()=>{entered();await held;};
  const f=await fixture(t,host);
  const registry=engine.getLifecycle(team,host);
  const original=await registry.get("qa");
  const stop=registry.release("qa",{expected:{generation:original.generation,sessionId:original.sessionId}})
    .then(()=>false,()=>true);
  try{
    await seen;
    const external=await readLife(f.dir);
    external.members.carol.generation++;
    await writeFile(join(f.dir,"lifecycle.json"),JSON.stringify(external));
    const bytes=await readFile(join(f.dir,"lifecycle.json"));
    const result=await post(request(f.identity));
    assert.equal(result.status,409);
    assert.deepEqual(host.calls.revive,[]);
    assert.deepEqual(await readFile(join(f.dir,"lifecycle.json")),bytes);
  }finally{finish();await stop;}
  assert.equal(await stop,true);
  // No automatic reissue on the stop path; the old registry remains stale.
  assert.equal(await registry.hasReadFailure(),true);
});

test("tracked active scoped revive requires exact execution proof, not same session alone",async t=>{
  const f=await fixture(t);
  const registry=engine.getLifecycle(team,f.host),executionId="9973e8c6-0b0f-4312-8296-bc2e0bf85c38";
  await registry.adopt("qa",{sessionId:"s-qa",executionId});
  f.host.get=async()=>({sessionId:"s-qa",status:"running"});
  const ambiguous=await post(request(f.identity));
  assert.equal(ambiguous.status,409);
  assert.equal((await ambiguous.json()).results[0].status,"uncertain");
  f.host.get=async()=>({sessionId:"s-qa",executionId,status:"running",teamName:team,agentName:"qa"});
  const confirmed=await post(request(f.identity));
  assert.equal(confirmed.status,200);
  assert.equal((await confirmed.json()).results[0].status,"revived");
  assert.deepEqual(f.host.calls.revive,[]);
});
