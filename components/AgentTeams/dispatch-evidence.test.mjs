import assert from "node:assert/strict";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {
  ASSIGNMENT_EVIDENCE_KEY,readAssignmentEvidence,beginAssignmentEvidence,finishAssignmentEvidence,
  blockingEvidence,reviewAssignmentConflict,evidenceScope,isEvidenceRunning,observationRequest,reconcileAssignmentEvidence
}=await jiti.import("./dispatch-evidence.ts");
function storage(){
  const map=new Map();
  return {getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,value),clear:()=>map.clear()};
}
function record(suffix,extras={}){
  return {team:"team",identity:{incarnationId:"inc-"+suffix,leadSessionId:"lead-"+suffix},ticketId:"ticket",rowKey:"assign:ticket::",
    clientRequestId:"r-"+suffix,action:"assign",target:{name:"worker",memberId:"member",expectedSessionId:"session"},phase:"pending",...extras};
}
test("unknown locks same incarnation/ticket across suggestion generations while other teams remain usable",()=>{
  const s=storage(),a=record("a"),b=record("b");
  assert.equal(beginAssignmentEvidence(a,s),true);
  assert.equal(isEvidenceRunning(a),true);
  const scope=evidenceScope(a.team,a.identity);
  assert.equal(blockingEvidence(readAssignmentEvidence(s),scope,a.ticketId,"reassign:ticket:a1:2").phase,"pending");
  assert.equal(beginAssignmentEvidence({...a,rowKey:"reassign:ticket:a1:2",clientRequestId:"different"},s),false);
  assert.equal(beginAssignmentEvidence(b,s),true);
  assert.equal(finishAssignmentEvidence(a,"uncertain",undefined,s),true);
  assert.equal(finishAssignmentEvidence(b,"delivered","buffered",s,{assignmentId:"a1",status:"pending",updatedAt:1}),true);
  assert.equal(blockingEvidence(readAssignmentEvidence(s),scope,a.ticketId,"reassign:ticket:a1:2").phase,"uncertain");
  assert.equal(reviewAssignmentConflict(a,s),false);
  assert.equal(blockingEvidence(readAssignmentEvidence(s),evidenceScope(b.team,b.identity),b.ticketId,b.rowKey).outcome,"buffered");
  assert.equal(blockingEvidence(readAssignmentEvidence(s),evidenceScope(b.team,b.identity),b.ticketId,"new-generation"),undefined);
});
test("only exact definite conflict can be reviewed; stale receipt does not affect another operation",()=>{
  const s=storage(),a=record("conflict");
  assert.equal(beginAssignmentEvidence(a,s),true);
  assert.equal(finishAssignmentEvidence(a,"conflict",undefined,s),true);
  assert.equal(reviewAssignmentConflict({...a,target:{...a.target,memberId:"other"}},s),false);
  assert.equal(blockingEvidence(readAssignmentEvidence(s),evidenceScope(a.team,a.identity),a.ticketId,"new-row").phase,"conflict");
  assert.equal(reviewAssignmentConflict(a,s),true);
  assert.equal(blockingEvidence(readAssignmentEvidence(s),evidenceScope(a.team,a.identity),a.ticketId,a.rowKey),undefined);
  const next={...a,clientRequestId:"r-next"};
  assert.equal(beginAssignmentEvidence(next,s),true);
  assert.equal(finishAssignmentEvidence(next,"skipped",undefined,s,{assignmentId:"a2",status:"running",updatedAt:2}),true);
  assert.equal(readAssignmentEvidence(s).length,2);
  assert.deepEqual(readAssignmentEvidence(s)[1].receipt,{assignmentId:"a2",status:"running",updatedAt:2});
});
test("blocked/corrupt storage fails closed; cleared in-flight storage is recovered as unknown without claiming success",()=>{
  const denied={getItem:()=>null,setItem(){throw Error("quota");}};
  assert.equal(beginAssignmentEvidence(record("denied"),denied),false);
  const broken=storage();broken.setItem(ASSIGNMENT_EVIDENCE_KEY,"bad");
  assert.equal(readAssignmentEvidence(broken),null);
  assert.equal(beginAssignmentEvidence(record("bad"),broken),false);
  const s=storage(),a=record("erased");
  assert.equal(beginAssignmentEvidence(a,s),true);
  s.clear();
  assert.equal(beginAssignmentEvidence({...a,clientRequestId:"new"},s),false);
  assert.equal(finishAssignmentEvidence(a,"delivered","buffered",s),false);
  assert.equal(readAssignmentEvidence(s)[0].phase,"uncertain");
  assert.equal(isEvidenceRunning(a),false);
});


