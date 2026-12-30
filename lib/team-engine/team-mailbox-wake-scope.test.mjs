import assert from "node:assert/strict";
import {fork} from "node:child_process";
import {createHash} from "node:crypto";
import lockfile from "proper-lockfile";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {mkdtemp,mkdir,readFile,rm,writeFile,rename,cp} from "node:fs/promises";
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
  const busFor=(host,get=async()=>entry)=>{
    const bus=new TeamBus({host:()=>host,lifecycle:()=>({get,ensureLive:async()=>{throw Error("unexpected revive");},markIdle:async()=>{}}),
      teamName:()=>team,self:()=>"human",members:async()=>[member]});
    instances.push(bus);return bus;
  };
  t.after(async()=>{for(const bus of instances)bus.dispose();for(const key of keys){if(previous[key]===undefined)delete process.env[key];else process.env[key]=previous[key];}await rm(root,{recursive:true,force:true});});
  const send=(bus,body,guard)=>bus.send({from:"human",to:member,body,...(guard?{guard}: {})});
  const request={action:"assign",clientRequestId:"fixture-op",ticketId:"t",toMember:member};
  const dispatch=bus=>dispatchAssignment({teamDir:dir,rawTeamName:team,memberNames:[member],now:()=>Date.now(),uuid:()=>"fixture-assignment",
    send:async(to,body,summary)=>bus.send({from:"human",to,body,summary})},request);
  return {root,dir,entry,busFor,send,dispatch};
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

test("each wait consumes only the one reply actually returned to its caller",async t=>{
  const f=await fixture(t);
  const bus=f.busFor({wake:async()=>false});
  for(const text of ["first retained reply","second retained reply","third retained reply"])assert.equal((await f.send(bus,text)).outcome,"buffered");
  assert.equal((await readUnreadMessages(member,team)).length,3);
  assert.equal((await bus.wait(member,{from:"human"},100))?.body,"first retained reply");
  assert.deepEqual((await readUnreadMessages(member,team)).map(message=>message.text),["second retained reply","third retained reply"]);
  assert.equal((await bus.wait(member,{from:"human"},100))?.body,"second retained reply");
  assert.equal((await bus.wait(member,{from:"human"},100))?.body,"third retained reply");
  assert.equal((await readUnreadMessages(member,team)).length,0);
});

