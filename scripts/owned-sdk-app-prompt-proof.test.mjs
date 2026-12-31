import assert from "node:assert/strict";
import test from "node:test";
import {mkdir,mkdtemp,readFile,realpath,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {runInNewContext} from "node:vm";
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
 const system={type:"message",message:{role:"system",content:"",timestamp:1,sections:Object.fromEntries(["cwd","docs","model","preamble","rules","tools"].map(k=>[k,"PRIVATE_FIXTURE_SENTINEL"]))}};
 const suffix=[{type:"thinking_level_change",thinkingLevel:"off"},system,{type:"message",message:{role:"user",content:prompt}},{type:"message",message:assistant}];
 const before=encode(initial),after=Buffer.concat([before,encode(suffix)]),verify=(b,a)=>verifyOwnedInstalledPromptTranscript({before:b,after:a,sessionId:id,cwd:"/fixed"});
 assert.equal(verify(before,after).addedMessages,2);
 assert.equal(verify(before,after).addedRecords,4);assert.equal(verify(before,after).systemMetadataRecords,1);
 const mutate=fn=>{const rows=structuredClone(suffix);fn(rows);assert.throws(()=>verify(before,Buffer.concat([before,encode(rows)])),/installed-transcript-message/);};
 mutate(rows=>rows.splice(1,1));mutate(rows=>rows.splice(1,0,structuredClone(rows[1])));mutate(rows=>rows.push(...rows.splice(1,1)));
 mutate(rows=>rows[1].message.sections.unknown="rejected");mutate(rows=>delete rows[1].message.sections.tools);mutate(rows=>rows[1].message.content="nonempty");
 mutate(rows=>rows[1].message.toolsAdded=[]);mutate(rows=>delete rows[1].message.timestamp);mutate(rows=>rows.at(-1).message.usage.input=99);
 const diag=[];assert.throws(()=>verifyOwnedInstalledPromptTranscript({before,after:Buffer.concat([before,encode([...suffix,{type:"message",message:{role:"PRIVATE_FIXTURE_SENTINEL",content:"PRIVATE_FIXTURE_SENTINEL"}}])]),sessionId:id,cwd:"/fixed",onMessageMismatch:d=>diag.push(d)}),/installed-transcript-message/);
 assert.equal(diag[0].messageCount,4);assert.deepEqual(diag[0].messages.map(m=>m.role),["system","user","assistant","other"]);assert.doesNotMatch(JSON.stringify(diag),/PRIVATE_FIXTURE_SENTINEL/);

 assert.throws(()=>verify(before,Buffer.concat([before,encode([...suffix,{type:"message",message:{role:"toolResult"}}])])),/installed-transcript-message/);
 assert.throws(()=>verify(before,Buffer.concat([before,encode(suffix.slice(0,-1))])),/installed-transcript-message/);
 assert.throws(()=>verify(before,Buffer.concat([encode(initial.slice(0,-1)),encode(suffix)])),/installed-transcript-bytes/);
 assert.throws(()=>verify(before,Buffer.concat([before,encode([{type:"compaction"},...suffix])])),/installed-transcript-scope/);
});

test("actual packaged composer observer uses the same strict stream reducer and one visible send",async()=>{
 const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
 const source=await readFile(new URL("./owned-sdk-app-prompt-proof.mjs",import.meta.url),"utf8");
 const reducer=observer.slice(observer.indexOf("function createFixturePromptEvents"),observer.indexOf("  function promptIdle")).trim();
 assert.equal(reducer,source.slice(source.indexOf("function createFixturePromptEvents"),source.indexOf("export function verifyTrapCounts")).trim());
 const factory=runInNewContext(observer.slice(observer.indexOf("  const fixturePrompt="),observer.indexOf("  function promptIdle"))+"\n;createFixturePromptEvents");
 const observe=values=>{const stream=factory(id);for(const event of values)stream.accept(event);return stream.proof().streamedTextDeltas;};
 assert.equal(observe(events),2);
 assert.throws(()=>observe(events.slice(0,-1)),/incomplete/);
 assert.throws(()=>observe(events.map(e=>e.type==="agent_settled"?{...e,aborted:true}:e)),/settled/);
 assert.throws(()=>observe([...events.slice(0,2),{type:"tool_execution_start",seq:2},...events.slice(2)]),/unexpected-event/);
 assert.match(observer,/clicked=true;button\.click\(\)/);
 assert.doesNotMatch(observer,/method:\s*["']POST|ensure_session|type:\s*["']prompt["']/);
});

