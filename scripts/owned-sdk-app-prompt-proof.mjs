/** Fixed private application rehearsal: actual existing SSE+prompt routes,
 * one synthetic loopback response, no provider credentials or user data. */
import {createHash} from "node:crypto";
import {lstat,readFile,readdir,realpath} from "node:fs/promises";
import {resolve,sep,join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {fixturePrompt,fixtureReply,exactFixtureText,installedFixtureTitle,installedFixtureReply} from "./owned-sdk-loopback-fixture.mjs";
const sha=b=>createHash("sha256").update(b).digest("hex");
const fail=code=>Error("standalone-payload-owned-prompt-"+code);
const object=x=>x&&typeof x==="object"&&!Array.isArray(x);
export function validFixtureAssistant(m){
 return object(m)&&m.role==="assistant"&&m.provider==="synthetic"&&m.model==="plain"&&m.stopReason==="stop"&&exactFixtureText(m.content)===fixtureReply&&m.usage?.input===11&&m.usage.output===3&&m.usage.totalTokens===14;
}
export async function countFixtureTranscripts(dir){
 const pending=[dir];let count=0,seen=0;
 while(pending.length){const parent=pending.pop();for(const e of await readdir(parent,{withFileTypes:true})){if(++seen>1000||e.isSymbolicLink())throw fail("inventory");if(e.isDirectory())pending.push(join(parent,e.name));else if(!e.isFile())throw fail("inventory");else if(e.name.endsWith(".jsonl"))count++;}}
 return count;
}
export async function verifyOwnedPromptTranscript(fixture,{id,sessionFile}){
 if(typeof sessionFile!=="string")throw fail("transcript-path");
 const dir=resolve(fixture.sessions),file=resolve(sessionFile);
 if(!file.startsWith(dir+sep)||await realpath(file)!==file||await realpath(dir)!==dir||!file.endsWith(".jsonl"))throw fail("transcript-path");
 const st=await lstat(file);if(!st.isFile()||st.nlink!==1||st.size<1||st.size>2*1024*1024||await countFixtureTranscripts(dir)!==1)throw fail("transcript-inventory");
 const raw=await readFile(file);if(raw.length!==st.size||raw.includes("synthetic-not-a-real-key"))throw fail("transcript-bytes");
 const lines=raw.toString("utf8").trimEnd().split("\n");if(lines.length>256)throw fail("transcript-bound");
 let entries;try{entries=lines.map(JSON.parse);}catch{throw fail("transcript-json");}
 if(entries[0]?.type!=="session"||entries[0].id!==id||entries[0].cwd!==fixture.cwd)throw fail("transcript-scope");
 const messages=entries.filter(e=>e.type==="message").map(e=>e.message).filter(m=>m?.role!=="system");
 if(messages.length!==2||messages[0]?.role!=="user"||exactFixtureText(messages[0].content)!==fixturePrompt||!validFixtureAssistant(messages[1]))throw fail("transcript-message");
 return sha(raw);
}
// The pinned SDK emits one empty-content system metadata message on the
// first turn of this exact history. It is not a third conversational message.
function validInstalledSystemMetadata(m){
 if(!object(m)||m.role!=="system"||m.content!==""||!object(m.sections)||!Number.isSafeInteger(m.timestamp)||m.timestamp<0||
   Object.keys(m).some(key=>!["role","content","sections","timestamp"].includes(key)))return false;
 const keys=Object.keys(m.sections).sort(),expected=["cwd","docs","model","preamble","rules","tools"];
 return keys.length===expected.length&&keys.every((key,i)=>key===expected[i]&&typeof m.sections[key]==="string"&&m.sections[key].length>0&&m.sections[key].length<=16384);
}
/** Validate append-only fixed installed fixture after its one actual composer send.
 * Input bytes must already have been read from the exact confined transcript. */
export function verifyOwnedInstalledPromptTranscript({before,after,sessionId,cwd,onMessageMismatch=()=>{}}){
 if(!Buffer.isBuffer(before)||!Buffer.isBuffer(after)||before.length<1||before.length>16384||after.length<=before.length||after.length>before.length+16384||
   before.at(-1)!==10||after.at(-1)!==10||!after.subarray(0,before.length).equals(before)||after.includes("synthetic-not-a-real-key"))throw fail("installed-transcript-bytes");
 const decode=bytes=>{try{return new TextDecoder("utf-8",{fatal:true}).decode(bytes).slice(0,-1).split("\n").map(JSON.parse);}catch{throw fail("installed-transcript-json");}};
 const initial=decode(before),appended=decode(after.subarray(before.length));
 const h=initial[0],oldMessages=initial.filter(e=>e.type==="message");
 if(h?.type!=="session"||h.version!==3||h.id!==sessionId||h.cwd!==cwd||oldMessages.length!==2||oldMessages[0]?.message?.role!=="user"||
   exactFixtureText(oldMessages[0]?.message?.content)!==installedFixtureTitle||oldMessages[1]?.message?.role!=="assistant"||exactFixtureText(oldMessages[1]?.message?.content)!==installedFixtureReply||
   appended.length>16||appended.some(e=>!object(e)||!(e.type==="message"||(e.type==="thinking_level_change"&&e.thinkingLevel==="off")||
    (e.type==="model_change"&&e.provider==="synthetic"&&e.modelId==="plain"))))throw fail("installed-transcript-scope");
 const persistedMessages=appended.filter(e=>e.type==="message").map(e=>e.message);
 const messages=persistedMessages.length===3&&validInstalledSystemMetadata(persistedMessages[0])?persistedMessages.slice(1):[];
 if(messages.length!==2||messages[0]?.role!=="user"||exactFixtureText(messages[0].content)!==fixturePrompt||!validFixtureAssistant(messages[1])){
   const roles=new Set(["user","assistant","system","toolResult"]);
   const diagnostic={schemaVersion:1,messageCount:persistedMessages.length,recordCount:appended.length,messages:appended.flatMap((entry,recordIndex)=>{
     if(entry.type!=="message")return [];
     const m=entry.message,content=m?.content,role=roles.has(m?.role)?m.role:"other";
     const contentShape=typeof content==="string"?"string":Array.isArray(content)?(content.length===0?"empty-array":content.every(v=>v?.type==="text"&&typeof v.text==="string")?"text-array":"other-array"):"other";
     return [{recordIndex,role,contentShape,userTextMatches:role==="user"&&exactFixtureText(content)===fixturePrompt,assistantMatches:role==="assistant"&&validFixtureAssistant(m),systemMetadataMatches:role==="system"&&validInstalledSystemMetadata(m)}];
   })};
   try{onMessageMismatch(diagnostic);}catch{/* diagnosis cannot mask original refusal */}
   throw fail("installed-transcript-message");
 }
 return {beforeSha256:sha(before),afterSha256:sha(after),addedMessages:2,systemMetadataRecords:1,addedRecords:appended.length};
}
export function installedPromptHistoryIdentity({before,after,sessionId,cwd}){
 const proof=verifyOwnedInstalledPromptTranscript({before,after,sessionId,cwd});
 const entries=new TextDecoder("utf-8",{fatal:true}).decode(after).slice(0,-1).split("\n").map(JSON.parse).slice(1);
 const id=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
 let previous=null;const seen=new Set();
 for(const entry of entries){if(!object(entry)||!id(entry.id)||seen.has(entry.id)||entry.parentId!==previous)throw fail("installed-restart-entry-chain");seen.add(entry.id);previous=entry.id;}
 const visible=entries.filter(e=>e.type==="message"&&e.message?.role!=="system"),entryIds=visible.map(e=>e.id),leafId=entries.at(-1)?.id;
 if(entryIds.length!==4||entryIds[0]!=="combined-user"||entryIds[1]!=="combined-assistant"||!id(leafId)||visible[2]?.message?.role!=="user"||visible[3]?.message?.role!=="assistant"||!validFixtureAssistant(visible[3].message))throw fail("installed-restart-history");
 return {entryIds,leafId,transcriptSha256:proof.afterSha256,entryIdsSha256:sha(JSON.stringify(entryIds)),leafIdSha256:sha(leafId)};
}
function idleOwned(live,id){
 const s=live?.state;return live?.running===true&&s?.sessionId===id&&s.ownedNativeQueueCaptureObserved===true&&s.isRunning===false&&s.isStreaming===false&&s.isAgentRunActive===false&&s.model?.provider==="synthetic"&&s.model?.id==="plain"&&s.pendingMessageCount===0&&s.queuedMessages?.steering?.length===0&&s.queuedMessages?.followUp?.length===0&&s.queuedMessages?.pending?.length===0;
}
async function json(response){
 if(response.status!==200||!response.body)throw fail("http");
 const reader=response.body.getReader(),chunks=[];let bytes=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>256*1024)throw fail("response-bound");chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
 const raw=Buffer.concat(chunks);if(raw.includes("synthetic-not-a-real-key"))throw fail("credential");
 let data;try{data=JSON.parse(raw);}catch{throw fail("response-json");}if(!object(data))throw fail("response-shape");return data;
}
/** Strict bounded transcript event order; admission alone is never completion. */
export function createFixturePromptEvents(id){
 let phase="connecting",lastSeq=-1,deltas=0,text="",connected=false;
 return {
  accept(e){
   if(!object(e)||typeof e.type!=="string")throw fail("event-shape");
   if(!connected){
    if(e.type!=="connected"||e.sessionId!==id||typeof e.epoch!=="string"||!e.epoch||!Number.isSafeInteger(e.seq)||e.seq<0||e.running!==false||e.isStreaming!==false)throw fail("connected");
    lastSeq=e.seq;connected=true;phase="idle";return "connected";
   }
   if(e.seq!==undefined){if(!Number.isSafeInteger(e.seq)||e.seq<=lastSeq)throw fail("event-sequence");lastSeq=e.seq;}
   if(/^(?:prompt_error|startup_error|tool_execution_|auto_retry_|extension_ui_request|compaction_|session_shutdown)/.test(e.type)||e.type==="connected")throw fail("unexpected-event");
   if(e.type==="agent_start"){if(phase!=="idle")throw fail("agent-start");phase="running";}
   if(e.type==="message_update"&&e.assistantMessageEvent?.type==="text_delta"){
    const delta=e.assistantMessageEvent.delta;if(phase!=="running"||typeof delta!=="string"||!delta||!fixtureReply.startsWith(text+delta))throw fail("text-delta");text+=delta;deltas++;
   }
   if(e.type==="message_end"&&e.message?.role==="assistant"){if(phase!=="running"||text!==fixtureReply||deltas<2||!validFixtureAssistant(e.message))throw fail("assistant-end");phase="assistant-ended";}
   if(e.type==="agent_end"){if(phase!=="assistant-ended")throw fail("agent-end");phase="agent-ended";}
   if(e.type==="agent_settled"){if(phase!=="agent-ended"||e.aborted!==false||e.subagentsActive===true)throw fail("settled");phase="settled";}
   if(e.type==="prompt_done"){if(phase!=="settled"||e.aborted===true||e.subagentsActive===true)throw fail("prompt-done");phase="done";return "done";}
   return null;
  },
  proof(){if(phase!=="done")throw fail("incomplete");return {streamedTextDeltas:deltas};}
 };
}
export function verifyTrapCounts(trap){
 const c=trap.counts();if(c.connections!==1||c.requests!==1||c.accepted!==1||c.invalid!==0||c.finished!==1)throw fail("provider-counts");
}
export async function verifyActualOwnedPrompt(port,token,fixture,trap,checkpoint=()=>{}){
 const base=`http://127.0.0.1:${port}`,headers={"x-pi-desktop-token":token,"content-type":"application/json"};
 checkpoint("prompt-create");
 const created=await json(await fetch(base+"/api/agent/new",{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(30000),body:JSON.stringify({cwd:fixture.cwd,type:"ensure_session",provider:"synthetic",modelId:"plain",thinkingLevel:"off",toolNames:[]})}));
 if(created.success!==true||created.data!==null||typeof created.sessionId!=="string"||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(created.sessionId)||created.model?.provider!=="synthetic"||created.model?.modelId!=="plain"||created.thinkingLevel!=="off")throw fail("startup");
 const id=created.sessionId,endpoint=base+"/api/agent/"+encodeURIComponent(id);
 const readState=async()=>json(await fetch(endpoint+"?systemPrompt=0",{headers,redirect:"error",signal:AbortSignal.timeout(10000)}));
 checkpoint("prompt-initial-state");
 if(!idleOwned(await readState(),id)||await countFixtureTranscripts(fixture.sessions)!==0||trap.counts().connections!==0||trap.counts().requests!==0)throw fail("initial-state");
 checkpoint("prompt-tools");
 const tools=await json(await fetch(endpoint,{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(10000),body:JSON.stringify({type:"get_tools"})}));
 if(tools.success!==true||!Array.isArray(tools.data)||tools.data.some(t=>t?.active!==false))throw fail("tools");
 const controller=new AbortController(),events=createFixturePromptEvents(id);let reader;
 try{
  checkpoint("prompt-events-handshake");
  const stream=await fetch(endpoint+"/events",{headers,redirect:"error",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(45000)])});
  if(stream.status!==200||!String(stream.headers.get("content-type")).startsWith("text/event-stream")||!stream.body)throw fail("stream");
  reader=stream.body.getReader();const decoder=new TextDecoder("utf-8",{fatal:true});let tail="",total=0,frames=0;
  let started=false,completed=false;
  while(!completed){
   const {done,value}=await reader.read();if(done)throw fail("stream-ended");total+=value.length;if(total>512*1024)throw fail("stream-bound");tail+=decoder.decode(value,{stream:true});
   let split;while((split=tail.indexOf("\n\n"))>=0){
    const frame=tail.slice(0,split);tail=tail.slice(split+2);if(!frame||frame.startsWith(":"))continue;
    if(++frames>512||!frame.startsWith("data: ")||frame.slice(6).includes("\n")||frame.includes("synthetic-not-a-real-key"))throw fail("frame");
    let event;try{event=JSON.parse(frame.slice(6));}catch{throw fail("event-json");}
    const result=events.accept(event);
    if(result==="connected"){
     if(started)throw fail("duplicate-admission");started=true;trap.arm();
     checkpoint("prompt-admission");
     const ack=await json(await fetch(endpoint,{method:"POST",headers,redirect:"error",signal:AbortSignal.timeout(30000),body:JSON.stringify({type:"prompt",message:fixturePrompt})}));
     if(ack.success!==true||ack.data!==null)throw fail("admission");
     checkpoint("prompt-terminal-stream");
    }
    if(result==="done"){completed=true;break;}
   }
  }
 }finally{controller.abort();if(reader)await reader.cancel().catch(()=>{});}
 checkpoint("prompt-settled-state");
 const proof=events.proof();let after;
 for(let i=0;i<20;i++){after=await readState();if(idleOwned(after,id))break;await delay(50);}
 if(!idleOwned(after,id))throw fail("idle");
 verifyTrapCounts(trap);
 checkpoint("prompt-transcript");
 const transcript=await verifyOwnedPromptTranscript(fixture,{id,sessionFile:after.state.sessionFile});
 fixture.promptCustody={id,sessionFile:after.state.sessionFile,transcriptSha256:transcript};
 return {schemaVersion:1,status:"verified-real-owned-app-loopback-prompt",factory:"owned-pinned-unbundled-sdk",fixedPromptSha256:sha(fixturePrompt),fixedReplySha256:sha(fixtureReply),providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,streamedTextDeltas:proof.streamedTextDeltas,assistantStopReason:"stop",usage:{input:11,output:3,totalTokens:14},agentSettled:true,promptDone:true,idleStateVerified:true,persistedTranscripts:1,transcriptSha256:transcript,productionExecutionAuthorized:false,externalProviderCalls:0};
}
