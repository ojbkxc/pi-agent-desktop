import assert from "node:assert/strict";
import test from "node:test";
import {fork} from "node:child_process";
import {mkdtemp,mkdir,readFile,rename,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {TeamLifecycle}=await jiti.import("./teamLifecycle.ts");
const team="legacy-revive-fixture",name="worker";
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),"legacy-revive-scope-")),dir=join(root,team);
  const envKeys=["PI_TEAM_DIR","PI_TEAM_IDLE_TTL_MS","PI_TEAM_PERSIST_LIFECYCLE"];
  const previous=Object.fromEntries(envKeys.map(key=>[key,process.env[key]]));
  process.env.PI_TEAM_DIR=root;process.env.PI_TEAM_IDLE_TTL_MS="0";process.env.PI_TEAM_PERSIST_LIFECYCLE="1";
  const instances=[];
  const create=async(sessionId="old-session",createdAt=1)=>{
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,"config.json"),JSON.stringify({name:team,createdAt,leadSessionId:"lead",members:[
      {name,agentId:"worker-"+createdAt,sessionId,joinedAt:createdAt},
    ]}));
    const initial=new TeamLifecycle(team,{});
    instances.push(initial);
    await initial.adopt(name,{sessionId,sessionFile:"/fixture/"+sessionId+".jsonl"});
    await initial.park(name);
    initial.dispose();
  };
  await create();
  t.after(async()=>{
    for(const i of instances)i.dispose();
    for(const key of envKeys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}
    await rm(root,{recursive:true,force:true});
  });
  const open=host=>{const instance=new TeamLifecycle(team,host);instances.push(instance);return instance;};
  const disk=async()=>JSON.parse(await readFile(join(dir,"lifecycle.json"),"utf8")).members.worker;
  return {root,dir,create,open,disk};
}
const unknown={code:"revive_outcome_uncertain"};

test("legacy host transport rejection persists exact intent; reconnect and adoption cannot erase or replay",async t=>{
  const f=await fixture(t);
  let calls=0;
  const failing=f.open({revive:async()=>{calls++;throw Error("transport lost after possible effect");}});
  await assert.rejects(failing.ensureLive(name),unknown);
  const pending=await f.disk();
  assert.equal(pending.status,"parked");
  assert.equal(pending.scopedReviveIntent.sessionId,"old-session");
  assert.equal(pending.scopedReviveIntent.admittedGeneration,pending.generation);
  assert.equal(calls,1);
  await assert.rejects(failing.ensureLive(name,{resetCircuit:true}),unknown);
  await assert.rejects(failing.adopt(name,{sessionId:"old-session"}),unknown);
  await assert.rejects(failing.adopt(name,{sessionId:"replacement"}),unknown);
  assert.deepEqual(await f.disk(),pending);
  failing.dispose();
  const fresh=f.open({revive:async()=>{calls++;throw Error("unexpected replay");}});
  await assert.rejects(fresh.ensureLive(name),unknown);
  assert.deepEqual(await f.disk(),pending);
  assert.equal(calls,1);
});

test("guarded legacy receipt rejects wrong scope, foreign or terminal handle; never returns false revival",async t=>{
  const f=await fixture(t);
  const host={revive:async()=>({sessionId:"foreign",status:"running",teamName:team,agentName:name})};
  const lifecycle=f.open(host);
  await assert.rejects(lifecycle.ensureLive(name),unknown);
  const persisted=await f.disk();
  assert.equal(persisted.sessionId,"old-session");
  assert.equal(persisted.status,"parked");
  assert.equal(persisted.scopedReviveIntent.sessionId,"old-session");
});

