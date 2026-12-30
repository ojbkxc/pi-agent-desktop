import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {mkdtemp,mkdir,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {TeamBus}=await jiti.import("./teamBus.ts");
const {readUnreadMessages,readMailbox,claimMailboxMessages,readDeliverableMessages}=await jiti.import("./teammateMailbox.ts");
const {dispatchAssignment}=await jiti.import("../agent-teams-assignments.ts");
const team="mailbox-wake-fixture",member="worker",sessionId="s-worker";

// TeamBus.wait intentionally unrefs its own timer *after* asynchronous inbox
// inspection. A separate 20ms sleep can finish before that timer even exists
// on a loaded CI runner; Node then cancels this test and its later siblings.
// Keep one bounded, referenced deadline alive until the actual wait settles.
async function awaitReferencedWait(pending){
  let deadline;
  try{
    return await Promise.race([pending,new Promise((_,reject)=>{
      deadline=setTimeout(()=>reject(Error("Mailbox wait did not settle within fixture deadline")),30_000);
    })]);
  }finally{clearTimeout(deadline);}
}

async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),"mailbox-wake-scope-")),dir=join(root,team);
  const keys=["PI_TEAM_DIR","PI_TEAM_HUMAN_PRIORITY"];
  const previous=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  process.env.PI_TEAM_DIR=root;process.env.PI_TEAM_HUMAN_PRIORITY="1";
  await mkdir(join(dir,"tickets"),{recursive:true});
  await writeFile(join(dir,"config.json"),JSON.stringify({name:team,createdAt:1,leadSessionId:"lead",members:[
    {name:member,agentId:"worker-id",sessionId,joinedAt:1},
  ]}));
  const entry={name:member,sessionId,status:"idle",generation:1,updatedAt:1};
  await writeFile(join(dir,"lifecycle.json"),JSON.stringify({version:1,members:{worker:entry}}));
  const ticket={schemaVersion:2,id:"t",teamName:team,subject:"fixture assignment",status:"open",createdAt:1,updatedAt:1,
    createdBy:"lead",assignments:[],mandates:[],subscribers:[],thread:[],dependsOn:[],dependents:[]};
  await writeFile(join(dir,"tickets","t.json"),JSON.stringify(ticket));
  const instances=[];
  const busFor=host=>{
    const bus=new TeamBus({host:()=>host,lifecycle:()=>({get:async()=>entry,ensureLive:async()=>{throw Error("unexpected revive");},markIdle:async()=>{}}),
      teamName:()=>team,self:()=>"human",members:async()=>[member]});
    instances.push(bus);return bus;
  };
  t.after(async()=>{for(const bus of instances)bus.dispose();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}await rm(root,{recursive:true,force:true});});
  const send=(bus,body,guard)=>bus.send({from:"human",to:member,body,...(guard?{guard}: {})});
  const request={action:"assign",clientRequestId:"fixture-op",ticketId:"t",toMember:member};
  const dispatch=bus=>dispatchAssignment({teamDir:dir,rawTeamName:team,memberNames:[member],now:()=>Date.now(),uuid:()=>"fixture-assignment",
    send:async(to,body,summary)=>bus.send({from:"human",to,body,summary})},request);
  return {root,dir,busFor,send,dispatch};
}

test("ordinary false host wake releases admission and reconnect claims exactly one message",async t=>{
  const f=await fixture(t);let calls=0;
  const bus=f.busFor({wake:async()=>{calls++;return false;}});
  const receipt=await f.dispatch(bus);
  assert.equal(receipt.delivery.outcome,"buffered");
  const unread=await readUnreadMessages(member,team);
  assert.equal(unread.length,1);assert.equal(Object.hasOwn(unread[0],"wakeAttemptId"),false);
  assert.equal((await readDeliverableMessages(member,team)).length,1);
  bus.dispose();
  const reconnected=f.busFor({wake:async()=>{calls++;throw Error("unexpected retry");}});
  const claimed=await reconnected.wait(member,{from:"human"},100);
  assert.equal(claimed.body,unread[0].text);
  assert.equal((await readUnreadMessages(member,team)).length,0);
  assert.equal((await f.dispatch(reconnected)).delivery.skipped,"already-delivered");
  assert.equal(calls,1);
});

