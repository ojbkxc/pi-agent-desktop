/** Read-only cold readback of the exact prior private owned-SDK prompt.
 * The caller owns actual child/instance/reap proof, the retained profile, and
 * the still-armed loopback trap. No ensure, prompt, resume or provider calls. */
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {isDeepStrictEqual as equal} from "node:util";
import {fixturePrompt,exactFixtureText} from "./owned-sdk-loopback-fixture.mjs";
import {validFixtureAssistant,verifyOwnedPromptTranscript,verifyTrapCounts} from "./owned-sdk-app-prompt-proof.mjs";
const sha=b=>createHash("sha256").update(b).digest("hex");
const fail=code=>Error("standalone-payload-owned-restart-"+code);
const object=x=>x&&typeof x==="object"&&!Array.isArray(x);
const hex=x=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
const noRows=x=>Array.isArray(x)&&x.length===0;
async function json(response){
 if(response.status!==200||!response.body)throw fail("http");
 const reader=response.body.getReader(),chunks=[];let bytes=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.length;if(bytes>512*1024)throw fail("response-bound");chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
 const raw=Buffer.concat(chunks);if(raw.includes("synthetic-not-a-real-key"))throw fail("credential");
 let data;try{data=JSON.parse(raw);}catch{throw fail("response-json");}if(!object(data))throw fail("response-shape");return data;
}
export async function verifyOwnedRestartRetained(fixture,trap){
 verifyTrapCounts(trap);
 const custody=fixture?.promptCustody;
 if(!custody||typeof custody.id!=="string"||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(custody.id)||!hex(custody.transcriptSha256))throw fail("missing-custody");
 if(await verifyOwnedPromptTranscript(fixture,custody)!==custody.transcriptSha256||
    !fixture.settings.equals(await readFile(fixture.settingsPath))||!fixture.models.equals(await readFile(fixture.modelsPath)))throw fail("retained-bytes");
 const raw=await readFile(custody.sessionFile);
 if(sha(raw)!==custody.transcriptSha256)throw fail("retained-bytes");
 const entries=raw.toString("utf8").trimEnd().split("\n").map(JSON.parse).slice(1);
 const visible=entries.filter(e=>e.type==="message"&&e.message?.role!=="system");
 const ids=visible.map(e=>e.id),leaf=entries.at(-1)?.id;
 if(ids.length!==2||ids.some(id=>typeof id!=="string"||!id||id.length>128)||ids[0]===ids[1]||typeof leaf!=="string"||!leaf||leaf.length>128)throw fail("entry-identity");
 return {id:custody.id,file:custody.sessionFile,ids,leaf,digest:custody.transcriptSha256};
}
function validContext(context,expected){
 const messages=context?.messages;
 return equal(context?.entryIds,expected.ids)&&Array.isArray(messages)&&messages.length===2&&
   messages[0]?.role==="user"&&exactFixtureText(messages[0].content)===fixturePrompt&&validFixtureAssistant(messages[1])&&context.hasMore===false;
}
export async function verifyActualOwnedPromptRestart(port,token,fixture,trap,checkpoint=()=>{}){
 if(!Number.isSafeInteger(port)||port<1||port>65535||!hex(token))throw fail("scope");
 checkpoint("restart-retained-before");
 const expected=await verifyOwnedRestartRetained(fixture,trap);
 const base="http://127.0.0.1:"+port,headers={"x-pi-desktop-token":token,"cache-control":"no-cache"};
 const get=path=>fetch(base+path,{method:"GET",headers,redirect:"error",signal:AbortSignal.timeout(10000)}).then(json);
 const sessionPath="/api/sessions/"+encodeURIComponent(expected.id);
 checkpoint("restart-list");
 const list=await get("/api/sessions?force=1");
 if(!Array.isArray(list.sessions)||list.sessions.length!==1||list.sessions[0]?.id!==expected.id||list.sessions[0]?.path!==expected.file||
    list.sessions[0]?.cwd!==fixture.cwd||list.sessions[0]?.firstMessage!==fixturePrompt||list.sessions[0]?.transient===true||
    !noRows(list.runningSessionIds)||!noRows(list.awaitingInputSessionIds))throw fail("catalogue");
 checkpoint("restart-detail");
 const detail=await get(sessionPath+"?tail=50&wholeTurns=1");
 if(detail.sessionId!==expected.id||detail.filePath!==expected.file||detail.info?.id!==expected.id||detail.info?.path!==expected.file||
    detail.info?.cwd!==fixture.cwd||detail.info?.transient!==false||detail.leafId!==expected.leaf||!validContext(detail.context,expected))throw fail("detail");
 checkpoint("restart-context");
 const context=await get(sessionPath+"/context?tail=50&wholeTurns=1");
 if(context.leafId!==expected.leaf||!validContext(context.context,expected))throw fail("context");
 checkpoint("restart-idle-state");
 const state=await get("/api/agent/"+encodeURIComponent(expected.id)+"?systemPrompt=0");
 // There is no live wrapper after a process restart. Do not treat an empty
 // pending array or a historical idle receipt as authority to resume it.
 if(!equal(state,{running:false}))throw fail("live-or-pending-state");
 checkpoint("restart-retained-after");
 if(!equal(await verifyOwnedRestartRetained(fixture,trap),expected))throw fail("retained-bytes");
 return {schemaVersion:1,status:"verified-real-owned-app-cold-readback",readOnly:true,verifiedMessages:2,
   persistedTranscripts:1,transcriptSha256:expected.digest,entryIdsSha256:sha(JSON.stringify(expected.ids)),leafIdSha256:sha(expected.leaf),
   noLiveWrapper:true,noPendingInputs:true,noAdditionalProviderCalls:true,providerRequests:1,providerConnections:1,
   settingsUnchanged:true,modelsUnchanged:true,productionExecutionAuthorized:false};
}
