import assert from "node:assert/strict";
import test from "node:test";
import {fork} from "node:child_process";
import {mkdtemp,mkdir,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {DurableAdmissionPrototype}=await jiti.import("./durable-admission.ts");
const childFile=fileURLToPath(new URL("./fixtures/durable-admission-child.mjs",import.meta.url));
const fixtureTest=(name,fn)=>test(name,{skip:process.platform==="win32",timeout:30000},fn);
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),"durable-admission-fixture-"));
  const children=new Set();
  t.after(async()=>{
    await Promise.all([...children].map(async c=>{if(c.exitCode===null&&c.signalCode===null){c.kill("SIGKILL");await c.exited;} }));
    await rm(root,{recursive:true,force:true});
  });
  const team=async name=>{
    const dir=join(root,name),id={teamId:name,incarnationId:name+"-inc-1"};
    await mkdir(dir);
    const admission=new DurableAdmissionPrototype(dir,id,500);
    await admission.initialize();
    return {dir,id,admission};
  };
  const spawn=(team,command,args)=>{
    const c=fork(childFile,[team.dir,JSON.stringify(team.id),command,JSON.stringify(args)],{stdio:["ignore","ignore","pipe","ipc"],execArgv:[]});
    children.add(c);
    const messages=[],waiters=[];
    let errors="";
    c.stderr.on("data",chunk=>{errors+=String(chunk);});
    c.on("message",message=>{const waiter=waiters.shift();if(waiter)waiter.resolve(message);else messages.push(message);});
    c.exited=new Promise(resolve=>c.once("exit",(code,signal)=>{
      const error=Error("Fixture child exited before message: "+code+"/"+signal+" "+errors);
      for(const w of waiters.splice(0))w.reject(error);
      children.delete(c);resolve({code,signal});
    }));
    c.next=()=>{
      if(messages.length)return Promise.resolve(messages.shift());
      if(c.exitCode!==null||c.signalCode!==null)return Promise.reject(Error("Child already exited: "+errors));
      const waiter=Promise.withResolvers();waiters.push(waiter);return waiter.promise;
    };
    return c;
  };
  const run=async(team,command,args)=>{
    const c=spawn(team,command,args),message=await c.next();
    assert.equal((await c.exited).code,0);
    return message;
  };
  return {team,spawn,run};
}
const effectCount=async f=>{
  try{return (await readFile(join(f.dir,"fixture-effects.jsonl"),"utf8")).trim().split("\n").filter(Boolean).length;}
  catch(error){if(error.code==="ENOENT")return 0;throw error;}
};
const empty={drained:true,pending:0,uncertain:0};

fixtureTest("two real processes race same operation; close atomically invalidates reserved preflight across reopen",async t=>{
  const {team,run}=await fixture(t),f=await team("alpha");
  const replies=await Promise.all([run(f,"reserve",{operationId:"same-operation",epoch:1}),run(f,"reserve",{operationId:"same-operation",epoch:1})]);
  assert.equal(replies.filter(x=>x.ok).length,1);
  assert.equal(replies.find(x=>!x.ok).code,"duplicate");
  const token=replies.find(x=>x.ok).result;
  const closed=await run(f,"close",{epoch:1});
  assert.equal(closed.ok,true);assert.equal(closed.result.epoch,2);
  assert.equal(closed.result.intents[0].status,"never-started");
  assert.deepEqual(await f.admission.drain(2,0),empty);
  assert.equal((await run(f,"reopen",{epoch:2})).result.epoch,3);
  assert.equal((await run(f,"begin",{token})).code,"blocked");
  assert.equal((await run(f,"reserve",{operationId:"same-operation",epoch:3})).code,"duplicate");
  assert.equal(await effectCount(f),0);
});

