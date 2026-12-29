/** Browser-safe, fixed reviewed-session rehearsal. Never starts a real team,
 * obtains a path, accepts commands from the renderer, or substitutes the older
 * command-only probe. Native opt-in is checked again by the host. */
import {currentNativeV2Environment,nativeV2EnvironmentAllowed,type SyntheticV2ProbeEnvironment} from "./native-v2-capability";
import {NATIVE_V2_PROBE_ROOT,NATIVE_V2_PROBE_RESPONSE_MAX_BYTES,type ReadonlySyntheticReplayReceiptV2} from "./native-v2-probe";
import {FIXTURE,TEAM,INC,PLAN,REVIEW,SESSION_FINAL_REVISION,SESSION_FINAL_HEAD,expectedPlan} from "./native-v2-session-fixture";
import {verifySyntheticReplayReceiptV2} from "./baseline-v2-receipt";

export const NATIVE_V2_SESSION_CAPABILITY_COMMAND="preflight_independent_team_v2_session_probe";
export const NATIVE_V2_SESSION_PROBE_COMMAND="command_independent_team_v2_session_probe";
type Capability=Readonly<{
  schemaVersion:1;kind:"native-independent-v2-session-rehearsal-capability";edition:"independent-dev";
  root:typeof NATIVE_V2_PROBE_ROOT;feature:"independent-v2-probe";
  queryFeature:true;queryOptIn:true;v2OptIn:true;sessionOptIn:true;isolatedRunner:true;
  instanceId:string;capabilityId:string;
}>;
export type VerifiedNativeV2SessionCapability=Capability;
export interface NativeV2SessionOptions {signal?:AbortSignal;timeoutMs?:number}
export interface NativeV2SessionContext extends SyntheticV2ProbeEnvironment {
  invoke(command:typeof NATIVE_V2_SESSION_CAPABILITY_COMMAND,args:{requestId:string}):Promise<unknown>;
  invoke(command:typeof NATIVE_V2_SESSION_PROBE_COMMAND,args:{serialized:string}):Promise<unknown>;
}
type Counts=Readonly<Record<"pending"|"admitted"|"reported"|"accepted"|"rejected",number>>;
export type NativeSessionEventPage=Readonly<{
  schemaVersion:2;kind:"synthetic-v2-event-page";scope:ReadonlySyntheticReplayReceiptV2["scope"];
  snapshotRevision:number;snapshotHeadSha256:string;afterRevision:number;afterHeadSha256:string;
  nextRevision:number;nextHeadSha256:string;hasMore:boolean;
  events:ReadonlySyntheticReplayReceiptV2["events"];importAuthorized:false;executionAuthorized:false;
}>;
type Ready=Readonly<{status:"ready";provenance:"native-fixed-reviewed-session-rehearsal";requestId:string;
  receipt:ReadonlySyntheticReplayReceiptV2;counts:Counts;eventPages:readonly NativeSessionEventPage[]}>;
