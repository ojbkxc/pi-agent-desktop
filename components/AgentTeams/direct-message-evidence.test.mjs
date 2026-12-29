import assert from "node:assert/strict";
import test from "node:test";
import {createJiti} from "jiti";
const {createDirectRequestId,directReceipt,directScopeKey,directHeldState,setDirectHeld,subscribeDirectHeld}=await createJiti(import.meta.url).import("./direct-message-evidence.ts");
const scope={team:"red",identity:{incarnationId:"inc",leadSessionId:"lead"},target:{name:"QA",memberId:"a",expectedSessionId:"worker"}};
const requestId="id-fixture",base={...scope,clientRequestId:requestId,to:"QA",modeRequested:"followup",modeUsed:"followup",interrupted:false,ok:true,outcome:"buffered",messageId:"m"};
test("exact direct receipt never treats wrong scope, contradiction or unconfirmed transport as delivery",()=>{
 assert.equal(directReceipt(true,base,scope,requestId,"followup"),"buffered");
 assert.equal(directReceipt(true,{...base,outcome:"woken"},scope,requestId,"followup"),"woken");
 for(const changes of [{clientRequestId:"old"},{identity:{...scope.identity,incarnationId:"new"}},{target:{...scope.target,expectedSessionId:"other"}},
  {outcome:"buffered",targets:[{to:"QA",outcome:"failed"}]},{messageId:null},{modeUsed:"interrupt"},{error:"lost"}]){
  assert.equal(directReceipt(true,{...base,...changes},scope,requestId,"followup"),"unknown");
 }
 assert.equal(directReceipt(false,base,scope,requestId,"followup"),"unknown");
 assert.equal(directReceipt(false,{...base,ok:false,outcome:"rejected",code:"message_scope_rejected"},scope,requestId,"followup"),"rejected");
});
test("pending and ambiguous UI lock notify remounted inspector but never transfer across team or session",()=>{
 const key=directScopeKey(scope),other=directScopeKey({...scope,team:"other"}),newSession=directScopeKey({...scope,target:{...scope.target,expectedSessionId:"new"}});
 let seen=[];
 const cleanup=subscribeDirectHeld(()=>seen.push(directHeldState(key)));
 try{
  assert.equal(directHeldState(key),null);
  setDirectHeld(key,"pending");assert.equal(directHeldState(key),"pending");
  assert.equal(directHeldState(other),null);assert.equal(directHeldState(newSession),null);
  setDirectHeld(key,"unknown");assert.equal(directHeldState(key),"unknown");
  setDirectHeld(key,null);assert.deepEqual(seen,["pending","unknown",null]);
 }finally{cleanup();setDirectHeld(key,null);}
});

test("request identity also works on plain HTTP without randomUUID and fails closed without randomness",()=>{
 assert.equal(createDirectRequestId({getRandomValues:bytes=>bytes.fill(0xab)}),"ab".repeat(16));
 assert.equal(createDirectRequestId({}),null);
});