test("only exact confirmed historical readback reconciles an unresolved operation, never in-flight or foreign records",()=>{
  const s=storage(),r=record("readback"),input=observationRequest(r);
  const valid={...input,state:"confirmed",outcome:"buffered",receipt:{assignmentId:"a",status:"pending",updatedAt:2}};
  assert.equal(beginAssignmentEvidence(r,s),true);
  assert.equal(reconcileAssignmentEvidence(r,valid,s),false,"live POST cannot be superseded");
  assert.equal(finishAssignmentEvidence(r,"uncertain",undefined,s),true);
  for(const wrong of [{...valid,rowKey:"other"},{...valid,target:{...r.target,memberId:"other"}},{...valid,identity:{...r.identity,incarnationId:"other"}},{...input,state:"unconfirmed",reason:"pending-send"},{...valid,outcome:"failed"},{...valid,reason:"failed"}]){
    assert.equal(reconcileAssignmentEvidence(r,wrong,s),false);
    assert.equal(blockingEvidence(readAssignmentEvidence(s),evidenceScope(r.team,r.identity),r.ticketId,"new").phase,"uncertain");
  }
  assert.equal(reconcileAssignmentEvidence(r,valid,s),true);
  assert.equal(reconcileAssignmentEvidence(r,valid,s),false,"only unresolved record can transition");
  const stored=readAssignmentEvidence(s).find(x=>x.clientRequestId===r.clientRequestId);
  assert.equal(stored.phase,"delivered");assert.equal(stored.readback,true);assert.equal(stored.outcome,"buffered");
  assert.equal(blockingEvidence(readAssignmentEvidence(s),evidenceScope(r.team,r.identity),r.ticketId,r.rowKey).phase,"delivered");
  assert.equal(blockingEvidence(readAssignmentEvidence(s),evidenceScope(r.team,r.identity),r.ticketId,"new"),undefined);
});

test("custody recovery and normal assignment share whole-ticket hold; exact readback cannot accept predecessor or legacy echo",()=>{
  const s=storage(),prev=record("recover",{rowKey:"reassign:ticket:previous:7",action:"reassign",recoverCustody:true,previousAssignmentId:"previous"});
  assert.equal(beginAssignmentEvidence({...prev,previousAssignmentId:undefined},s),false);
  assert.equal(beginAssignmentEvidence(prev,s),true);
  const normal={...record("recover"),clientRequestId:"different"};
  assert.equal(beginAssignmentEvidence(normal,s),false);
  assert.equal(finishAssignmentEvidence(prev,"uncertain",undefined,s),true);
  const input=observationRequest(prev);
  assert.equal(input.recoverCustody,true);
  const valid={...input,state:"confirmed",outcome:"buffered",receipt:{assignmentId:"next",status:"pending",updatedAt:8}};
  assert.equal(reconcileAssignmentEvidence(prev,{...valid,recoverCustody:undefined},s),false);
  assert.equal(reconcileAssignmentEvidence(prev,{...valid,receipt:{...valid.receipt,assignmentId:"previous"}},s),false);
  assert.equal(beginAssignmentEvidence(normal,s),false);
  assert.equal(reconcileAssignmentEvidence(prev,valid,s),true);
  assert.equal(readAssignmentEvidence(s).find(row=>row.clientRequestId===prev.clientRequestId).receipt.assignmentId,"next");
});
