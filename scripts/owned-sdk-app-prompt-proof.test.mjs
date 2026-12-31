import assert from "node:assert/strict";
import test from "node:test";
import {mkdir,mkdtemp,realpath,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createFixturePromptEvents,verifyOwnedPromptTranscript} from "./owned-sdk-app-prompt-proof.mjs";
const id="fixture-id",prompt="fixture PIXH request",reply="fixture PIXH response";
const assistant={role:"assistant",provider:"synthetic",model:"plain",stopReason:"stop",content:[{type:"text",text:reply}],usage:{input:11,output:3,totalTokens:14}};
const events=[{type:"connected",sessionId:id,epoch:"fixture",seq:0,running:false,isStreaming:false},{type:"agent_start",seq:1},
 {type:"message_update",seq:2,assistantMessageEvent:{type:"text_delta",delta:"fixture PIXH "}},{type:"message_update",seq:3,assistantMessageEvent:{type:"text_delta",delta:"response"}},
 {type:"message_end",seq:4,message:assistant},{type:"agent_end",seq:5},{type:"agent_settled",seq:6,aborted:false},{type:"prompt_done",seq:7}];
const run=values=>{const proof=createFixturePromptEvents(id);for(const event of values)proof.accept(event);return proof.proof();};
test("bounded proof requires exact assistant stop, usage, settled and wrapper completion",()=>{
 assert.deepEqual(run(events),{streamedTextDeltas:2});
 assert.throws(()=>run(events.slice(0,-1)),/incomplete/);
 assert.throws(()=>run(events.filter(e=>e.type!=="agent_settled")),/prompt-done/);
 assert.throws(()=>run(events.map(e=>e.type==="message_end"?{...e,message:{...assistant,stopReason:"error"}}:e)),/assistant-end/);
 assert.throws(()=>run(events.map(e=>e.type==="agent_settled"?{...e,aborted:true}:e)),/settled/);
 assert.throws(()=>run(events.map(e=>e.type==="prompt_done"?{...e,subagentsActive:true}:e)),/prompt-done/);
 assert.throws(()=>run(events.map(e=>e.seq===3?{...e,seq:2}:e)),/event-sequence/);
 assert.throws(()=>run([...events.slice(0,2),{type:"tool_execution_start",seq:2},...events.slice(2)]),/unexpected-event/);
});
test("fixed synthetic transcript validator refuses missing assistant terminal or extra persisted transcript",async t=>{
 const root=await mkdtemp(join(await realpath(tmpdir()),"pixh-owned-prompt-proof-"));t.after(()=>rm(root,{recursive:true,force:true}));
 const sessions=join(root,"sessions"),cwd=join(root,"workspace"),dir=join(sessions,"fixture");
 await mkdir(dir,{recursive:true});await mkdir(cwd);const sessionFile=join(dir,"fixture.jsonl");
 const header={type:"session",id,cwd,version:3};
 const payload=[header,{type:"message",message:{role:"user",content:prompt}},{type:"message",message:assistant}];
 const write=rows=>writeFile(sessionFile,rows.map(x=>JSON.stringify(x)).join("\n")+"\n");
 await write(payload);const digest=await verifyOwnedPromptTranscript({sessions,cwd},{id,sessionFile});assert.match(digest,/^[a-f0-9]{64}$/);
 await write(payload.slice(0,-1));await assert.rejects(verifyOwnedPromptTranscript({sessions,cwd},{id,sessionFile}),/transcript-message/);
 await write(payload);await writeFile(join(dir,"extra.jsonl"),"fixture");await assert.rejects(verifyOwnedPromptTranscript({sessions,cwd},{id,sessionFile}),/transcript-inventory/);
});

test("installed prompt transcript preserves exact old bytes and appends exactly one user and one successful assistant",async()=>{
 const {verifyOwnedInstalledPromptTranscript}=await import("./owned-sdk-app-prompt-proof.mjs");
 const encode=rows=>Buffer.from(rows.map(x=>JSON.stringify(x)).join("\n")+"\n");
 const initial=[{type:"session",version:3,id,cwd:"/fixed"},{type:"message",message:{role:"user",content:"combined-workbench-fixed-synthetic-session"}},{type:"message",message:{role:"assistant",content:"combined-workbench-fixed-synthetic-reply"}}];
 const suffix=[{type:"thinking_level_change",thinkingLevel:"off"},{type:"message",message:{role:"user",content:prompt}},{type:"message",message:assistant}];
 const before=encode(initial),after=Buffer.concat([before,encode(suffix)]),verify=(b,a)=>verifyOwnedInstalledPromptTranscript({before:b,after:a,sessionId:id,cwd:"/fixed"});
 assert.equal(verify(before,after).addedMessages,2);
 assert.throws(()=>verify(before,Buffer.concat([before,encode([...suffix,{type:"message",message:{role:"toolResult"}}])])),/installed-transcript-message/);
 assert.throws(()=>verify(before,Buffer.concat([before,encode(suffix.slice(0,-1))])),/installed-transcript-message/);
 assert.throws(()=>verify(before,Buffer.concat([encode(initial.slice(0,-1)),encode(suffix)])),/installed-transcript-bytes/);
 assert.throws(()=>verify(before,Buffer.concat([before,encode([{type:"compaction"},...suffix])])),/installed-transcript-scope/);
});
