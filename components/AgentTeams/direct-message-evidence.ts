import type {ReviveIdentity,ReviveTarget} from "@/hooks/useTeamReviveActions";
import type {DirectMode} from "@/lib/team-contract/direct-message-receipt";
export type {DirectMode} from "@/lib/team-contract/direct-message-receipt";
export type DirectScope={team:string;identity:ReviveIdentity;target:ReviveTarget};
export type DirectReceipt="buffered"|"woken"|"steered"|"rejected"|"unknown";
/** randomUUID is unavailable on trusted plain HTTP desktop/LAN origins.
 * getRandomValues is supported there without reducing token entropy. */
export function createDirectRequestId(source=globalThis.crypto):string|null{
  try{
    if(typeof source?.randomUUID==="function")return source.randomUUID();
    if(typeof source?.getRandomValues!=="function")return null;
    return Array.from(source.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,"0")).join("");
  }catch{return null;}
}
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export function directScopeKey(scope:DirectScope){
  return JSON.stringify([scope.team,scope.identity.incarnationId,scope.identity.leadSessionId,scope.target.memberId,scope.target.name,scope.target.expectedSessionId]);
}
export function directReceipt(httpOk:boolean,value:unknown,scope:DirectScope,requestId:string,mode:DirectMode):DirectReceipt{
  if(!obj(value)||value.team!==scope.team||value.clientRequestId!==requestId||value.to!==scope.target.name||value.modeRequested!==mode
    ||!obj(value.identity)||value.identity.incarnationId!==scope.identity.incarnationId||value.identity.leadSessionId!==scope.identity.leadSessionId
    ||!obj(value.target)||value.target.name!==scope.target.name||value.target.memberId!==scope.target.memberId||value.target.expectedSessionId!==scope.target.expectedSessionId)return "unknown";
  if(!httpOk&&value.ok===false&&value.outcome==="rejected"&&value.code==="message_scope_rejected")return "rejected";
  if(!httpOk||value.ok!==true||value.targets!==undefined||value.error!==undefined)return "unknown";
  if(mode==="steer"&&value.modeUsed==="steer"&&value.outcome==="steered")return "steered";
  if((value.modeUsed==="followup"&&value.interrupted===false)||(mode==="interrupt"&&value.modeUsed==="interrupt"&&value.interrupted===true)){
    if(typeof value.messageId==="string"&&value.messageId&&["buffered","woken"].includes(String(value.outcome)))return value.outcome as DirectReceipt;
  }
  return "unknown";
}
// Session-local, conservative lock across inspector navigation/replay/remount.
// Only an explicit review and discard permits composing a different request.
// No prompt text is stored outside the still-open compose field.
type Held="pending"|"unknown"|null;
type HeldOperation={clientRequestId:string;mode:DirectMode};
const held=new Map<string,Exclude<Held,null>>();
const operations=new Map<string,HeldOperation>();
const listeners=new Set<()=>void>();
export function subscribeDirectHeld(listener:()=>void){listeners.add(listener);return ()=>{listeners.delete(listener);};}
const storageKey=(key:string)=>"pi.team.direct-message.held:"+key;
export function directHeldState(key:string|null):Held {
  if(!key)return null;
  const current=held.get(key);
  if(current)return current;
  // After a page reload there is no live promise to prove settlement.
  try{return sessionStorage.getItem(storageKey(key))!==null?"unknown":null;}catch{return null;}
}
function decodeOperation(value:unknown):HeldOperation|null{
  if(!obj(value)||typeof value.clientRequestId!=="string"||!/^[A-Za-z0-9_-]{16,128}$/.test(value.clientRequestId)
    ||!(value.mode==="followup"||value.mode==="steer"||value.mode==="interrupt"))return null;
  return {clientRequestId:value.clientRequestId,mode:value.mode};
}
export function directHeldOperation(key:string|null):HeldOperation|null{
  if(!key||!directHeldState(key))return null;
  const current=operations.get(key);
  if(current)return current;
  try{return decodeOperation(JSON.parse(sessionStorage.getItem(storageKey(key))??"null"));}catch{return null;}
}
export function setDirectHeld(key:string,value:Held,operation?:HeldOperation){
  if(value){
    const saved=operation?decodeOperation(operation):directHeldOperation(key);
    held.set(key,value);
    if(saved)operations.set(key,saved);else operations.delete(key);
    try{sessionStorage.setItem(storageKey(key),saved?JSON.stringify(saved):"1");}catch{/* in-memory guard remains */}
  }else{
    held.delete(key);operations.delete(key);
    try{sessionStorage.removeItem(storageKey(key));}catch{/* in-memory guard remains */}
  }
  for(const listener of listeners)listener();
}