test("concurrent waiters each claim one unique retained reply; duplicate identity never consumes both",async t=>{
  const f=await fixture(t),bus=f.busFor({wake:async()=>false});
  for(const text of ["one","two","three"])await f.send(bus,text);
  const seen=await awaitReferencedWait(Promise.all([bus.wait(member,{from:"human"},100),bus.wait(member,{from:"human"},100)]));
  assert.deepEqual(seen.map(message=>message?.body).sort(),["one","two"]);
  const [third]=await readUnreadMessages(member,team);
  assert.equal(third.text,"three");
  await writeFile(join(f.dir,"inboxes",member+".json"),JSON.stringify([third,{...third,text:"contradictory duplicate"}]));
  assert.equal(await awaitReferencedWait(bus.wait(member,{from:"human"},10)),null);
  assert.equal((await readUnreadMessages(member,team)).length,2);
});
test("exact waiting session, paused runtime and cancelled lock-wait cannot claim a retained reply",async t=>{
  const f=await fixture(t),bus=f.busFor({wake:async()=>false});
  await f.send(bus,"retained while closed");
  await assert.rejects(bus.wait(member,{from:"human"},100,undefined,{expectedSessionId:"replacement-session"}),/会话已变化/);
  const path=join(f.dir,"inboxes",member+".json"),unlock=await lockfile.lock(path,{realpath:false});
  const controller=new AbortController(),waiting=bus.wait(member,{from:"human"},100,controller.signal,{expectedSessionId:sessionId});
  const rejected=assert.rejects(waiting,/等待被中止|领取结果待人工核对/);
  try{controller.abort();}
  finally{await unlock();}
  await awaitReferencedWait(rejected);
  assert.equal((await readUnreadMessages(member,team)).length,1);
  const incarnationId=createHash("sha256").update(JSON.stringify([team,"lead",1])).digest("hex");
  await writeFile(join(f.dir,"plan.json"),JSON.stringify({teamName:team,incarnationId,sessionId:"lead"}));
  await writeFile(join(f.dir,"runtime-control.json"),JSON.stringify({schemaVersion:1,teamName:team,leadSessionId:"lead",incarnationId,revision:2,epoch:1,status:"paused",ownerId:"session:lead",updatedAt:1}));
  await assert.rejects(bus.wait(member,{from:"human"},100,undefined,{expectedSessionId:sessionId}),/仅保留消息/);
  assert.equal((await readUnreadMessages(member,team)).length,1);
});
test("old wait with held identity read never consumes replacement directory, even copied message id",async t=>{
  const f=await fixture(t),host={wake:async()=>false};
  await f.send(f.busFor(host),"old incarnation reply");
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const old=f.busFor(host,async()=>{entered.resolve();return release.promise;});
  const waiting=old.wait(member,{from:"human"},100,undefined,{expectedSessionId:sessionId});
  const rejected=assert.rejects(waiting,/邮箱身份已变化/);
  try{
    await entered.promise; // actual lstat captured old directory first
    const retired=join(f.root,"retired");
    await rename(f.dir,retired);await cp(retired,f.dir,{recursive:true});
    release.resolve(f.entry);
    await awaitReferencedWait(rejected);
    assert.equal((await readUnreadMessages(member,team)).length,1);
    const fresh=f.busFor(host);
    assert.equal((await fresh.wait(member,{from:"human"},100))?.body,"old incarnation reply");
  }finally{release.resolve(f.entry);await Promise.allSettled([waiting,rejected]);}
});
// The actual waiter registers an abort listener immediately before pushing
// itself onto its queue. Observe that real event (not a fixed sleep) so these
// adversarial tests exercise registered waiters under arbitrary CI load.
function registeredWait(bus,filter){
  const controller=new AbortController(),ready=Promise.withResolvers();
  const add=controller.signal.addEventListener.bind(controller.signal);
  controller.signal.addEventListener=(type,...args)=>{add(type,...args);if(type==="abort")ready.resolve();};
  const wait=bus.wait(member,filter,0,controller.signal,{drainPending:false,expectedSessionId:sessionId});
  return {wait,ready:ready.promise,controller};
}
test("concurrent direct deliveries settle each registered waiter once without additional wake or mailbox write",async t=>{
  const f=await fixture(t);let wakes=0;
  const bus=f.busFor({wake:async()=>{wakes++;return true;}});
  const a=registeredWait(bus,{from:"human"}),b=registeredWait(bus,{from:"human"});
  try{
    await awaitReferencedWait(Promise.all([a.ready,b.ready]));
    const results=await Promise.all([f.send(bus,"direct one"),f.send(bus,"direct two")]);
    assert.deepEqual(results.map(r=>r.outcome),["injected","injected"]);
    const received=await awaitReferencedWait(Promise.all([a.wait,b.wait]));
    assert.deepEqual(received.map(r=>r.body).sort(),["direct one","direct two"]);
    assert.equal((await readUnreadMessages(member,team)).length,0);assert.equal(wakes,0);
  }finally{a.controller.abort();b.controller.abort();await Promise.allSettled([a.wait,b.wait]);}
});
test("paused runtime rejects synthetic completion delivery into an already registered waiter",async t=>{
  const f=await fixture(t),bus=f.busFor({wake:async()=>false}),held=registeredWait(bus,{from:"peer"});
  const rejected=assert.rejects(held.wait,/仅保留消息/);
  try{
    await awaitReferencedWait(held.ready);
    const incarnationId=createHash("sha256").update(JSON.stringify([team,"lead",1])).digest("hex");
    await writeFile(join(f.dir,"plan.json"),JSON.stringify({teamName:team,incarnationId,sessionId:"lead"}));
    await writeFile(join(f.dir,"runtime-control.json"),JSON.stringify({schemaVersion:1,teamName:team,leadSessionId:"lead",incarnationId,revision:2,epoch:1,status:"paused",ownerId:"session:lead",updatedAt:1}));
    assert.equal(await bus.deliverSyntheticReply(member,"peer","late completion"),false);
    await awaitReferencedWait(rejected);
    assert.equal((await readUnreadMessages(member,team)).length,0);
  }finally{held.controller.abort();await Promise.allSettled([held.wait,rejected]);}
});
test("disposing a bus settles every unlimited waiter and revokes late admission during async lookup",async t=>{
  const f=await fixture(t),host={wake:async()=>false},bus=f.busFor(host);
  const registered=Array.from({length:4},(_,i)=>registeredWait(bus,{from:"peer-"+i}));
  const rejects=registered.map(({wait})=>assert.rejects(wait,/团队邮箱已关闭/));
  try{
    await awaitReferencedWait(Promise.all(registered.map(({ready})=>ready)));
    // All four are now truly queued; dispose must reject each despite
    // cancellation mutating the same underlying lists.
    bus.dispose();
    await awaitReferencedWait(Promise.all(rejects));
  }finally{bus.dispose();for(const {controller} of registered)controller.abort();await Promise.allSettled(rejects);}
  const entered=Promise.withResolvers(),release=Promise.withResolvers(),late=f.busFor(host,async()=>{entered.resolve();return release.promise;});
  const pending=late.wait(member,{from:"human"},0);
  const rejected=assert.rejects(pending,/团队邮箱已关闭/);
  try{await entered.promise;late.dispose();release.resolve(f.entry);await awaitReferencedWait(rejected);}
  finally{release.resolve(f.entry);await Promise.allSettled([pending,rejected]);}
});
