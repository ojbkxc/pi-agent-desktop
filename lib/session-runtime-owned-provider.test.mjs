// Actual opt-in Linux Rust run journal + loopback HTTP + durable receipt.
// Fixed synthetic fixture only; no user credentials, model or execution.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url);
const {streamReducer,INITIAL_STREAMING_STATE}=await jiti.import("./streaming-message.ts");
const {parseAgentEventFrameV1}=await jiti.import("./agent-event-contract.ts");
const binary=fileURLToPath(new URL("../src-tauri/crates/session-runtime/target/debug/session-runtime",import.meta.url));
const real={skip:!(process.platform==="linux"&&process.env.PI_RUST_OWNED_PROVIDER_RUN_TEST==="1")&&"explicit opt-in actual Linux native provider runner required"};
const sha=(...parts)=>{const h=createHash("sha256");for(const part of parts)h.update(part);return h.digest("hex");};
const REQUEST='{"model":"fixture-model","messages":[{"role":"user","content":"fixture prompt"}],"stream":true,"stream_options":{"include_usage":true}}';
const requestSha=sha("pi-independent-owned-provider-request-v1\0",REQUEST);
const keys=(value,expected)=>assert.deepEqual(Object.keys(value).sort(),[...expected].sort());
function run(args){
 const result=spawnSync(binary,args,{encoding:"utf8",timeout:15000,killSignal:"SIGKILL",maxBuffer:65536});
 assert.equal(result.error,undefined,result.error?.message);assert.equal(result.signal,null);assert.equal(result.stderr,"");return result;
}
function expectedHead(previous,scope,runId,attemptId,revision,requestId,command){
 const envelope={schemaVersion:1,scope,requestId,expectedRevision:revision-1,runId,attemptId,command};
 return sha("pi-independent-run-event-v1\0",previous,JSON.stringify({revision,envelope}));
}
const orderedCheckpoint=p=>({revision:p.revision,headSha256:p.headSha256});
function replay(events){
 let state=INITIAL_STREAMING_STATE;
 for(const [i,delta] of events.entries()){
  assert.ok(!["done","error","agent_end","agent_settled","prompt_done"].includes(delta.type));
  if(i===0){assert.deepEqual(delta,{type:"start"});state=streamReducer(state,{type:"start"});state=streamReducer(state,{type:"snapshot",message:{role:"assistant",content:[],provider:"fixture-provider",model:"fixture-model"}});}
  else {const parsed=parseAgentEventFrameV1(JSON.stringify({type:"message_update",assistantMessageEvent:delta}));state=streamReducer(state,{type:"delta",event:parsed.assistantMessageEvent});}
 }
 return state;
}
test("actual native owned HTTP run receipt binds durable admission/cancel/step hashes without whole-agent completion",real,()=>{
 const result=run(["--synthetic-owned-provider-run"]);assert.equal(result.status,0);const report=JSON.parse(result.stdout);keys(report,["schemaVersion","status","cases","executionAuthorized"]);
 assert.equal(report.status,"verified");assert.equal(report.schemaVersion,1);assert.equal(report.executionAuthorized,false);
 assert.deepEqual(report.cases.map(c=>c.case),["finished_tool_use","cancelled_partial"]);
 for(const c of report.cases){
  keys(c,["case","admitted","hostStarted","cancelRequested","providerReceipt","evidence","projection","reopenedVerified","historicalDuplicateVerified","temporaryStoreRemoved","executionAuthorized"]);
  const cancelled=c.case==="cancelled_partial",receipt=JSON.parse(c.providerReceipt),scope=receipt.scope;
  keys(receipt,["schemaVersion","scope","runId","attemptId","requestSha256","admitted","hostStarted","cancelRequested","response","events"]);
  assert.deepEqual(scope,{sessionId:"fixture-session",incarnationId:"fixture-incarnation"});assert.equal(receipt.schemaVersion,1);
  const runId="fixture-provider-run-"+c.case,attemptId="fixture-provider-attempt-"+c.case;
  assert.equal(receipt.runId,runId);assert.equal(receipt.attemptId,attemptId);assert.equal(receipt.requestSha256,requestSha);
  const genesis=sha("pi-independent-run-genesis-v1\0",JSON.stringify(scope));
  const admittedHead=expectedHead(genesis,scope,runId,attemptId,1,"fixture-provider-admit",{kind:"admit",inputSha256:requestSha});
  assert.deepEqual(orderedCheckpoint(c.admitted),{revision:1,headSha256:admittedHead});assert.deepEqual(receipt.admitted,orderedCheckpoint(c.admitted));assert.equal(c.admitted.active.phase,"admitted");
  const hostHead=expectedHead(admittedHead,scope,runId,attemptId,2,"fixture-provider-host",{kind:"observe_host_started",evidenceId:"fixture-native-host-start"});
  assert.deepEqual(orderedCheckpoint(c.hostStarted),{revision:2,headSha256:hostHead});assert.deepEqual(receipt.hostStarted,orderedCheckpoint(c.hostStarted));assert.equal(c.hostStarted.active.hostStarted,true);
  let previous=hostHead,revision=3;
  if(cancelled){
   previous=expectedHead(hostHead,scope,runId,attemptId,3,"fixture-provider-cancel",{kind:"request_cancel"});revision=4;
   assert.deepEqual(orderedCheckpoint(c.cancelRequested),{revision:3,headSha256:previous});assert.deepEqual(receipt.cancelRequested,orderedCheckpoint(c.cancelRequested));
   assert.equal(c.cancelRequested.active.cancelRequested,true);assert.equal(c.cancelRequested.active.settlement,null);
   assert.deepEqual(receipt.response.step.termination,{kind:"unknown",error:"cancelled_locally"});assert.equal(receipt.response.transportIssue,"cancelled_locally");
   assert.deepEqual(receipt.events,[{type:"start"},{type:"thinking_start",contentIndex:0},{type:"thinking_delta",contentIndex:0,delta:"思考。"}]);
  }else{
   assert.equal(c.cancelRequested,null);assert.equal(receipt.cancelRequested,null);
   assert.deepEqual(receipt.response.step.termination,{kind:"provider_finish",reason:"tool_use"});assert.equal(receipt.response.transportIssue,null);
  }
  const evidence=c.evidence,disposition=cancelled?{kind:"unknown"}:{kind:"finished",reason:"tool_use"};
  keys(evidence,["schemaVersion","evidenceId","requestSha256","receiptSha256","eventCount","disposition"]);
  const expectedEvidence={schemaVersion:1,evidenceId:"fixture-actual-provider-step",requestSha256:requestSha,receiptSha256:sha("pi-independent-owned-provider-receipt-v1\0",c.providerReceipt),eventCount:receipt.events.length,disposition};
  assert.deepEqual(evidence,expectedEvidence);
  const finalHead=expectedHead(previous,scope,runId,attemptId,revision,"fixture-provider-step",{kind:"observe_provider_step",evidence:expectedEvidence});
  assert.deepEqual(orderedCheckpoint(c.projection),{revision,headSha256:finalHead});assert.deepEqual(c.projection.active.providerStep,evidence);
  assert.equal(c.projection.active.phase,cancelled?"uncertain":"running");assert.equal(c.projection.active.cancelRequested,cancelled);
  assert.equal(c.projection.active.settlement,null);assert.equal(c.projection.lastSettled,null);assert.equal(c.projection.executionAuthorized,false);
  assert.equal(c.reopenedVerified,true);assert.equal(c.historicalDuplicateVerified,true);assert.equal(c.temporaryStoreRemoved,true);assert.equal(c.executionAuthorized,false);
  const state=replay(receipt.events);
  assert.equal(state.isStreaming,true,"provider evidence is not a whole-agent terminal event");
  assert.deepEqual(state.streamingMessage.content,cancelled?[{type:"thinking",thinking:"思考。"}]:[
    {type:"thinking",thinking:"思考。"},
    {type:"text",text:"查看 🌍"},
    {type:"toolCall",toolCallId:"fixture-read",toolName:"read",input:{path:"fixture.txt"}}
  ]);
 }
});
test("owned provider runner rejects additional path/model/endpoint selector",real,()=>{
 const result=run(["--synthetic-owned-provider-run","unexpected-fixture-selector"]);
 assert.equal(result.status,2);assert.equal(result.stdout,"");
});