fixtureTest("held started effect cannot be mistaken for drained; independent team proceeds and exact late receipt settles",async t=>{
  const {team,spawn,run}=await fixture(t),a=await team("alpha"),b=await team("beta");
  const token=await a.admission.reserve("held",1);
  const worker=spawn(a,"begin-hold",{token});
  assert.deepEqual(await worker.next(),{ok:true,phase:"started"});
  assert.equal(await effectCount(a),1);
  assert.equal((await b.admission.reserve("independent",1)).epoch,1);
  const closed=await run(a,"close",{epoch:1});assert.equal(closed.ok,true);
  assert.equal((await run(a,"reserve",{operationId:"new",epoch:2})).code,"blocked");
  assert.deepEqual(await a.admission.drain(2,15),{drained:false,pending:1,uncertain:0});
  await assert.rejects(a.admission.reopen(2),{code:"blocked"});
  // Exact receipt required; foreign token cannot clear a closing team.
  await assert.rejects(a.admission.finish({...token,reservationId:"foreign"},{status:"confirmed",receiptId:"wrong"}),{code:"blocked"});
  worker.send("confirmed");
  assert.deepEqual(await worker.next(),{ok:true,result:{finished:true}});
  assert.equal((await worker.exited).code,0);
  assert.deepEqual(await a.admission.drain(2,50),empty);
  assert.equal((await a.admission.reopen(2)).epoch,3);
  assert.equal(await effectCount(a),1);
  await assert.rejects(a.admission.begin(token),{code:"blocked"});
});

fixtureTest("child crash after durable begin retains unresolved intent across fresh process reads; no automatic reissue",async t=>{
  const {team,spawn,run}=await fixture(t),a=await team("alpha");
  const token=await a.admission.reserve("crash",1);
  const worker=spawn(a,"begin-hold",{token});
  assert.deepEqual(await worker.next(),{ok:true,phase:"started"});
  worker.kill("SIGKILL");assert.equal((await worker.exited).signal,"SIGKILL");
  assert.equal((await run(a,"reserve",{operationId:"crash",epoch:1})).code,"duplicate");
  assert.equal((await run(a,"begin",{token})).code,"blocked");
  assert.equal(await effectCount(a),1);
  await a.admission.close(1);
  assert.deepEqual((await run(a,"drain",{epoch:2,timeout:20})).result,{drained:false,pending:1,uncertain:0});
  assert.equal((await run(a,"reopen",{epoch:2})).code,"blocked");
  assert.equal((await a.admission.inspect()).intents[0].status,"started");
});

fixtureTest("explicit unknown receipt remains durable and abandoned lock cannot be stolen",async t=>{
  const {team,spawn,run}=await fixture(t),a=await team("alpha"),b=await team("beta");
  const token=await a.admission.reserve("uncertain",1),worker=spawn(a,"begin-hold",{token});
  await worker.next();worker.send("uncertain");await worker.next();await worker.exited;
  await a.admission.close(1);
  assert.deepEqual(await a.admission.drain(2,20),{drained:false,pending:0,uncertain:1});
  await assert.rejects(a.admission.reopen(2),{code:"blocked"});
  await assert.rejects(a.admission.finish(token,{status:"confirmed",receiptId:"pretend"}),{code:"blocked"});
  const locked=spawn(b,"abandon-lock",{});
  assert.deepEqual(await locked.next(),{ok:true,phase:"lock-held"});
  locked.kill("SIGKILL");await locked.exited;
  assert.equal((await run(b,"reserve",{operationId:"should-not-run",epoch:1,lockTimeout:30})).code,"busy");
  assert.deepEqual(await b.admission.drain(1,20),{drained:false,pending:null,uncertain:null});
  assert.equal(await effectCount(b),0);
});

fixtureTest("missing, malformed, foreign, and stale journal never initialize implicitly",async t=>{
  const {team,run}=await fixture(t),a=await team("alpha");
  const path=join(a.dir,"durable-admission.prototype.v1.json");
  const original=await readFile(path,"utf8");
  await rm(path);
  assert.equal((await run(a,"reserve",{operationId:"missing",epoch:1})).code,"blocked");
  await writeFile(path,"{");
  assert.equal((await run(a,"reserve",{operationId:"corrupt",epoch:1})).code,"invalid");
  await writeFile(path,JSON.stringify({...JSON.parse(original),schemaVersion:2}));
  await assert.rejects(a.admission.inspect(),{code:"invalid"});
  await writeFile(path,original);
  const foreign=new DurableAdmissionPrototype(a.dir,{...a.id,incarnationId:"different"});
  await assert.rejects(foreign.reserve("foreign",1),{code:"blocked"});
  await a.admission.close(1);
  await assert.rejects(a.admission.close(1),{code:"blocked"});
  assert.equal(await effectCount(a),0);
});

const recoveryTest=(name,fn)=>test(name,{skip:process.platform!=="linux",timeout:30000},fn);

