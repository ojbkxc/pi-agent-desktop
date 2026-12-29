import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJiti} from "jiti";

const jiti=createJiti(import.meta.url,{interopDefault:true});
const {classifyWorkerAdmission}=await jiti.import("./worker-admission-view.ts");
const {DurableAdmissionPrototype,ADMISSION_MAX_UNRESOLVED,ADMISSION_MAX_BYTES}=await jiti.import("./durable-admission.ts");
const {fixtureWorker,exactWorkerQuery,describeFixtureAction}=await jiti.import("./fixtures/worker-admission-typed.ts");
const identity={teamId:"alpha",incarnationId:"alpha-1"};
const token={...identity,epoch:1,operationId:"op",reservationId:"reservation",workerTarget:fixtureWorker};
function snapshot(status="reserved",overrides={}){
  const {epoch=1,state="open",...other}=overrides;
  return {schemaVersion:1,...identity,epoch,revision:2,state,intents:[{
    operationId:token.operationId,reservationId:token.reservationId,epoch:token.epoch,
    status,receiptId:status==="confirmed"?"receipt-1":null,workerTarget:fixtureWorker,
  }],...other};
}
const classify=(state,query=exactWorkerQuery(state,token))=>classifyWorkerAdmission(JSON.stringify(state),JSON.stringify(query));
test("bounded exact view exposes only read-only actions and preserves settled receipt",()=>{
  const variants=[
    ["reserved",{},"reconcile-only","inspect"],
    ["never-started",{epoch:2,state:"closing"},"reconcile-only","inspect"],
    ["started",{},"started","wait-or-reconcile"],
    ["started",{epoch:2,state:"closing"},"unknown","reconcile"],
    ["uncertain",{},"unknown","reconcile"],
    ["confirmed",{},"settled","read-receipt"],
  ];
  for(const [status,override,expected,action] of variants){
    const view=classify(snapshot(status,override));
    assert.equal(view.status,expected);assert.equal(describeFixtureAction(view),action);
    assert.equal(view.receiptId,expected==="settled"?"receipt-1":null);
    assert.deepEqual(view.workerTarget,fixtureWorker);
  }
  const confirmed=snapshot("confirmed");
  assert.deepEqual(classify(confirmed),classify(confirmed));
  assert.equal(classify(snapshot("confirmed",{epoch:3,state:"open",revision:7})).receiptId,"receipt-1");
});
test("stale observations, same-name worker replacement and unbound legacy cannot claim receipt",()=>{
  const state=snapshot("confirmed"),query=exactWorkerQuery(state,token);
  for(const change of [{teamId:"other"},{incarnationId:"old"},{observedEpoch:2},{observedRevision:3}]){
    assert.deepEqual(classify(state,{...query,...change}),{status:"rejected",reason:"scope_changed"});
  }
  for(const change of [{intentEpoch:2,observedEpoch:2},{reservationId:"foreign"},
    {workerTarget:{...fixtureWorker,workerId:"replacement"}},{workerTarget:{...fixtureWorker,sessionId:"replacement"}},
    {workerTarget:{...fixtureWorker,generation:2}}]){
    assert.equal(classify(state,{...query,...change}).status,"rejected");
  }
  const unbound=structuredClone(state);delete unbound.intents[0].workerTarget;
  assert.deepEqual(classify(unbound,query),{status:"rejected",reason:"target_mismatch"});
  assert.deepEqual(classify(state,{...query,operationId:"not-recorded"}),{status:"rejected",reason:"operation_not_found"});
});
test("untrusted serialization, duplicate fields, noncanonical input, and excess payload fail closed",()=>{
  const state=snapshot("confirmed"),query=exactWorkerQuery(state,token);
  const sj=JSON.stringify(state),qj=JSON.stringify(query);
  let readGetter=false;
  const poison={get schemaVersion(){readGetter=true;throw Error("getter");}};
  const invalid={status:"rejected",reason:"invalid_input"};
  for(const value of [poison,JSON.stringify({...state,extra:true}),sj.replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'),
    sj+" ", "x".repeat(ADMISSION_MAX_BYTES+1),
    JSON.stringify({...state,intents:[{...state.intents[0],status:["confirmed"]}]})]){
    assert.deepEqual(classifyWorkerAdmission(value,qj),invalid);
  }
  for(const value of [poison,qj+" ",qj.replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'),
    JSON.stringify({...query,workerTarget:{...fixtureWorker,extra:1}}),"x".repeat(4097)]){
    assert.deepEqual(classifyWorkerAdmission(sj,value),invalid);
  }
  assert.equal(readGetter,false);
});
test("unresolved capacity is visible in pure view and enforced atomically at reservation",{
  skip:process.platform==="win32",timeout:20000,
},async t=>{
  const directory=await mkdtemp(join(tmpdir(),"worker-view-capacity-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const a=new DurableAdmissionPrototype(directory,identity);
  await a.initialize();
  const state=snapshot("started",{revision:ADMISSION_MAX_UNRESOLVED+1});
  while(state.intents.length<ADMISSION_MAX_UNRESOLVED){
    const i=state.intents.length;
    state.intents.push({...state.intents[0],operationId:"op-"+i,reservationId:"reservation-"+i});
  }
  // Synthetic fixture state, not a real account or task; avoids dozens of
  // redundant fsyncs while exercising the real transactional capacity gate.
  await writeFile(join(directory,"durable-admission.prototype.v1.json"),JSON.stringify(state));
  const view=classify(state);
  assert.equal(view.pressure.unresolved,ADMISSION_MAX_UNRESOLVED);assert.equal(view.pressure.saturated,true);
  await assert.rejects(a.reserve("new-op",1,fixtureWorker),{code:"blocked"});
  assert.deepEqual(await a.inspect(),state);
  const one={...state,intents:state.intents.slice(0,1)};
  assert.equal(classify(one).pressure.saturated,false);
  const duplicate=JSON.stringify(state).replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1');
  await writeFile(join(directory,"durable-admission.prototype.v1.json"),duplicate);
  await assert.rejects(a.inspect(),{code:"invalid"});
});
