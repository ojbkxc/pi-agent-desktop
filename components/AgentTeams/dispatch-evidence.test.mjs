import assert from "node:assert/strict";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {
  ASSIGNMENT_EVIDENCE_KEY,readAssignmentEvidence,beginAssignmentEvidence,finishAssignmentEvidence,
  blockingEvidence,reviewAssignmentConflict,evidenceScope,isEvidenceRunning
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
