import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
const {
  NATIVE_V2_PROBE_COMMAND, NATIVE_V2_PROBE_ROOT, NATIVE_V2_PROBE_RESPONSE_MAX_BYTES,
  queryNativeV2Receipt, queryNativeV2ReceiptWithContext, selectNativeV2ReceiptView,
}=await createJiti(import.meta.url).import("./native-v2-probe.ts");
const fixture=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-replay-receipts.json",import.meta.url),"utf8"));
const final=fixture.cases[2].receiptJson;
const context=invoke=>({desktop:true,href:NATIVE_V2_PROBE_ROOT,invoke});
const reply=(args,serialized=final)=>({status:"reply",requestId:JSON.parse(args.serialized).requestId,serialized});
const check=(expected,actual)=>assert.deepEqual(actual,expected);

test("fixed request goes to one exact native command, checks independent Rust-pinned final receipt and yields only frozen synthetic evidence",async()=>{
  let calls=0;
  const result=await queryNativeV2ReceiptWithContext(context(async(command,args)=>{
    calls++;
    assert.equal(command,NATIVE_V2_PROBE_COMMAND);
    assert.deepEqual(Object.keys(args),["serialized"]);
    const request=JSON.parse(args.serialized);
    assert.match(request.requestId,/^v2-[0-9a-f-]{36}$/);
    assert.deepEqual(request,{
      schemaVersion:2,kind:"synthetic-v2-command-rehearsal",requestId:request.requestId,
      fixtureId:fixture.plan.fixtureId,teamId:fixture.plan.teamId,incarnationId:fixture.plan.incarnationId,planSha256:fixture.planSha256,
    });
    assert.equal("path" in request,false);
    assert.equal("commands" in request,false);
    return reply(args);
  }));
  assert.equal(calls,1);
  assert.equal(result.status,"ready");
  assert.equal(result.provenance,"native-fixed-synthetic-rehearsal");
  assert.equal(result.receipt.revision,fixture.cases[2].revision);
  assert.equal(result.receipt.headSha256,fixture.cases[2].headSha256);
  assert.equal(JSON.stringify(result.receipt),final);
  assert.deepEqual(result.counts,{pending:1,admitted:0,reported:0,accepted:2,rejected:1});
  assert.equal(result.receipt.occupiedSlots,0);
  assert.equal(result.receipt.importAuthorized,false);
  assert.equal(result.receipt.executionAuthorized,false);
  assert.equal(selectNativeV2ReceiptView(result),result);
  assert.ok(Object.isFrozen(result.receipt.plan.tasks[1].dependencyIds));
  assert.ok(Object.isFrozen(result.receipt.taskStates[2].state));
  assert.throws(()=>{result.receipt.taskStates[2].state.state="accepted";},TypeError);
  check({status:"unavailable",reason:"unverified-result"},selectNativeV2ReceiptView(structuredClone(result)));
  check({status:"unavailable",reason:"unverified-result"},selectNativeV2ReceiptView(JSON.parse(final)));
  check({status:"not-requested"},selectNativeV2ReceiptView(null));
});
test("absent bridge, stable/foreign URI and non-root navigation never invoke any command",async()=>{
  let calls=0;
  const invoke=async()=>{calls++;return {status:"unsupported"};};
  for(const candidate of [
    {desktop:false,href:NATIVE_V2_PROBE_ROOT},
    ...["http://localhost:30142/","http://127.0.0.1:30141/","https://127.0.0.1:30142/",
      "http://127.0.0.1:30142/team","http://127.0.0.1:30142/?q=1","http://127.0.0.1:30142/#fragment",
      "http://user:password@127.0.0.1:30142/","http://127.0.0.1:30142","http://127.0.0.1:30142.evil/"].map(href=>({desktop:true,href})),
  ]){
    check({status:"unsupported",reason:"outside-native-independent-root"},await queryNativeV2ReceiptWithContext({...candidate,invoke}));
  }
  assert.equal(calls,0);
  check({status:"unsupported",reason:"outside-native-independent-root"},await queryNativeV2Receipt());
});
test("native gate denial, native rejection, missing IPC and unsafe outer replies fail closed without fallback",async()=>{
  const expected=[
    [{status:"unsupported"},{status:"unsupported",reason:"native-gate-unsupported"}],
    ...["invalid_frame","scope_mismatch","frame_too_large","full","fixture_unavailable","reply_lost","cleanup_failed","unsupported_platform"].map(code=>[
      {status:"rejected",code},{status:"rejected",code},
    ]),
    [{status:"rejected",code:"invented"},{status:"invalid",reason:"malformed-reply"}],
    [{status:"unsupported",serialized:final},{status:"invalid",reason:"malformed-reply"}],
    [{status:"reply",serialized:final},{status:"invalid",reason:"malformed-reply"}],
    [{status:"reply",requestId:"wrong",serialized:final},{status:"invalid",reason:"uncorrelated-reply"}],
    [{status:"ok",schemaVersion:1},{status:"invalid",reason:"malformed-reply"}],
    [null,{status:"invalid",reason:"malformed-reply"}],
  ];
  let calls=0;
  for(const [value,wanted] of expected){
    const result=await queryNativeV2ReceiptWithContext(context(async()=>{calls++;return value;}));
    check(wanted,result);
    assert.equal("receipt" in result,false);
  }
  assert.equal(calls,expected.length);
  let getterCalls=0;
  const accessor={get status(){getterCalls++;return "reply";}};
  check({status:"invalid",reason:"malformed-reply"},await queryNativeV2ReceiptWithContext(context(async()=>accessor)));
  assert.equal(getterCalls,0);
  const missing=await queryNativeV2ReceiptWithContext(context(async()=>{throw new Error("private native error/path");}));
  check({status:"unavailable",reason:"bridge-error"},missing);
  assert.equal(JSON.stringify(missing).includes("private native"),false);
});
test("old request correlation, older heads, forged acceptance, tampered scope/plan and invalid raw wire are refused",async()=>{
  let previousRequestId;
  const first=await queryNativeV2ReceiptWithContext(context(async(_,args)=>{
    const value=reply(args);previousRequestId=value.requestId;return value;
  }));
  assert.equal(first.status,"ready");
  check({status:"invalid",reason:"uncorrelated-reply"},await queryNativeV2ReceiptWithContext(context(async(_,args)=>{
    assert.notEqual(JSON.parse(args.serialized).requestId,previousRequestId);
    return {status:"reply",requestId:previousRequestId,serialized:final};
  })));
  const payloads=[
    fixture.cases[0].receiptJson,fixture.cases[1].receiptJson,
    final.replace('"schemaVersion":2','"schemaVersion":2,"schemaVersion":2'),
    JSON.stringify({schemaVersion:1,teamId:fixture.plan.teamId,revision:9}),
  ];
  for(const mutate of [
    r=>r.schemaVersion=3,
    r=>r.scope.incarnationId="fixture-v2-dag:v2-inc:other",
    r=>r.plan.tasks[1].dependencyIds=[],
    r=>r.headSha256="0".repeat(64),
    r=>r.revision=3,
    r=>r.events.pop(),
    r=>r.events[0].envelope.command.taskId=fixture.plan.tasks[1].taskId,
    r=>r.taskStates[2].state={state:"accepted",resultId:"fixture-v2-dag:result:fake",reviewerId:"fixture-v2-dag:member:reviewer"},
    r=>r.executionAuthorized=true,
    r=>r.importAuthorized=true,
  ]){
    const altered=JSON.parse(final);mutate(altered);payloads.push(JSON.stringify(altered));
  }
  for(const serialized of payloads){
    const result=await queryNativeV2ReceiptWithContext(context(async(_,args)=>reply(args,serialized)));
    check({status:"invalid",reason:"receipt-verification-failed"},result);
    assert.equal("receipt" in result,false);
  }
  for(const text of ["x".repeat(NATIVE_V2_PROBE_RESPONSE_MAX_BYTES+1),"界".repeat(NATIVE_V2_PROBE_RESPONSE_MAX_BYTES/2)]){
    check({status:"invalid",reason:"receipt-too-large"},await queryNativeV2ReceiptWithContext(context(async(_,args)=>reply(args,text))));
  }
  check({status:"invalid",reason:"malformed-reply"},await queryNativeV2ReceiptWithContext(context(async(_,args)=>({...reply(args),path:"/not-a-fixture"}))));
});
test("abort/deadline discard late replies without automatic resubmission",async()=>{
  let calls=0;
  const pre=new AbortController();pre.abort();
  check({status:"unavailable",reason:"cancelled"},await queryNativeV2ReceiptWithContext(context(async(_,args)=>{calls++;return reply(args);}),{signal:pre.signal}));
  assert.equal(calls,0);
  let resolveLate;
  const pending=queryNativeV2ReceiptWithContext(context(async(_,args)=>{
    calls++;
    return new Promise(resolve=>{resolveLate=()=>resolve(reply(args));});
  }),{timeoutMs:10});
  const timed=await pending;
  check({status:"unavailable",reason:"timeout"},timed);
  resolveLate();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.equal(selectNativeV2ReceiptView(timed).status,"unavailable");
  const abort=new AbortController();
  let finish;
  const cancelling=queryNativeV2ReceiptWithContext(context(async(_,args)=>{
    calls++;return new Promise(resolve=>{finish=()=>resolve(reply(args));});
  }),{signal:abort.signal});
  abort.abort();
  check({status:"unavailable",reason:"cancelled"},await cancelling);
  finish();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,2);
});
