import test from "node:test";
import assert from "node:assert/strict";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {decodeRecoveryAvailability,recoveryAvailabilityUrl,recoveryDispatchBody,recoveryReceiptRequest,decodeRecoveryDispatchReceipt}=await jiti.import("./assignment-custody-recovery.ts");
const request={team:"team",identity:{incarnationId:"a".repeat(64),leadSessionId:"lead"}};
const candidate={ticketId:"ticket",assignmentId:"previous",expectedUpdatedAt:23,subject:"fixture",target:{name:"worker",memberId:"member",expectedSessionId:"session"},rowKey:"reassign:ticket:previous:23"};
test("availability only accepts complete exact scoped rows, not malformed, cross-team or duplicate rows",()=>{
  const envelope={...request,candidates:[candidate]};
  assert.deepEqual(decodeRecoveryAvailability(envelope,request),envelope);
  for(const bad of [
    {...envelope,team:"other"}, {...envelope,identity:{...request.identity,leadSessionId:"other"}},
    {...envelope,candidates:[candidate,candidate]},
    {...envelope,candidates:[{...candidate,rowKey:"other"}]},
    {...envelope,candidates:[{...candidate,target:{...candidate.target,expectedSessionId:"lead"}}]},
    {...envelope,candidates:[{...candidate,target:{...candidate.target,expectedSessionId:null}}]},
  ])assert.equal(decodeRecoveryAvailability(bad,request),null);
  assert.match(recoveryAvailabilityUrl(request),/^\/api\/teams\/team\/assignments\/recovery\?/);
  assert.deepEqual(recoveryDispatchBody(candidate,request.identity,"id"),{ticketId:"ticket",assignmentId:"previous",expectedUpdatedAt:23,toMember:"worker",identity:request.identity,target:candidate.target,clientRequestId:"id",recoverCustody:true});
  assert.deepEqual(recoveryReceiptRequest(request,candidate,"id"),{...request,ticketId:"ticket",clientRequestId:"id",action:"reassign",recoverCustody:true,rowKey:candidate.rowKey,target:candidate.target});
});
test("recovery receipt decoder refuses legacy, mismatched, failed, old predecessor or fake delivery",()=>{
 const valid={...request,ticketId:"ticket",clientRequestId:"id",action:"reassign",recoverCustody:true,target:candidate.target,
  ok:true,assignment:{id:"new",assignee:"worker",status:"pending",updatedAt:24},delivery:{to:"worker",outcome:"buffered"}};
 assert.deepEqual(decodeRecoveryDispatchReceipt(valid,request,candidate,"id"),{phase:"delivered",outcome:"buffered",receipt:{assignmentId:"new",status:"pending",updatedAt:24}});
 assert.deepEqual(decodeRecoveryDispatchReceipt({...valid,assignment:{...valid.assignment,status:"running"},delivery:{to:"worker",skipped:"already-delivered"}},request,candidate,"id"),{phase:"skipped",receipt:{assignmentId:"new",status:"running",updatedAt:24}});
 for(const bad of [
  {...valid,recoverCustody:undefined},{...valid,ticketId:"other"},{...valid,ok:false},{...valid,clientRequestId:"other"},
  {...valid,target:{...candidate.target,expectedSessionId:"other"}},{...valid,assignment:{...valid.assignment,id:"previous"}},
  {...valid,delivery:{to:"worker",outcome:"failed"}},{...valid,delivery:{to:"worker",outcome:"buffered",skipped:"already-delivered"}},
 ])assert.equal(decodeRecoveryDispatchReceipt(bad,request,candidate,"id"),null);
});