type Failure=Readonly<{status:"unavailable"|"unsupported"|"invalid"|"rejected"|"spent";reason:string}>;
export type NativeV2SessionProbeResult=Ready|Failure;
const issuedCapabilities=new WeakSet<object>(),issuedResults=new WeakSet<object>();
const resultScopes=new WeakMap<object,string>();
const spent=new Set<string>(),MAX_SPENT=128;
const CAP_MS=5000,QUERY_MS=15000;
const REJECTIONS=new Set(["invalid_frame","scope_mismatch","frame_too_large","full","fixture_unavailable","reply_lost","cleanup_failed","unsupported_platform"]);
function record(raw:unknown,keys:readonly string[]):Record<string,unknown>|null {
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||Reflect.ownKeys(raw).length!==keys.length)return null;
  const out:Record<string,unknown>={};
  for(const key of keys){const p=Object.getOwnPropertyDescriptor(raw,key);if(!p||!Object.hasOwn(p,"value"))return null;out[key]=p.value;}
  return out;
}
function nonce(prefix:"cap"|"v2"):string|null {
  try{
    const id=globalThis.crypto?.randomUUID();
    return typeof id==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)?prefix+"-"+id:null;
  }catch{return null;}
}
function hex(value:unknown):value is string{return typeof value==="string"&&/^[0-9a-f]{64}$/u.test(value);}
function freeze<T>(value:T):T {
  if(value&&typeof value==="object"){for(const child of Object.values(value))freeze(child);Object.freeze(value);}
  return value;
}
function issue(result:NativeV2SessionProbeResult,scope?:string):NativeV2SessionProbeResult {
  freeze(result);issuedResults.add(result);if(scope)resultScopes.set(result,scope);return result;
}
function failure(status:Failure["status"],reason:string):Failure{return {status,reason};}
async function bounded<T>(options:NativeV2SessionOptions,limit:number,closed:T,timedOut:T,operation:()=>Promise<T>):Promise<T>{
  const {signal}=options;
  if(signal?.aborted)return closed;
  const timeout=Number.isFinite(options.timeoutMs)&&(options.timeoutMs??0)>0?Math.min(limit,Math.max(1,options.timeoutMs!)):limit;
  let timer:ReturnType<typeof setTimeout>|undefined,onAbort:(()=>void)|undefined;
  const boundary=new Promise<T>(resolve=>{
    timer=setTimeout(()=>resolve(timedOut),timeout);
    onAbort=()=>resolve(closed);
    signal?.addEventListener("abort",onAbort,{once:true});
    if(signal?.aborted)onAbort();
  });
  try { const result=await Promise.race([signal?.aborted?Promise.resolve(closed):operation(),boundary]);return signal?.aborted?closed:result; }
  finally{clearTimeout(timer);if(onAbort)signal?.removeEventListener("abort",onAbort);}
}
function verifiedCapability(raw:unknown,id:string):Capability|null{
  const reply=record(raw,["status","requestId","capability"]);
  if(!reply||reply.status!=="verified"||reply.requestId!==id)return null;
  const c=record(reply.capability,["schemaVersion","kind","edition","root","feature","queryFeature","queryOptIn","v2OptIn","sessionOptIn","isolatedRunner","instanceId","capabilityId"]);
  if(!c||c.schemaVersion!==1||c.kind!=="native-independent-v2-session-rehearsal-capability"||c.edition!=="independent-dev"
    ||c.root!==NATIVE_V2_PROBE_ROOT||c.feature!=="independent-v2-probe"||c.queryFeature!==true||c.queryOptIn!==true
    ||c.v2OptIn!==true||c.sessionOptIn!==true||c.isolatedRunner!==true||!hex(c.instanceId)||!hex(c.capabilityId)||c.instanceId===c.capabilityId)return null;
  return freeze(c) as Capability;
}
export function nativeV2SessionScope(input:unknown,env:SyntheticV2ProbeEnvironment):string|null {
  if(!nativeV2EnvironmentAllowed(env)||!input||typeof input!=="object"||!issuedCapabilities.has(input))return null;
  const capability=input as Capability;
  return JSON.stringify([capability.instanceId,capability.capabilityId,capability.root]);
}
export function nativeV2SessionScopeSpent(scope:string):boolean{return spent.has(scope)||spent.size>=MAX_SPENT;}
export async function preflightNativeV2SessionWithContext(context:NativeV2SessionContext,options:NativeV2SessionOptions={}):Promise<Capability|null>{
  if(!nativeV2EnvironmentAllowed(context)||options.signal?.aborted)return null;
  const id=nonce("cap");if(!id)return null;
  const value=await bounded<Capability|null>(options,CAP_MS,null,null,async()=>{
    try{return verifiedCapability(await context.invoke(NATIVE_V2_SESSION_CAPABILITY_COMMAND,{requestId:id}),id);}catch{return null;}
  });
  if(value&&!options.signal?.aborted&&nativeV2EnvironmentAllowed(context)){issuedCapabilities.add(value);return value;}
  return null;
}
async function verifyEventPages(raw:unknown,receipt:ReadonlySyntheticReplayReceiptV2):Promise<readonly NativeSessionEventPage[]>{
  // A successful native receipt contains exactly two pages from one stopped
  // owned SQLite snapshot, read again after resume before cleanup. The full
  // receipt has already passed independent scope, chain and state replay.
  if(!Array.isArray(raw)||raw.length!==2||Reflect.ownKeys(raw).length!==3)throw Error("page-shape");
  const pageStrings=[0,1].map(index=>{
    const desc=Object.getOwnPropertyDescriptor(raw,String(index));
    if(!desc||!Object.hasOwn(desc,"value")||typeof desc.value!=="string")throw Error("page-shape");
    return desc.value as string;
  });
  const encoder=new TextEncoder(),subtle=globalThis.crypto?.subtle;
  if(!subtle||pageStrings.some(page=>page.length>8192||encoder.encode(page).byteLength>8192))throw Error("page-bound");
  // Pin each prefix independently from the verified canonical event history;
  // never trust a page's asserted next cursor or infer pages from receipt
  // alone. Require exact bytes, including fields, order and every event.
  let head=PLAN as string,after=0;
  const pages:NativeSessionEventPage[]=[];
  for(const rawPage of pageStrings){
    const startHead=head,next=Math.min(receipt.revision,after+2),events=receipt.events.slice(after,next);
    for(const event of events){
      const bytes=new Uint8Array(await subtle.digest("SHA-256",encoder.encode("pi-team-v2-event-chain\0"+head+JSON.stringify(event))));
      head=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
    }
    const expected:NativeSessionEventPage={schemaVersion:2,kind:"synthetic-v2-event-page",scope:receipt.scope,
      snapshotRevision:receipt.revision,snapshotHeadSha256:receipt.headSha256,
      afterRevision:after,afterHeadSha256:startHead,nextRevision:next,nextHeadSha256:head,
      hasMore:next<receipt.revision,events,importAuthorized:false,executionAuthorized:false};
    if(JSON.stringify(expected)!==rawPage)throw Error("page-mismatch");
    pages.push(JSON.parse(rawPage) as NativeSessionEventPage);
    after=next;
  }
  if(after!==receipt.revision||head!==receipt.headSha256||pages.at(-1)?.hasMore!==false)throw Error("page-incomplete");
  return pages;
}
async function verifyResult(raw:unknown,id:string):Promise<NativeV2SessionProbeResult>{
  try{
    const status=raw&&typeof raw==="object"?Object.getOwnPropertyDescriptor(raw,"status")?.value:undefined;
    if(status==="unsupported"&&record(raw,["status"]))return failure("unsupported","native-gate");
    if(status==="rejected"){
      const r=record(raw,["status","code"]);
      return r&&typeof r.code==="string"&&REJECTIONS.has(r.code)?failure("rejected",r.code):failure("invalid","malformed-reply");
    }
    const r=record(raw,["status","requestId","serialized","eventPages"]);
    if(!r||r.status!=="reply"||typeof r.serialized!=="string")return failure("invalid","malformed-reply");
    if(r.requestId!==id)return failure("invalid","uncorrelated-reply");
    if(r.serialized.length>NATIVE_V2_PROBE_RESPONSE_MAX_BYTES||new TextEncoder().encode(r.serialized).byteLength>NATIVE_V2_PROBE_RESPONSE_MAX_BYTES)
      return failure("invalid","receipt-too-large");
    const receipt=await verifySyntheticReplayReceiptV2(r.serialized,{plan:expectedPlan(),planSha256:PLAN,revision:SESSION_FINAL_REVISION,headSha256:SESSION_FINAL_HEAD});
    const counts={pending:0,admitted:0,reported:0,accepted:0,rejected:0};
    for(const task of receipt.taskStates)counts[task.state.state]++;
    if(counts.accepted!==1||counts.pending!==3||receipt.occupiedSlots!==0||receipt.importAuthorized!==false||receipt.executionAuthorized!==false)
      return failure("invalid","receipt-mismatch");
    const eventPages=await verifyEventPages(r.eventPages,receipt);
    if(new TextEncoder().encode(JSON.stringify({status:"reply",requestId:id,serialized:r.serialized,eventPages:eventPages.map(page=>JSON.stringify(page))})).byteLength>NATIVE_V2_PROBE_RESPONSE_MAX_BYTES)
      return failure("invalid","receipt-too-large");
    return {status:"ready",provenance:"native-fixed-reviewed-session-rehearsal",requestId:id,receipt,counts,eventPages};
  }catch{return failure("invalid","unverified-receipt");}
}
export async function queryNativeV2SessionReceiptWithContext(
  context:NativeV2SessionContext,capability:unknown,options:NativeV2SessionOptions={},
):Promise<NativeV2SessionProbeResult>{
  const scope=nativeV2SessionScope(capability,context);
  if(!scope)return issue(failure("unsupported","capability-required"));
  if(options.signal?.aborted)return issue(failure("unavailable","cancelled"));
  if(nativeV2SessionScopeSpent(scope))return issue(failure("spent","scope-spent"));
  const requestId=nonce("v2");
  if(!requestId)return issue(failure("unavailable","request-id"));
  // Spend before invocation: no blind second dispatch, even on timeout or
  // lost acknowledgement. Opaque capability IDs are never passed to native.
  spent.add(scope);
  const serialized=JSON.stringify({schemaVersion:2,kind:"synthetic-v2-session-event-rehearsal",requestId,
    fixtureId:FIXTURE,teamId:TEAM,incarnationId:INC,planSha256:PLAN,reviewedSnapshotSha256:REVIEW});
  const result=await bounded<NativeV2SessionProbeResult>(options,QUERY_MS,failure("unavailable","cancelled"),failure("unavailable","timeout"),async()=>{
    try{return await verifyResult(await context.invoke(NATIVE_V2_SESSION_PROBE_COMMAND,{serialized}),requestId);}
    catch{return failure("unavailable","bridge-error");}
  });
  return issue(nativeV2SessionScope(capability,context)===scope&&!options.signal?.aborted?result:failure("unavailable","cancelled-or-scope"),scope);
}
function realContext():NativeV2SessionContext{
  return {...currentNativeV2Environment(),invoke:(command,args)=>import("@tauri-apps/api/core").then(api=>api.invoke(command,args))};
}
export async function preflightNativeV2Session(options:NativeV2SessionOptions={}):Promise<Capability|null>{
  const result=await preflightNativeV2SessionWithContext(realContext(),options);
  return result&&nativeV2SessionScope(result,currentNativeV2Environment())&&!options.signal?.aborted?result:null;
}
export async function queryNativeV2SessionReceipt(capability:unknown,options:NativeV2SessionOptions={}):Promise<NativeV2SessionProbeResult>{
  const result=await queryNativeV2SessionReceiptWithContext(realContext(),capability,options);
  return nativeV2SessionScope(capability,currentNativeV2Environment())&&!options.signal?.aborted?result:issue(failure("unavailable","cancelled-or-scope"));
}
export function selectNativeV2SessionResult(value:unknown,expectedScope?:string):NativeV2SessionProbeResult|null{
  return value&&typeof value==="object"&&issuedResults.has(value)
    &&(expectedScope===undefined||resultScopes.get(value)===expectedScope)?value as NativeV2SessionProbeResult:null;
}