recoveryTest("live lock owner cannot be recovered; explicit dead-owner review CAS permits one recovery actor",async t=>{
  const {team,spawn,run}=await fixture(t),a=await team("alpha"),b=await team("beta");
  const reserved=await a.admission.reserve("reserved-before-crash",1);
  const worker=spawn(a,"hold-owner",{});
  assert.deepEqual(await worker.next(),{ok:true,phase:"owner-durable"});
  // Actual Linux child is alive despite a held transaction. No age/PID guess.
  await assert.rejects(a.admission.reviewAbandonedLock(),{code:"blocked"});
  assert.equal((await b.admission.reserve("unrelated",1)).epoch,1);
  worker.kill("SIGKILL");assert.equal((await worker.exited).signal,"SIGKILL");
  const review=await a.admission.reviewAbandonedLock();
  assert.equal(review.owner.pid,worker.pid);
  assert.equal(review.epoch,1);assert.equal(review.revision,2);
  assert.match(review.journalDigest,/^[a-f0-9]{64}$/);
  await assert.rejects(a.admission.recoverAbandonedLock({...review,revision:review.revision+1}),{code:"blocked"});
  assert.deepEqual(await a.admission.reviewAbandonedLock(),review);
  const raced=await Promise.all([run(a,"recover",{review}),run(a,"recover",{review})]);
  assert.equal(raced.filter(r=>r.ok).length,1);
  assert.ok(["busy","blocked"].includes(raced.find(r=>!r.ok).code));
  const recovered=raced.find(r=>r.ok).result;
  assert.equal(recovered.state.state,"closing");assert.equal(recovered.state.epoch,2);
  assert.equal(recovered.state.intents[0].status,"never-started");
  assert.equal(JSON.parse(await readFile(join(a.dir,recovered.archive,"owner.json"),"utf8")).nonce,review.owner.nonce);
  assert.equal(await effectCount(a),0);
  assert.deepEqual(await a.admission.drain(2,20),empty);
  assert.equal((await a.admission.reopen(2)).epoch,3);
  await assert.rejects(a.admission.begin(reserved),{code:"blocked"});
  await assert.rejects(a.admission.reserve(reserved.operationId,3),{code:"duplicate"});
});

recoveryTest("crash after durable begin commit but before effect invocation is still unresolved, never replayed",async t=>{
  const {team,spawn}=await fixture(t),a=await team("alpha");
  const token=await a.admission.reserve("possibly-begun",1);
  const worker=spawn(a,"hold-begin-commit",{token});
  assert.deepEqual(await worker.next(),{ok:true,phase:"begin-durable"});
  worker.kill("SIGKILL");assert.equal((await worker.exited).signal,"SIGKILL");
  assert.equal(await effectCount(a),0);
  const review=await a.admission.reviewAbandonedLock();
  assert.equal(review.revision,3);
  // A recovery never guesses that absence of the synthetic marker proves no
  // external effect. Started remains unresolved and blocks reopening.
  const result=await a.admission.recoverAbandonedLock(review);
  assert.equal(result.state.intents[0].status,"started");
  assert.deepEqual(await a.admission.drain(result.state.epoch,25),{drained:false,pending:1,uncertain:0});
  await assert.rejects(a.admission.reopen(result.state.epoch),{code:"blocked"});
  await assert.rejects(a.admission.begin(token),{code:"blocked"});
  await assert.rejects(a.admission.reserve(token.operationId,result.state.epoch),{code:"blocked"});
  assert.equal(await effectCount(a),0);
});

recoveryTest("ownerless crash window and changed reviewed journal refuse recovery",async t=>{
  const {team,spawn}=await fixture(t),a=await team("alpha"),b=await team("beta");
  const noOwner=spawn(a,"abandon-lock",{});
  await noOwner.next();noOwner.kill("SIGKILL");await noOwner.exited;
  await assert.rejects(a.admission.reviewAbandonedLock(),{code:"blocked"});
  const held=spawn(b,"hold-owner",{});
  await held.next();held.kill("SIGKILL");await held.exited;
  const review=await b.admission.reviewAbandonedLock();
  const journal=join(b.dir,"durable-admission.prototype.v1.json");
  const state=JSON.parse(await readFile(journal,"utf8"));
  // Only a synthetic fixture tamper, proving reviewer CAS on bytes/revision.
  await writeFile(journal,JSON.stringify({...state,revision:state.revision+1}));
  await assert.rejects(b.admission.recoverAbandonedLock(review),{code:"blocked"});
  const current=await b.admission.reviewAbandonedLock();
  assert.notEqual(current.journalDigest,review.journalDigest);
  assert.equal(current.revision,review.revision+1);
  assert.equal((await b.admission.recoverAbandonedLock(current)).state.state,"closing");
});

