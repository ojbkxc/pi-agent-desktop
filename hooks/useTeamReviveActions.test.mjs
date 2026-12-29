import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { observedMemberRecovery, verifiedReviveReceipt } = await createJiti(import.meta.url,{tsconfigPaths:true}).import("./useTeamReviveActions.ts");
test("only a live healthy state with a known session clears a revive lock",()=>{
  const original = {status:"aborted",sessionId:"s",circuitBroken:true,lastError:"failure"};
  for(const member of [
    original,{...original,lastError:"another failure"},{...original,status:"running"},
    {...original,status:"idle",circuitBroken:false,sessionId:null},
    {...original,status:"parked",circuitBroken:false},
    {...original,status:"queued",circuitBroken:false},
  ])assert.equal(observedMemberRecovery(member),false);
  for(const status of ["running","idle","completed"])assert.equal(observedMemberRecovery({...original,status,circuitBroken:false}),true);
});
test("a matched successful receipt acknowledges dispatch; malformed, failed or conflicting receipts are uncertain",()=>{
  const payload={ok:true,team:"t",action:"revive",results:[{name:"worker",status:"revived"}]};
  assert.equal(verifiedReviveReceipt(true,payload,"t","worker"),true);
  for(const value of [
    null,{}, {...payload,team:"other"}, {...payload,action:"add"}, {...payload,ok:false},
    {...payload,results:[{name:"worker",status:"failed"}]}, {...payload,results:[{name:"other",status:"revived"}]},
    {...payload,results:[...payload.results,...payload.results]},
  ])assert.equal(verifiedReviveReceipt(true,value,"t","worker"),false);
  assert.equal(verifiedReviveReceipt(false,payload,"t","worker"),false);
});