test("ordinary wake throw retains held unread marker, assignment pending-send and no replay after bus reload",async t=>{
  const f=await fixture(t);let calls=[];
  const bus=f.busFor({wake:async req=>{calls.push(req.text);throw Error("transport failed after possible handoff");}});
  await assert.rejects(f.dispatch(bus),{code:"assignment_delivery_uncertain"});
  const unread=await readUnreadMessages(member,team);
  assert.equal(unread.length,1);assert.equal(typeof unread[0].wakeAttemptId,"string");
  assert.equal((await readDeliverableMessages(member,team)).length,0);
  const sidecar=JSON.parse(await readFile(join(f.dir,"tickets","t.dispatch.json"),"utf8"));
  assert.equal(sidecar.records[0].outcome,"pending-send");
  bus.dispose();
  const reconnect=f.busFor({wake:async req=>{calls.push(req.text);return true;}});
  // Both ordinary wait drain and manual identity claim are prevented.
  assert.deepEqual(await claimMailboxMessages(member,team,unread),[]);
  assert.equal(await awaitReferencedWait(reconnect.wait(member,{from:"human"},10)),null);
  await assert.rejects(f.dispatch(reconnect),{code:"assignment_delivery_uncertain"});
  assert.equal(calls.length,1);
  const other=await f.send(reconnect,"independent newer message");
  assert.equal(other.outcome,"woken");
  assert.equal(calls.length,2);assert.match(calls[1],/independent newer message/);
  assert.doesNotMatch(calls[1],/fixture assignment/);
  const all=await readMailbox(member,team);
  assert.equal(all.length,2);
  assert.equal(all.find(message=>message.id===unread[0].id).wakeAttemptId,unread[0].wakeAttemptId);
});

test("guarded wake holds exact unread before effect; throw cannot be drained or re-woken",async t=>{
  const f=await fixture(t),entered=Promise.withResolvers(),release=Promise.withResolvers();
  const guard={strictTarget:true,expectedSessionId:sessionId,expectedGeneration:1,expectedStatus:"idle",async assertCurrent(){}};
  let calls=0;
  const bus=f.busFor({wake:async()=>{calls++;entered.resolve();return release.promise;}});
  const pending=f.send(bus,"guarded held",guard);
  const rejected=assert.rejects(pending,/transport unknown/);
  try{
    await Promise.race([entered.promise,pending.then(()=>{throw Error("early result");})]);
    const held=await readUnreadMessages(member,team);
    assert.equal(held.length,1);assert.equal(typeof held[0].wakeAttemptId,"string");
    assert.deepEqual(await claimMailboxMessages(member,team,[{...held[0],wakeAttemptId:undefined}]),[]);
    release.reject(Error("transport unknown"));
    await rejected;
    assert.equal((await readDeliverableMessages(member,team)).length,0);
    assert.equal((await readUnreadMessages(member,team))[0].wakeAttemptId,held[0].wakeAttemptId);
    assert.equal(calls,1);
  }finally{release.resolve(false);await Promise.allSettled([pending,rejected]);}
});

test("child crash after actual mailbox wake admission leaves durable hold across process restart",{timeout:30000},async t=>{
  const f=await fixture(t);
  const child=fork(fileURLToPath(new URL("./fixtures/mailbox-wake-child.mjs",import.meta.url)),[f.root,team,member,sessionId],
    {stdio:["ignore","ignore","pipe","ipc"],execArgv:[]});
  let stderr="";child.stderr.on("data",chunk=>{stderr+=String(chunk);});
  const exited=new Promise(resolve=>child.once("exit",(code,signal)=>resolve({code,signal})));
  const ready=new Promise((resolve,reject)=>{
    child.once("message",resolve);child.once("error",reject);
    child.once("exit",code=>reject(Error("child exited before host effect: "+code+" "+stderr)));
  });
  try{
    assert.deepEqual(await ready,{phase:"host-wake-admitted",sessionId});
    const before=await readUnreadMessages(member,team);
    assert.equal(before.length,1);assert.equal(typeof before[0].wakeAttemptId,"string");
    child.kill("SIGKILL");await exited;
    const fresh=f.busFor({wake:async()=>{throw Error("unexpected old message wake");}});
    assert.equal(await awaitReferencedWait(fresh.wait(member,{from:"human"},10)),null);
    assert.deepEqual(await readUnreadMessages(member,team),before);
    assert.equal((await readDeliverableMessages(member,team)).length,0);
    assert.equal((await readFile(join(f.root,"fixture-wake-effects.jsonl"),"utf8")).trim().split("\n").length,1);
  }finally{if(child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await exited;}}
});