fixtureTest("scoped worker admission read model tracks actual child lifecycle without authorizing replay",async t=>{
  const {classifyWorkerAdmission}=await jiti.import("./worker-admission-view.ts");
  const {fixtureWorker,exactWorkerQuery,describeFixtureAction}=await jiti.import("./fixtures/worker-admission-typed.ts");
  const {team,spawn,run}=await fixture(t),a=await team("alpha");
  const token=(await run(a,"reserve",{operationId:"scoped-op",epoch:1,workerTarget:fixtureWorker})).result;
  assert.deepEqual(token.workerTarget,fixtureWorker);
  let snapshot=await a.admission.inspect(),query=exactWorkerQuery(snapshot,token);
  const classify=()=>classifyWorkerAdmission(JSON.stringify(snapshot),JSON.stringify(query));
  assert.equal(classify().status,"reconcile-only");
  assert.equal(describeFixtureAction(classify()),"inspect");
  await assert.rejects(a.admission.begin({...token,workerTarget:{...fixtureWorker,sessionId:"replacement"}}),{code:"blocked"});
  await assert.rejects(a.admission.begin({...token,workerTarget:undefined}),{code:"blocked"});
  assert.equal((await run(a,"reserve",{operationId:"scoped-op",epoch:1,workerTarget:{...fixtureWorker,generation:2}})).code,"duplicate");
  const child=spawn(a,"begin-hold",{token});
  assert.deepEqual(await child.next(),{ok:true,phase:"started"});
  snapshot=await a.admission.inspect();query=exactWorkerQuery(snapshot,token);
  const started=classify();
  assert.equal(started.status,"started");assert.equal(started.reason,"durable_begin_only");
  assert.equal(describeFixtureAction(started),"wait-or-reconcile");
  assert.equal(started.receiptId,null);
  await assert.rejects(a.admission.begin(token),{code:"blocked"});
  child.send("confirmed");await child.next();await child.exited;
  snapshot=await a.admission.inspect();query=exactWorkerQuery(snapshot,token);
  const settled=classify();
  assert.equal(settled.status,"settled");assert.equal(settled.receiptId,"fixture-receipt");
  assert.equal(describeFixtureAction(settled),"read-receipt");
  // Exact duplicate receipt is preserved without mutating revision or effect.
  await a.admission.finish(token,{status:"confirmed",receiptId:"fixture-receipt"});
  assert.deepEqual(await a.admission.inspect(),snapshot);
  await assert.rejects(a.admission.finish(token,{status:"confirmed",receiptId:"different"}),{code:"blocked"});
  assert.equal(await effectCount(a),1);
  const reserved=await a.admission.reserve("other-scope",1,{...fixtureWorker,generation:2});
  snapshot=await a.admission.inspect();
  assert.deepEqual(classify(),{status:"rejected",reason:"scope_changed"});
  query=exactWorkerQuery(snapshot,token);
  assert.equal(classify().receiptId,settled.receiptId);
  const closing=await a.admission.close(1);
  snapshot=closing;query=exactWorkerQuery(snapshot,reserved);
  assert.equal(classify().reason,"fenced_never_started");
  await a.admission.drain(2,10);snapshot=await a.admission.reopen(2);
  query=exactWorkerQuery(snapshot,token);
  assert.equal(classify().receiptId,settled.receiptId);
  await assert.rejects(a.admission.begin(token),{code:"blocked"});
});

fixtureTest("scoped crash without receipt becomes unknown in new epoch; no replay or fake receipt",async t=>{
  const {classifyWorkerAdmission}=await jiti.import("./worker-admission-view.ts");
  const {fixtureWorker,exactWorkerQuery}=await jiti.import("./fixtures/worker-admission-typed.ts");
  const {team,spawn}=await fixture(t),a=await team("alpha");
  const token=await a.admission.reserve("crash-scoped",1,fixtureWorker);
  const child=spawn(a,"begin-hold",{token});
  await child.next();child.kill("SIGKILL");await child.exited;
  const closing=await a.admission.close(1),query=exactWorkerQuery(closing,token);
  const view=classifyWorkerAdmission(JSON.stringify(closing),JSON.stringify(query));
  assert.equal(view.status,"unknown");assert.equal(view.reason,"unconfirmed_prior_epoch");
  assert.equal(view.receiptId,null);assert.equal(view.nextAction,"reconcile");
  assert.deepEqual(await a.admission.drain(2,20),{drained:false,pending:1,uncertain:0});
  await assert.rejects(a.admission.reopen(2),{code:"blocked"});
  await assert.rejects(a.admission.begin(token),{code:"blocked"});
  assert.equal(await effectCount(a),1);
});