test("actual old host completion after same-name directory rebuild cannot rewrite replacement lifecycle",async t=>{
  const f=await fixture(t),entered=Promise.withResolvers(),release=Promise.withResolvers();
  const old=f.open({revive:async()=>{entered.resolve();return release.promise;}});
  const pending=old.ensureLive(name);
  const rejected=assert.rejects(pending,unknown);
  try{
    await Promise.race([entered.promise,pending.then(()=>{throw Error("unexpected early return");})]);
    const archived=join(f.root,"retired");
    await rename(f.dir,archived);
    await f.create("replacement",2);
    const replacement=await f.disk();
    release.resolve({sessionId:"old-session",status:"running",teamName:team,agentName:name});
    await rejected;
    assert.deepEqual(await f.disk(),replacement);
    assert.equal(replacement.sessionId,"replacement");
    const prior=JSON.parse(await readFile(join(archived,"lifecycle.json"),"utf8")).members.worker;
    assert.equal(prior.scopedReviveIntent.sessionId,"old-session");
  }finally{release.resolve({sessionId:"old-session",status:"running"});await Promise.allSettled([pending,rejected]);}
});

test("child dies during admitted legacy revive; real restarted lifecycle refuses another host call",{
  timeout:30000,
},async t=>{
  const f=await fixture(t);
  const child=fork(fileURLToPath(new URL("./fixtures/legacy-revive-child.mjs",import.meta.url)),[f.root,team],
    {stdio:["ignore","ignore","pipe","ipc"],execArgv:[]});
  let stderr="";
  child.stderr.on("data",chunk=>{stderr+=String(chunk);});
  const exited=new Promise(resolve=>child.once("exit",(code,signal)=>resolve({code,signal})));
  const ready=new Promise((resolve,reject)=>{
    child.once("message",resolve);
    child.once("error",reject);
    child.once("exit",code=>reject(Error("child exited early: "+code+" "+stderr)));
  });
  try{
    const event=await ready;
    assert.deepEqual(event,{phase:"effect-admitted",sessionId:"old-session"});
    const admitted=await f.disk();
    assert.equal(admitted.scopedReviveIntent.sessionId,"old-session");
    child.kill("SIGKILL");
    assert.equal((await exited).signal,"SIGKILL");
    let calls=0;
    const fresh=f.open({revive:async()=>{calls++;throw Error("unexpected replay");}});
    await assert.rejects(fresh.ensureLive(name),unknown);
    assert.deepEqual(await f.disk(),admitted);
    assert.equal(calls,0);
    const effects=(await readFile(join(f.root,"fixture-effects.jsonl"),"utf8")).trim().split("\n");
    assert.equal(effects.length,1);
  }finally{if(child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await exited;}}
});

test("legacy plan-only member requires its exact launched session; malformed or stale execution receipt remains unknown",async t=>{
  const f=await fixture(t);
  await writeFile(join(f.dir,"config.json"),JSON.stringify({name:team,createdAt:1,leadSessionId:"lead",members:[]}));
  const plan={planId:"plan-fixture",incarnationId:"fixture-incarnation",state:"running",members:[{id:"planned-worker",name}],
    approvedSnapshot:{members:[{id:"planned-worker",name}]},launch:{memberIds:{worker:"foreign"}}};
  await writeFile(join(f.dir,"plan.json"),JSON.stringify(plan));
  let calls=0;
  const lifecycle=f.open({revive:async req=>{calls++;return {sessionId:req.sessionId,status:"running",executionId:"garbage"};}});
  await assert.rejects(lifecycle.ensureLive(name),{code:"team_scope_changed"});
  assert.equal(calls,0);
  await writeFile(join(f.dir,"plan.json"),JSON.stringify({...plan,launch:{memberIds:{worker:"old-session"}}}));
  await assert.rejects(lifecycle.ensureLive(name),unknown);
  assert.equal(calls,1);
  assert.equal((await f.disk()).scopedReviveIntent.sessionId,"old-session");
});

test("legacy revival with lifecycle persistence disabled cannot emit an unrecorded host effect",async t=>{
  const f=await fixture(t);
  process.env.PI_TEAM_PERSIST_LIFECYCLE="0";
  let calls=0;
  const lifecycle=f.open({revive:async()=>{calls++;throw Error("unexpected");}});
  await lifecycle.adopt(name,{sessionId:"old-session"});
  await lifecycle.park(name);
  await assert.rejects(lifecycle.ensureLive(name),{code:"revive_unavailable"});
  assert.equal(calls,0);
});
