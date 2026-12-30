import assert from "node:assert/strict";
import test from "node:test";
import {createJiti} from "jiti";
const {createDirectRequestId,directReceipt,directScopeKey,directHeldState,directHeldOperation,setDirectHeld,subscribeDirectHeld}=await createJiti(import.meta.url).import("./direct-message-evidence.ts");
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

test("held request metadata persists across unknown transition and mock reload without storing prompt text",()=>{
 const key=directScopeKey(scope),operation={clientRequestId:"request-fixture-001",mode:"interrupt"},store=new Map();
 const old=globalThis.sessionStorage;
 Object.defineProperty(globalThis,"sessionStorage",{configurable:true,value:{getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v),removeItem:k=>store.delete(k)}});
 try{
  setDirectHeld(key,"pending",operation);assert.deepEqual(directHeldOperation(key),operation);
  setDirectHeld(key,"unknown");assert.deepEqual(directHeldOperation(key),operation);
  assert.deepEqual(JSON.parse([...store.values()][0]),operation);
  // Old browser storage has a held marker but no original identity key.
  setDirectHeld(key,null);store.set("pi.team.direct-message.held:"+key,"1");
  assert.equal(directHeldState(key),"unknown");assert.equal(directHeldOperation(key),null);
 }finally{setDirectHeld(key,null);Object.defineProperty(globalThis,"sessionStorage",{configurable:true,value:old});}
});

test("original receipt decoder rejects foreign request or impossible outcome; pending never contains confirmed evidence",async()=>{
 const {decodeDirectMessageObservation}=await createJiti(import.meta.url).import("../../lib/team-contract/direct-message-receipt.ts");
 const request={...scope,clientRequestId:"request-fixture-001",mode:"followup"};
 const receipt={modeUsed:"followup",outcome:"buffered",messageId:"mail-1",interrupted:false,recordedAt:1700000000000};
 const confirmed={...request,state:"confirmed",receipt};
 assert.deepEqual(decodeDirectMessageObservation(confirmed,request),confirmed);
 for(const bad of [{...confirmed,clientRequestId:"request-fixture-002"},{...confirmed,mode:"steer"},
   {...confirmed,receipt:{...receipt,modeUsed:"interrupt",interrupted:true}},
   {...confirmed,receipt:{...receipt,recordedAt:Number.MAX_SAFE_INTEGER}},
   {...confirmed,state:"unconfirmed",reason:"pending"}]){
   assert.equal(decodeDirectMessageObservation(bad,request),null);
 }
 assert.deepEqual(decodeDirectMessageObservation({...request,state:"unconfirmed",reason:"pending"},request),{...request,state:"unconfirmed",reason:"pending"});
});
