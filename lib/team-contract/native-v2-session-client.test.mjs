import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {NATIVE_V2_SESSION_CAPABILITY_COMMAND:CAP,NATIVE_V2_SESSION_PROBE_COMMAND:PROBE,
  preflightNativeV2SessionWithContext:preflight,queryNativeV2SessionReceiptWithContext:query,
  nativeV2SessionScope:scope,selectNativeV2SessionResult:select}=await jiti.import("./native-v2-session-client.ts");
const {queryNativeV2ProbeCapabilityWithContext:oldPreflight}=await jiti.import("./native-v2-capability.ts");
const {receiptJson}=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-session-replay-receipt.json",import.meta.url),"utf8"));
const {eventPages}=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-session-event-pages.json",import.meta.url),"utf8"));
const ROOT="http://127.0.0.1:30142/";
let next=1;
function context(){
  const counter=next++;
  const cap={schemaVersion:1,kind:"native-independent-v2-session-rehearsal-capability",edition:"independent-dev",root:ROOT,
    feature:"independent-v2-probe",queryFeature:true,queryOptIn:true,v2OptIn:true,sessionOptIn:true,isolatedRunner:true,
    instanceId:counter.toString(16).padStart(64,"0"),capabilityId:(counter+10000).toString(16).padStart(64,"0")};
  const calls=[];
  const ctx={independentDevelopment:true,nativeBridgePresent:true,href:ROOT,async invoke(command,args){
    calls.push({command,args});
    if(command===CAP)return {status:"verified",requestId:args.requestId,capability:cap};
    assert.equal(command,PROBE);
    const r=JSON.parse(args.serialized);
    return {status:"reply",requestId:r.requestId,serialized:receiptJson,eventPages:[...eventPages]};
  }};
  return {ctx,cap,calls};
}
test("actual Rust synthetic receipt verifies; exact independent scope and one-use request",async()=>{
  const {ctx,calls}=context();
  const cap=await preflight(ctx);assert.ok(scope(cap,ctx));assert.equal(calls.length,1);
  assert.equal(calls[0].command,CAP);assert.match(calls[0].args.requestId,/^cap-[0-9a-f-]{36}$/);
  const result=await query(ctx,cap);
  assert.equal(result.status,"ready",JSON.stringify(result));
  assert.equal(result.receipt.revision,3);assert.equal(result.receipt.occupiedSlots,0);
  assert.equal(result.receipt.importAuthorized,false);assert.equal(result.receipt.executionAuthorized,false);
  assert.deepEqual(result.counts,{pending:3,admitted:0,reported:0,accepted:1,rejected:0});
  assert.equal(select(result),result);assert.equal(select(result,scope(cap,ctx)),result);
  assert.equal(select(result,"foreign-scope"),null);assert.equal(select(structuredClone(result)),null);
  assert.ok(Object.isFrozen(result.receipt.taskStates[0].state));
  assert.equal(result.eventPages.length,2);assert.ok(Object.isFrozen(result.eventPages[0].events[0]));
  assert.deepEqual(result.eventPages.flatMap(page=>page.events),result.receipt.events);
  assert.equal(result.eventPages[0].nextHeadSha256,result.eventPages[1].afterHeadSha256);
  assert.equal(result.eventPages[1].nextHeadSha256,result.receipt.headSha256);
  assert.equal(result.eventPages[0].hasMore,true);assert.equal(result.eventPages[1].hasMore,false);
  assert.equal(calls.length,2);assert.equal(calls[1].command,PROBE);
  const frame=JSON.parse(calls[1].args.serialized);
  assert.match(frame.requestId,/^v2-[0-9a-f-]{36}$/);
  assert.deepEqual(frame,{schemaVersion:2,kind:"synthetic-v2-session-event-rehearsal",requestId:frame.requestId,
    fixtureId:"fixture-ingress-dag",teamId:"fixture-ingress-dag:v2-team",incarnationId:"fixture-ingress-dag:v2-inc:review-01",
    planSha256:"8752a1581a149760b527ba45a3e062400e5342429ff277d8269635d3a14e6c79",
    reviewedSnapshotSha256:"d1aaf9d41c935e9b2866966ffe17113e73a83ea5b01e85c9e7ea0b40025cf202"});
  assert.equal((await query(ctx,cap)).status,"spent");assert.equal(calls.length,2);
});
test("ordinary root, unsupported, malformed, stale and old capability never permit dispatch",async()=>{
  for(const bad of [{independentDevelopment:false},{nativeBridgePresent:false},{href:ROOT+"#other"}]){
    const {ctx,calls}=context();Object.assign(ctx,bad);assert.equal(await preflight(ctx),null);assert.equal(calls.length,0);
  }
  for(const bad of [
    cap=>({status:"verified",requestId:"foreign",capability:cap}),
    (cap,id)=>({status:"unsupported",requestId:id}),
    ()=>({status:"rejected",code:"invalid_request_id"}),
    (cap,id)=>({status:"verified",requestId:id,capability:{...cap,sessionOptIn:false}}),
    (cap,id)=>({status:"verified",requestId:id,capability:{...cap,kind:"native-independent-v2-rehearsal-capability"}}),
    (cap,id)=>({status:"verified",requestId:id,capability:{...cap,unexpected:true}}),
    (cap,id)=>({status:"verified",requestId:id,capability:{...cap,capabilityId:cap.instanceId}}),
  ]){
    const {ctx,cap}=context();ctx.invoke=async(_command,args)=>bad(cap,args.requestId);assert.equal(await preflight(ctx),null);
  }
  const {ctx,cap,calls}=context();
  const old=await oldPreflight({...ctx,invoke:async(_command,{requestId})=>{
    const {sessionOptIn,...old}=cap;assert.equal(sessionOptIn,true);
    return {status:"verified",requestId,capability:{...old,kind:"native-independent-v2-rehearsal-capability"}};
  }});
  assert.ok(old);assert.equal(scope(old,ctx),null);assert.equal((await query(ctx,old)).status,"unsupported");
  const fresh=await preflight(ctx);assert.equal(scope(structuredClone(fresh),ctx),null);
  assert.equal((await query(ctx,structuredClone(fresh))).status,"unsupported");assert.equal(calls.length,1);
});
test("altered receipt, foreign correlation, excessive data and arbitrary outer fields fail closed",async()=>{
  for(const transform of [
    r=>({...r,requestId:"foreign"}),r=>({...r,serialized:"x".repeat(17000)}),r=>({...r,extra:true}),
    r=>{const p=JSON.parse(r.serialized);p.executionAuthorized=true;return {...r,serialized:JSON.stringify(p)};},
    r=>{const p=JSON.parse(r.serialized);p.revision=2;return {...r,serialized:JSON.stringify(p)};},
    r=>{const p=JSON.parse(r.serialized);p.taskStates[1].state={state:"accepted",resultId:"forged",reviewerId:"forged"};return {...r,serialized:JSON.stringify(p)};},
    ()=>({status:"rejected",code:"scope_mismatch"}),()=>({status:"unsupported"}),
  ]){
    const {ctx}=context(),cap=await preflight(ctx);
    const invoke=ctx.invoke;ctx.invoke=async(cmd,args)=>transform(await invoke(cmd,args));
    const result=await query(ctx,cap);assert.notEqual(result.status,"ready");
    assert.equal("receipt" in result,false);assert.equal((await query(ctx,cap)).status,"spent");
  }
});
test("native cursor page evidence must be exact, complete, same snapshot and independently verified",async()=>{
  const patchPage=(r,index,mutation)=>{
    const pages=[...r.eventPages],page=JSON.parse(pages[index]);mutation(page);pages[index]=JSON.stringify(page);
    return {...r,eventPages:pages};
  };
  for(const mutate of [
    r=>{const noPages={...r};delete noPages.eventPages;return noPages;},
    r=>({...r,eventPages:r.eventPages.slice(0,1)}),
    r=>({...r,eventPages:[...r.eventPages].reverse()}),
    r=>({...r,eventPages:[r.eventPages[0],r.eventPages[0]]}),
    r=>({...r,eventPages:[r.eventPages[0],r.eventPages[1]+" "]}),
    r=>({...r,eventPages:["x".repeat(8193),r.eventPages[1]]}),
    r=>patchPage(r,0,p=>p.snapshotRevision=2),
    r=>patchPage(r,0,p=>p.snapshotHeadSha256="0".repeat(64)),
    r=>patchPage(r,1,p=>p.scope.incarnationId="foreign"),
    r=>patchPage(r,1,p=>p.afterHeadSha256="0".repeat(64)),
    r=>patchPage(r,1,p=>p.afterRevision=1),
    r=>patchPage(r,0,p=>p.hasMore=false),
    r=>patchPage(r,1,p=>p.hasMore=true),
    r=>patchPage(r,1,p=>p.nextHeadSha256="0".repeat(64)),
    r=>patchPage(r,1,p=>p.events=[]),
    r=>patchPage(r,1,p=>p.executionAuthorized=true),
    r=>patchPage(r,0,p=>p.events[0].envelope.actorId="fake"),
    r=>patchPage(r,0,p=>p.extra="fake"),
  ]){
    const {ctx}=context(),cap=await preflight(ctx),invoke=ctx.invoke;
    ctx.invoke=async(cmd,args)=>mutate(await invoke(cmd,args));
    const result=await query(ctx,cap);assert.equal(result.status,"invalid");
    assert.equal("receipt" in result,false);assert.equal("eventPages" in result,false);
    assert.equal((await query(ctx,cap)).status,"spent");
  }
});
test("timeout and abort discard late native replies and do not retry or issue evidence",async()=>{
  const {ctx}=context();const cap=await preflight(ctx);
  let done;ctx.invoke=()=>new Promise(resolve=>{done=resolve;});
  const controller=new AbortController();
  const pending=query(ctx,cap,{signal:controller.signal});controller.abort();
  const result=await pending;assert.equal(result.status,"unavailable");
  done({status:"reply",requestId:"late",serialized:receiptJson});
  assert.equal((await query(ctx,cap)).status,"spent");
  const second=context(),other=await preflight(second.ctx);
  second.ctx.invoke=()=>new Promise(()=>{});
  assert.equal((await query(second.ctx,other,{timeoutMs:2})).status,"unavailable");
  assert.equal((await query(second.ctx,other)).status,"spent");
  const third=context();third.ctx.invoke=()=>new Promise(()=>{});
  assert.equal(await preflight(third.ctx,{timeoutMs:2}),null);
});
