// Browser-only read request contract for the explicit independent history
// disclosure. No mutation, fallback, live session or composer integration.
import type {SessionContext} from "./types";
const TAIL=20,MAX_BYTES=16*1024*1024;
export type RustPreviewScope={sessionId:string;leafId:string};
export type RustPreviewPage={context:SessionContext;snapshot:string;before:string|null;bytes:number};
export type RustPreviewErrorCode="disabled"|"stale"|"unsupported"|"artifact"|"too_large"|"unavailable"|"invalid"|"cancelled";
export class RustPreviewError extends Error {
  constructor(readonly code:RustPreviewErrorCode){super(code);this.name="RustPreviewError";}
}
function fail(code:RustPreviewErrorCode):never{throw new RustPreviewError(code);}
function text(value:unknown):value is string{return typeof value==="string"&&value.length>0;}
function hex(value:unknown):value is string{return typeof value==="string"&&/^[0-9a-f]{64}$/u.test(value);}
function object(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=="object"||Array.isArray(value))return fail("invalid");
  return value as Record<string,unknown>;
}
export function independentRustPreviewAllowed():boolean{
  return typeof window!=="undefined"&&process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV==="1"&&window.location.origin==="http://127.0.0.1:30142";
}
async function readJson(response:Response,signal:AbortSignal){
  if(signal.aborted)fail("cancelled");
  const declared=Number(response.headers.get("content-length"))||0;
  if(declared>MAX_BYTES)fail("too_large");
  const reader=response.body?.getReader();if(!reader)fail("invalid");
  const decoder=new TextDecoder("utf-8",{fatal:true});
  let bytes=0,raw="";
  try{
    while(true){
      if(signal.aborted)fail("cancelled");
      const chunk=await reader.read();
      if(chunk.done)break;
      bytes+=chunk.value.byteLength;if(bytes>MAX_BYTES)fail("too_large");
      raw+=decoder.decode(chunk.value,{stream:true});
    }
    raw+=decoder.decode();
    if(signal.aborted)fail("cancelled");
    return {value:JSON.parse(raw) as unknown,bytes};
  }catch(error){
    void reader.cancel().catch(()=>{});
    if(error instanceof RustPreviewError)throw error;
    if(signal.aborted)fail("cancelled");
    return fail("invalid");
  }finally{reader.releaseLock();}
}
function rejection(code:unknown,status:number):RustPreviewErrorCode{
  if(code==="snapshot_changed"||code==="source_changed")return "stale";
  if(code==="source_unsupported")return "unsupported";
  if(code==="disabled"||status===403)return "disabled";
  if(code==="artifact_unavailable")return "artifact";
  if(code==="source_too_large"||status===413)return "too_large";
  if(code==="cancelled"||status===499)return "cancelled";
  if(code==="pinned_snapshot_required"||code==="invalid_request"||code==="invalid_reply")return "invalid";
  return "unavailable";
}
export async function requestRustHistoryPage(scope:RustPreviewScope,before:string|null,snapshot:string|null,signal:AbortSignal):Promise<RustPreviewPage>{
  if(!independentRustPreviewAllowed())fail("disabled");
  if(!text(scope.sessionId)||!text(scope.leafId)||before!==null&&(!text(before)||!hex(snapshot))||before===null&&snapshot!==null)fail("invalid");
  if(signal.aborted)fail("cancelled");
  const params=new URLSearchParams({rustHistory:"1",leafId:scope.leafId,tail:String(TAIL),wholeTurns:"1"});
  if(before!==null&&snapshot!==null){params.set("before",before);params.set("historySnapshot",snapshot);}
  let response:Response;
  try{response=await fetch("/api/sessions/"+encodeURIComponent(scope.sessionId)+"/context?"+params,{method:"GET",cache:"no-store",signal});}
  catch{if(signal.aborted)fail("cancelled");return fail("unavailable");}
  const {value,bytes}=await readJson(response,signal);
  const r=object(value);
  if(!response.ok)fail(rejection(r.code,response.status));
  if(r.historySource!=="rust-independent-v3"||r.historySessionId!==scope.sessionId||r.leafId!==scope.leafId||
    r.before!==before||r.tail!==TAIL||!hex(r.historySnapshot)||snapshot!==null&&r.historySnapshot!==snapshot)fail("invalid");
  const c=object(r.context);
  if(!Array.isArray(c.messages)||!Array.isArray(c.entryIds)||c.messages.length!==c.entryIds.length||c.messages.length>1700||
    !c.entryIds.every(text)||new Set(c.entryIds).size!==c.entryIds.length||c.messages.some(m=>!m||typeof m!=="object"||Array.isArray(m)||!text(m.role))||
    !(c.oldestEntryId===null||text(c.oldestEntryId))||typeof c.hasMore!=="boolean"||c.hasMore&&!text(c.oldestEntryId)||
    !Number.isSafeInteger(c.turnsBefore)||Number(c.turnsBefore)<0||typeof c.thinkingLevel!=="string")fail("invalid");
  if(c.model!==null){const m=object(c.model);if(typeof m.provider!=="string"||typeof m.modelId!=="string")fail("invalid");}
  if(before!==null&&(c.oldestEntryId===before||c.entryIds.includes(before)))fail("invalid");
  return {context:r.context as SessionContext,snapshot:r.historySnapshot,before,bytes};
}