fixtureTest("independent real child transport proof cannot promote unresolved durable intent; exact later readback correlates",async t=>{
  const {reconcileWorkerAdmission}=await jiti.import("./worker-reconciliation.ts");
  const {summarizeWorkerRecovery}=await jiti.import("./worker-recovery-summary.ts");
  const {fixtureWorker,exactWorkerQuery}=await jiti.import("./fixtures/worker-admission-typed.ts");
  const {team,spawn,run}=await fixture(t),a=await team("alpha");
  const token=await a.admission.reserve("independent-proof",1,fixtureWorker);
  const child=spawn(a,"begin-proof-hold",{token});
  const proofMessage=await child.next();
  assert.equal(proofMessage.phase,"transport-confirmed");assert.match(proofMessage.digest,/^[a-f0-9]{64}$/);
  const proofPath=join(a.dir,"fixture-transport-readback.json");
  const proof=await readFile(proofPath,"utf8");
  const snapshot=await a.admission.inspect(),query=exactWorkerQuery(snapshot,token);
  const report=reconcileWorkerAdmission(JSON.stringify(snapshot),JSON.stringify(query),proof,proofMessage.digest);
  assert.equal(report.status,"reconcile-only");assert.equal(report.reason,"external_confirmed_journal_unresolved");
  assert.equal(report.journalStatus,"started");assert.equal(report.nextAction,"inspect-evidence");
  assert.deepEqual(await a.admission.inspect(),snapshot);
  assert.equal(await effectCount(a),1);
  const summaryInput=JSON.stringify({schemaVersion:1,...a.id,observedEpoch:1,observedRevision:snapshot.revision,offset:0,limit:6});
  const summary=summarizeWorkerRecovery(JSON.stringify(snapshot),summaryInput);
  assert.equal(summary.receiptProgress.confirmedReceipts,0);assert.equal(summary.capacity.unresolved,1);
  child.send("confirmed");await child.next();await child.exited;
  const settled=await a.admission.inspect(),freshQuery=exactWorkerQuery(settled,token);
  assert.equal(reconcileWorkerAdmission(JSON.stringify(settled),JSON.stringify(freshQuery),proof,proofMessage.digest).reason,"proof_observation_stale");
  // The child re-reads its separate transport log, not journal receipt ID.
  const freshReadback=await run(a,"read-proof",{});
  assert.equal(freshReadback.ok,true);
  const refreshedProof=await readFile(proofPath,"utf8");
  const correlated=reconcileWorkerAdmission(JSON.stringify(settled),JSON.stringify(freshQuery),refreshedProof,freshReadback.result.digest);
  assert.equal(correlated.status,"correlated");assert.equal(correlated.nextAction,"read-recorded-receipt");
  assert.deepEqual(await a.admission.inspect(),settled);
  assert.equal(await effectCount(a),1);
});

fixtureTest("child dies after independent receipt persistence; refreshed proof never clears closing unknown",async t=>{
  const {reconcileWorkerAdmission}=await jiti.import("./worker-reconciliation.ts");
  const {fixtureWorker,exactWorkerQuery}=await jiti.import("./fixtures/worker-admission-typed.ts");
  const {team,spawn,run}=await fixture(t),a=await team("alpha");
  const token=await a.admission.reserve("unknown-proof",1,fixtureWorker);
  const child=spawn(a,"begin-proof-hold",{token});
  assert.equal((await child.next()).phase,"transport-confirmed");
  child.kill("SIGKILL");assert.equal((await child.exited).signal,"SIGKILL");
  const closing=await a.admission.close(1);
  const readback=await run(a,"read-proof",{});
  const bytes=await readFile(join(a.dir,"fixture-transport-readback.json"),"utf8");
  const report=reconcileWorkerAdmission(JSON.stringify(closing),JSON.stringify(exactWorkerQuery(closing,token)),bytes,readback.result.digest);
  assert.equal(report.status,"reconcile-only");assert.equal(report.journalStatus,"unknown");
  assert.deepEqual(await a.admission.inspect(),closing);
  assert.deepEqual(await a.admission.drain(2,10),{drained:false,pending:1,uncertain:0});
  await assert.rejects(a.admission.reopen(2),{code:"blocked"});
  await assert.rejects(a.admission.begin(token),{code:"blocked"});
  assert.equal(await effectCount(a),1);
});
