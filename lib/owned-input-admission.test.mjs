import assert from "node:assert/strict";
import test from "node:test";
import {randomUUID, createHash} from "node:crypto";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url);
const {createOwnedInputAttempt}=await jiti.import("./owned-input-admission.ts");
const {ComposerQueue,disposeComposerQueueState}=await jiti.import("./composer-queue.ts");
const image={type:"image",data:"aGk=",mimeType:"image/png"};
const sha=s=>createHash("sha256").update(s).digest("hex");
function fixture(t) {
  const sessionId=randomUUID(),incarnationId="fixture-incarnation";
  let generation=0;
  const queue=new ComposerQueue(sessionId,{canDeliver:()=>false,deliver:async()=>assert.fail("no automatic delivery"),changed(){},failed(){}});
  t.after(()=>{queue.dispose();disposeComposerQueueState(sessionId);});
  const claimed=new Set();
  const ticket=item=>({sessionId,incarnationId,generation,messageId:item.id,delivery:"followUp"});
  const isCurrent=key=>key.sessionId===sessionId&&key.incarnationId===incarnationId&&key.generation===generation&&key.delivery==="followUp"&&queue.snapshot().some(i=>i.id===key.messageId);
  const claim=key=>{const id=JSON.stringify(key);if(!isCurrent(key)||claimed.has(id))return false;claimed.add(id);return true;};
  return {queue,ticket,isCurrent,claim,claimed,revoke(){generation++;queue.pause();}};
}
test("real ComposerQueue retains original IDs/attachments on pre-invocation Recall fence",async t=>{
 const f=fixture(t);const a=f.queue.enqueue("same",[image]),other=f.queue.enqueue("same");f.queue.pause();const before=f.queue.snapshot();const entered=Promise.withResolvers(),release=Promise.withResolvers();let invocations=0;
 const attempt=createOwnedInputAttempt(f.ticket(a),a);
 const options={isCurrent:f.isCurrent,claim:f.claim,normalize:async original=>{entered.resolve();await release.promise;return{...original,text:"normalized"};},invoke:async()=>{invocations++;}};
 const pending=attempt.run(options);assert.equal(attempt.run(options),pending);await entered.promise;f.revoke();release.resolve();const result=await pending;
 assert.equal(result.status,"confirmed_unsent");assert.equal(result.reason,"stale_before_invoke");assert.equal(invocations,0);assert.equal(f.claimed.size,0);assert.deepEqual(f.queue.snapshot(),before);
 assert.equal(result.facts.original.textSha256,sha("same"));assert.equal(result.facts.normalized.textSha256,sha("normalized"));assert.deepEqual(result.facts.original.attachments,[{id:a.id+":0",mimeType:"image/png",byteLength:2,sha256:sha(Buffer.from("aGk=","base64"))}]);assert.deepEqual(result.facts.normalized.attachments,result.facts.original.attachments);assert.equal(f.queue.take(other.id).id,other.id);assert.deepEqual(f.queue.snapshot(),[a]);
});
test("only owner CAS authorizes one physical invocation; original remains until accepted receipt",async t=>{
 const f=fixture(t),a=f.queue.enqueue("original",[image]),other=f.queue.enqueue("original");f.queue.pause();const key=f.ticket(a);let invocations=0;
 const options={isCurrent:f.isCurrent,claim:f.claim,normalize:async input=>({...input,text:"normalized"}),invoke:async (input,accept,ticket)=>{invocations++;assert.deepEqual(ticket,key);assert.equal(input.text,"normalized");assert.deepEqual(input.attachments,[{...image,id:a.id+":0"}]);accept("queued");}};
 const first=await createOwnedInputAttempt(key,a).run(options);assert.equal(first.status,"accepted");assert.equal(first.disposition,"queued");assert.equal(first.scopeCurrent,true);assert.equal(first.sdkSettlement,"resolved");assert.deepEqual(f.queue.snapshot(),[a,other]);
 const duplicate=await createOwnedInputAttempt(key,a).run(options);assert.equal(duplicate.status,"uncertain");assert.equal(duplicate.reason,"claim_not_granted");assert.equal(duplicate.sdkSettlement,"not_invoked");assert.equal(invocations,1);assert.deepEqual(f.queue.take(a.id),a);assert.deepEqual(f.queue.snapshot(),[other]);
});
for(const [label,invoke,expected] of [["throw before receipt",async()=>{throw Error("secret fixture");},"uncertain"],["missing receipt",async()=>{},"uncertain"],["conflicting receipt",async(_input,accept)=>{accept("queued");accept("started");},"uncertain"],["accepted then reject",async(_input,accept)=>{accept("queued");throw Error("secret fixture");},"accepted"]])test("receipt classification "+label,async t=>{
 const f=fixture(t),a=f.queue.enqueue("original",[image]);f.queue.pause();const result=await createOwnedInputAttempt(f.ticket(a),a).run({isCurrent:f.isCurrent,claim:f.claim,normalize:async i=>i,invoke});assert.equal(result.status,expected);assert.doesNotMatch(JSON.stringify(result),/secret fixture/);assert.deepEqual(f.queue.snapshot(),[a]);if(label==="accepted then reject")assert.equal(result.sdkSettlement,"rejected");
});
test("normalization cannot drop source attachment identity",async t=>{
 const f=fixture(t),a=f.queue.enqueue("original",[image]);f.queue.pause();const result=await createOwnedInputAttempt(f.ticket(a),a).run({isCurrent:f.isCurrent,claim:f.claim,normalize:async input=>({...input,attachments:[]}),invoke:async()=>assert.fail("no invocation")});assert.equal(result.status,"confirmed_unsent");assert.equal(result.reason,"normalization_failed");assert.equal(f.claimed.size,0);assert.deepEqual(f.queue.snapshot(),[a]);
});
test("thrown claim is ambiguous rather than an invitation to resend",async t=>{
 const f=fixture(t),a=f.queue.enqueue("original");f.queue.pause();
 const result=await createOwnedInputAttempt(f.ticket(a),a).run({isCurrent:f.isCurrent,claim:()=>{throw Error("unknown owner state");},normalize:async input=>input,invoke:async()=>assert.fail("no invocation")});
 assert.equal(result.status,"uncertain");assert.equal(result.reason,"claim_not_granted");assert.equal(result.sdkSettlement,"not_invoked");assert.deepEqual(f.queue.snapshot(),[a]);
});
