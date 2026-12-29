import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const { observedMemberRecovery, verifiedReviveReceipt, reviveIdentityOf, reviveTargetOf } = await createJiti(import.meta.url,{tsconfigPaths:true}).import("./useTeamReviveActions.ts");
test("only a live healthy state with a known session clears a revive lock",()=>{
  const original = {status:"aborted",sessionId:"s",circuitBroken:true,lastError:"failure"};
  for(const member of [
    original,{...original,lastError:"another failure"},{...original,status:"running"},
    {...original,status:"idle",circuitBroken:false,sessionId:null},
    {...original,status:"idle",circuitBroken:false,sessionId:"unknown-session"},
    {...original,status:"parked",circuitBroken:false},
    {...original,status:"queued",circuitBroken:false},
  ])assert.equal(observedMemberRecovery(member),false);
  for(const status of ["running","idle","completed"])assert.equal(observedMemberRecovery({...original,status,circuitBroken:false}),true);
});
test("team and member identities must be complete, exact, and non-placeholder",()=>{
  const identity={incarnationId:"incarnation-A",leadSessionId:"lead-A"};
  const snapshot={team:{id:"t",...identity}};
  assert.deepEqual(reviveIdentityOf(snapshot,"t"),identity);
  for(const value of [
    null,{team:{id:"other",...identity}},{team:{id:"t",incarnationId:"t",leadSessionId:"lead-A"}},
    {team:{id:"t",incarnationId:"incarnation-A",leadSessionId:"unknown-session"}},
    {team:{id:"t",incarnationId:"incarnation-A",leadSessionId:null}},
  ])assert.equal(reviveIdentityOf(value,"t"),null);
  assert.deepEqual(reviveTargetOf({id:"id",name:"worker",sessionId:null}),{memberId:"id",name:"worker",expectedSessionId:null});
  assert.deepEqual(reviveTargetOf({id:"id",name:"worker",sessionId:"old-session"}),{memberId:"id",name:"worker",expectedSessionId:"old-session"});
  for(const value of [{id:"",name:"worker",sessionId:null},{id:"id",name:"*",sessionId:null},
    {id:"id",name:"worker",sessionId:"unknown-session"},{id:"id",name:"worker",sessionId:""}])assert.equal(reviveTargetOf(value),null);
});

test("revive acknowledgement requires exact team, action, incarnation, lead, and per-target session echo",()=>{
  const identity={incarnationId:"incarnation-A",leadSessionId:"lead-A"};
  const target={memberId:"member-A",name:"worker",expectedSessionId:null};
  const result={...target,status:"revived",sessionId:"new-session"};
  const payload={ok:true,team:"t",action:"revive",identity,results:[result]};
  const verify=(value,ok=true)=>verifiedReviveReceipt(ok,value,"t",identity,target);
  assert.equal(verify(payload),true);
  for(const value of [
    null,{}, {...payload,team:"other"}, {...payload,action:"add"}, {...payload,ok:false},
    {...payload,identity:undefined},{...payload,identity:{...identity,incarnationId:"incarnation-B"}},
    {...payload,identity:{...identity,leadSessionId:"lead-B"}},
    {...payload,results:[{...result,status:"failed"}]}, {...payload,results:[{...result,status:"uncertain"}]},
    {...payload,results:[{...result,name:"other"}]}, {...payload,results:[{...result,memberId:"member-B"}]},
    {...payload,results:[{...result,expectedSessionId:undefined}]}, {...payload,results:[{...result,expectedSessionId:"other-session"}]},
    {...payload,results:[{...result,sessionId:undefined}]}, {...payload,results:[{...result,sessionId:"unknown-session"}]},
    {...payload,results:[...payload.results,...payload.results]},
  ])assert.equal(verify(value),false);
  assert.equal(verify(payload,false),false);
});

const { removableMember, verifiedRemoveReceipt } = await createJiti(import.meta.url,{tsconfigPaths:true}).import("./useTeamReviveActions.ts");
test("removal is reviewed non-lead exact identity and settled status only",()=>{
 const member={id:"m",name:"QA",sessionId:"s",status:"idle",circuitBroken:false};
 const lead={id:"lead",name:"Lead",sessionId:"lead",status:"running",isLead:true};
 const snapshot={members:[lead,member]};
 assert.equal(removableMember(snapshot,member),member);
 for(const status of ["running","queued","unknown"])assert.equal(removableMember({members:[lead,{...member,status}]},{...member,status}),null);
 for(const expected of [{...member,sessionId:"old"},{...member,status:"failed"},{...member,name:"old"},{...member,circuitBroken:true},lead])assert.equal(removableMember(snapshot,expected),null);
 assert.equal(removableMember({members:[member]},member),null);
 assert.equal(removableMember({members:[lead,member,{...member,id:"duplicate"}]},member),null);
});
test("remove response requires exact action, incarnation and target; failures remain uncertain",()=>{
 const identity={incarnationId:"i",leadSessionId:"l"},target={name:"QA",memberId:"m",expectedSessionId:null};
 const result={...target,status:"removed"},payload={ok:true,team:"red",action:"remove",identity,results:[result]};
 const verify=(data,ok=true)=>verifiedRemoveReceipt(ok,data,"red",identity,target);
 assert.equal(verify(payload),true);
 for(const data of [null,{...payload,action:"revive"},{...payload,team:"blue"},{...payload,ok:false},
   {...payload,identity:{...identity,leadSessionId:"other"}},{...payload,results:[{...result,memberId:"other"}]},
   {...payload,results:[{...result,expectedSessionId:undefined}]},{...payload,results:[{...result,status:"failed"}]},
   {...payload,results:[{...result,status:"uncertain"}]},{...payload,results:[result,result]}]) assert.equal(verify(data),false);
 assert.equal(verify(payload,false),false);
});
