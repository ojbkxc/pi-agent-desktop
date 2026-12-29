import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {reconcileWorkerAdmission}=await jiti.import("./worker-reconciliation.ts");
const {summarizeWorkerRecovery}=await jiti.import("./worker-recovery-summary.ts");
const {fixtureWorker,exactWorkerQuery}=await jiti.import("./fixtures/worker-admission-typed.ts");
const {operatorLabel,summaryQuery,receiptProgress}=await jiti.import("./fixtures/worker-reconciliation-typed.ts");
const identity={teamId:"fixture",incarnationId:"fixture-inc"};
const token={...identity,epoch:1,operationId:"op-one",reservationId:"opaque-token-one",workerTarget:fixtureWorker};
function snapshot(status="confirmed",overrides={}){
  return {schemaVersion:1,...identity,epoch:1,revision:3,state:"open",intents:[{
    operationId:token.operationId,reservationId:token.reservationId,epoch:token.epoch,
    workerTarget:fixtureWorker,status,receiptId:status==="confirmed"?"opaque-receipt":null,
  }],...overrides};
}
const proofFor=(query,overrides={})=>({...query,source:"transport-readback",evidenceId:"independent-event",
  receiptState:"confirmed",receiptId:"opaque-receipt",...overrides});
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
function reconcile(state,overrides={},query=exactWorkerQuery(state,token)){
  const bytes=JSON.stringify(proofFor(query,overrides));
  return reconcileWorkerAdmission(JSON.stringify(state),JSON.stringify(query),bytes,digest(bytes));
}
test("independently pinned exact proof correlates only settled journal; unresolved never becomes settled",()=>{
  const settled=snapshot(),view=reconcile(settled);
  assert.equal(view.status,"correlated");assert.equal(view.reason,"exact_recorded_receipt");
  assert.equal(view.journalStatus,"settled");assert.equal(view.nextAction,"read-recorded-receipt");
  assert.deepEqual(reconcile(settled),view);assert.equal(operatorLabel(view),"read-receipt");
  for(const [state,journalStatus] of [[snapshot("started"),"started"],
    [snapshot("started",{epoch:2,revision:4,state:"closing"}),"unknown"],[snapshot("uncertain"),"unknown"]]){
    const result=reconcile(state);
    assert.equal(result.status,"reconcile-only");assert.equal(result.journalStatus,journalStatus);
    assert.equal(result.reason,"external_confirmed_journal_unresolved");assert.equal(result.nextAction,"inspect-evidence");assert.equal(operatorLabel(result),"inspect");
  }
  // Read-only report includes no raw evidence, receipt ID, or dispatch token.
  const encoded=JSON.stringify(view);
  for(const secret of ["opaque-token-one","opaque-receipt","independent-event"])assert.ok(!encoded.includes(secret));
});
test("missing, malformed, conflicting, stale, foreign and uncertain proofs have explicit ambiguity reasons",()=>{
  const state=snapshot(),query=exactWorkerQuery(state,token);
  const sj=JSON.stringify(state),qj=JSON.stringify(query);
  const bytes=JSON.stringify(proofFor(query));
  assert.equal(reconcileWorkerAdmission(sj,qj).reason,"proof_missing");
  assert.equal(reconcileWorkerAdmission(sj,qj,bytes,null).reason,"proof_invalid");
  assert.equal(reconcileWorkerAdmission(sj,qj,bytes,"0".repeat(64)).reason,"proof_digest_mismatch");
  assert.equal(reconcileWorkerAdmission(sj,qj,bytes+" ",digest(bytes+" ")).reason,"proof_invalid");
  for(const override of [{teamId:"foreign"},{incarnationId:"old"},{operationId:"other"},{reservationId:"different"},
    {workerTarget:{...fixtureWorker,sessionId:"replacement"}},{workerTarget:{...fixtureWorker,generation:2}},
    {workerTarget:{...fixtureWorker,workerId:"foreign"}}]){
    assert.equal(reconcile(state,override).reason,"proof_scope_mismatch");
  }
  assert.equal(reconcile(state,{observedRevision:2}).reason,"proof_observation_stale");
  const newer=snapshot("confirmed",{epoch:2,revision:4,state:"closed"});
  assert.equal(reconcile(newer,{observedEpoch:1}).reason,"proof_observation_stale");
  assert.equal(reconcile(state,{receiptState:"uncertain",receiptId:null}).reason,"proof_uncertain");
  assert.equal(reconcile(state,{receiptId:"different"}).reason,"receipt_conflict");
  assert.equal(reconcile(snapshot("reserved")).reason,"proof_contradicts_not_begun");
  assert.equal(reconcile(snapshot("never-started",{epoch:2,revision:4,state:"closing"})).reason,"proof_contradicts_not_begun");
  assert.equal(reconcile(state,{extra:"not allowed"}).reason,"proof_invalid");
  assert.equal(reconcileWorkerAdmission(sj,JSON.stringify({...query,observedRevision:99}),bytes,digest(bytes)).status,"rejected");
});
test("summary groups exact identities, includes unbound/unknown totals, paginates deterministically without exposing receipts",()=>{
  const base=snapshot("confirmed",{epoch:3,revision:10,state:"closing"});
  const intent=base.intents[0];
  base.intents.push(
    {...intent,operationId:"old",reservationId:"token-old",status:"started",receiptId:null},
    {...intent,operationId:"new",reservationId:"token-new",workerTarget:{...fixtureWorker,generation:2},status:"uncertain",receiptId:null},
    {...intent,operationId:"same-name-new-session",reservationId:"token-session",workerTarget:{...fixtureWorker,sessionId:"session-2"},status:"never-started",receiptId:null},
    {...intent,operationId:"unbound",reservationId:"token-unbound",status:"started",receiptId:null,workerTarget:undefined},
  );
  const sj=JSON.stringify(base),query=summaryQuery(base,0,2);
  const first=summarizeWorkerRecovery(sj,JSON.stringify(query));
  assert.equal(first.status,"ready");assert.equal(first.workerTargets,3);assert.equal(first.nextOffset,2);
  assert.equal(first.rows[0].status,"needs-reconciliation");assert.equal(first.rows[0].workerTarget.generation,1);
  assert.equal(first.rows[1].workerTarget.generation,2);
  assert.deepEqual(first.counts,{total:5,reserved:0,durableBegin:0,priorEpochUnknown:2,uncertain:1,confirmedReceipts:1,neverStarted:1});
  assert.equal(first.unbound.priorEpochUnknown,1);assert.equal(first.capacity.unresolved,3);
  assert.deepEqual(first.receiptProgress,{confirmedReceipts:1,totalIntents:5,percentage:20});assert.equal(receiptProgress(first),20);
  const second=summarizeWorkerRecovery(sj,JSON.stringify({...query,offset:2}));
  assert.equal(second.rows[0].workerTarget.sessionId,"session-2");assert.equal(second.nextOffset,null);
  assert.deepEqual(first.counts,second.counts);assert.deepEqual(first.capacity,second.capacity);
  assert.deepEqual(first,summarizeWorkerRecovery(sj,JSON.stringify(query)));
  assert.equal(summarizeWorkerRecovery(sj,JSON.stringify({...query,offset:3})).reason,"invalid_page");
  assert.equal(summarizeWorkerRecovery(sj,JSON.stringify({...query,observedRevision:11})).reason,"scope_changed");
  assert.equal(summarizeWorkerRecovery(sj,JSON.stringify({...query,limit:65})).reason,"invalid_input");
  const encoded=JSON.stringify(first);
  for(const secret of ["opaque-token-one","opaque-receipt","token-unbound","op-one"])assert.ok(!encoded.includes(secret));
});
test("empty, current admission and saturated snapshots preserve limits and null progress",()=>{
  const empty=snapshot("reserved",{intents:[]}),q={schemaVersion:1,...identity,observedEpoch:1,observedRevision:3,offset:0,limit:64};
  const result=summarizeWorkerRecovery(JSON.stringify(empty),JSON.stringify(q));
  assert.equal(result.receiptProgress.percentage,null);assert.deepEqual(result.rows,[]);assert.equal(result.nextOffset,null);
  const state=snapshot("started",{revision:65});
  for(let i=1;i<64;i++)state.intents.push({...state.intents[0],operationId:"id-"+i,reservationId:"token-"+i});
  const pressure=summarizeWorkerRecovery(JSON.stringify(state),JSON.stringify({...q,observedRevision:65}));
  assert.equal(pressure.capacity.saturated,true);assert.equal(pressure.capacity.unresolved,64);
  assert.equal(pressure.rows[0].status,"admission-pending");assert.equal(pressure.counts.durableBegin,64);
  assert.equal(pressure.receiptProgress.percentage,0);
});