test("installed cold history identity requires exact retained linear branch",async()=>{
 const {installedPromptHistoryIdentity}=await import("./owned-sdk-app-prompt-proof.mjs");
 const encode=rows=>Buffer.from(rows.map(x=>JSON.stringify(x)).join("\n")+"\n");
 const initial=[{type:"session",version:3,id,cwd:"/fixed"},{type:"message",id:"combined-user",parentId:null,message:{role:"user",content:"combined-workbench-fixed-synthetic-session"}},{type:"message",id:"combined-assistant",parentId:"combined-user",message:{role:"assistant",content:"combined-workbench-fixed-synthetic-reply"}}];
 const suffix=[{type:"message",id:"system",parentId:"combined-assistant",message:{role:"system",content:"",timestamp:1,sections:Object.fromEntries(["cwd","docs","model","preamble","rules","tools"].map(k=>[k,"fixture"]))}},{type:"message",id:"new-user",parentId:"system",message:{role:"user",content:prompt}},{type:"message",id:"new-assistant",parentId:"new-user",message:assistant}];
 const before=encode(initial),verify=rows=>installedPromptHistoryIdentity({before,after:Buffer.concat([before,encode(rows)]),sessionId:id,cwd:"/fixed"});
 const proof=verify(suffix);assert.deepEqual(proof.entryIds,["combined-user","combined-assistant","new-user","new-assistant"]);assert.equal(proof.leafId,"new-assistant");assert.match(proof.entryIdsSha256,/^[a-f0-9]{64}$/);
 for(const mutate of [rows=>rows[1].parentId="wrong",rows=>rows[2].id="new-user",rows=>rows[2].id="bad/id"]){const rows=structuredClone(suffix);mutate(rows);assert.throws(()=>verify(rows),/installed-restart-entry-chain/);}
});
test("actual cold observer persisted history reducer refuses wrong or incomplete scope",async()=>{
 const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
 const {validFixtureAssistant}=await import("./owned-sdk-app-prompt-proof.mjs");
 const {exactFixtureText,installedFixtureTitle:title,installedFixtureReply:reply}=await import("./owned-sdk-loopback-fixture.mjs");
 const {coldContext,sameColdHistory}=runInNewContext(observer.slice(observer.indexOf("  function coldContext("),observer.indexOf("  async function coldHistory("))+"\n;({coldContext,sameColdHistory})",{title,reply,fixturePrompt:prompt,validFixtureAssistant,exactFixtureText,fail:x=>Error(x)});
 const ctx={entryIds:["combined-user","combined-assistant","new-user","new-assistant"],hasMore:false,messages:[{role:"user",content:title},{role:"assistant",content:reply},{role:"user",content:prompt},assistant]};
 assert.deepEqual(coldContext(ctx),ctx.entryIds);assert.equal(sameColdHistory({entryIds:ctx.entryIds,leafId:"new-assistant"},{entryIds:ctx.entryIds,leafId:"new-assistant"}),true);
 for(const mutate of [x=>x.hasMore=true,x=>x.entryIds[2]="combined-user",x=>x.messages[3].usage.input=99,x=>x.messages.pop(),x=>x.messages[2].content="wrong"]){const bad=structuredClone(ctx);mutate(bad);assert.throws(()=>coldContext(bad),/cold-history/);}
 assert.equal(sameColdHistory({entryIds:ctx.entryIds,leafId:"new-assistant"},{entryIds:ctx.entryIds,leafId:"wrong"}),false);
});

test("cold visible history classifies fixed DOM mismatch without accepting partial or rendered-only text",async()=>{
 const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
 const start=observer.indexOf("  function coldVisibility("),end=observer.indexOf("  // A true cold native WebView",start);
 const truth=["old user","old reply","new user","new reply"],ids=["combined-user","combined-assistant","new-user","new-assistant"];let status="ok",position=0;const calls=[];
 const node=(textContent,innerText=textContent,shown=true)=>({textContent,innerText,getClientRects:()=>shown?[1]:[]});
 const document={querySelectorAll:selector=>{
  const i=ids.findIndex(id=>selector.includes(id)),expected=truth[i];const root=!selector.includes(" .");const mode=i===position?status:"ok";
  if(root)return mode==="entry-missing"?[]:mode==="duplicate-entry"?[{},{}]:[{}];
  assert.equal(selector,'[data-entry-id="'+ids[i]+'"] '+(i%2===0?".message-user-bubble .markdown-user-message":".message-assistant-content"));
  if(mode==="hidden-duplicate")return [node(expected),node(expected,expected,false)];
  if(mode==="content-missing")return [];if(mode==="content-hidden")return [node(expected,expected,false)];if(mode==="content-multiple")return [node(expected),node(expected)];
  if(mode==="rendered-text-exact")return [node(expected+" sentinel",expected)];if(mode==="text-contains")return [node(expected+" sentinel")];if(mode==="text-mismatch")return [node("sentinel")];return [node(expected)];
 }};
 const {coldVisibility,visibleColdHistory,reportColdUiFailure}=runInNewContext(observer.slice(start,end)+"\n;({coldVisibility,visibleColdHistory,reportColdUiFailure})",{title:truth[0],reply:truth[1],fixturePrompt:truth[2],fixtureReply:truth[3],document,CSS:{escape:x=>x},visible:x=>x.getClientRects().length>0,checkpoint:x=>calls.push(x)});
 for(position=0;position<4;position++)for(status of ["entry-missing","content-missing","content-hidden","content-multiple","rendered-text-exact","text-contains","text-mismatch","ok"]){
  const expected={entryIds:ids},states=coldVisibility(expected);assert.equal(states[position],status);assert.equal(visibleColdHistory(expected),status==="ok");calls.length=0;reportColdUiFailure(states);assert.equal(calls.length,4);assert.ok(calls.includes("cold-ui-"+position+"-"+status));assert.doesNotMatch(JSON.stringify(calls),/sentinel|combined-user|new-user/);
 }
 for(position=0;position<4;position++)for(status of ["duplicate-entry","hidden-duplicate"]){
  assert.equal(coldVisibility({entryIds:ids})[position],"content-multiple");assert.equal(visibleColdHistory({entryIds:ids}),false);
 }
});
