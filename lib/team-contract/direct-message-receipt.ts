/** Scoped original desktop direct-message observation. Evidence of a mailbox
 * or host acknowledgement is not evidence of current worker state or task
 * acceptance. No prompt, provider error or current session history. */
export type DirectMode="followup"|"steer"|"interrupt";
export interface DirectMessageRequest {
  team:string;
  identity:{incarnationId:string;leadSessionId:string};
  target:{name:string;memberId:string;expectedSessionId:string|null};
  clientRequestId:string;
  mode:DirectMode;
}
export type DirectMessageSettlement={
  modeUsed:DirectMode;
  outcome:"buffered"|"woken"|"steered";
  messageId:string|null;
  interrupted:boolean;
  recordedAt:number;
};
export type DirectMessageObservation=DirectMessageRequest&(
  {state:"confirmed";receipt:DirectMessageSettlement}|{state:"unconfirmed";reason:"missing"|"pending"|"legacy"|"operation-mismatch"|"unreadable"}
);
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const id=(v:unknown,max=256):v is string=>typeof v==="string"&&!!v.trim()&&v.length<=max;
const mode=(v:unknown):v is DirectMode=>v==="followup"||v==="steer"||v==="interrupt";
export function validDirectMessageRequest(value:unknown):value is DirectMessageRequest{
  return obj(value)&&id(value.team)&&id(value.clientRequestId,128)&&/^[A-Za-z0-9_-]{16,128}$/.test(value.clientRequestId)
    &&mode(value.mode)&&obj(value.identity)&&id(value.identity.incarnationId)&&id(value.identity.leadSessionId)&&value.identity.leadSessionId!=="unknown-session"
    &&obj(value.target)&&id(value.target.name,64)&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.target.name)&&id(value.target.memberId)
    &&(value.target.expectedSessionId===null||id(value.target.expectedSessionId));
}
export function sameDirectMessageRequest(value:unknown,expected:DirectMessageRequest):boolean{
  return validDirectMessageRequest(value)&&value.team===expected.team&&value.clientRequestId===expected.clientRequestId&&value.mode===expected.mode
    &&value.identity.incarnationId===expected.identity.incarnationId&&value.identity.leadSessionId===expected.identity.leadSessionId
    &&value.target.name===expected.target.name&&value.target.memberId===expected.target.memberId&&value.target.expectedSessionId===expected.target.expectedSessionId;
}
export function decodeDirectMessageSettlement(value:unknown,requested:DirectMode):DirectMessageSettlement|null{
  if(!obj(value)||!Number.isSafeInteger(value.recordedAt)||Number(value.recordedAt)<0||Number(value.recordedAt)>8.64e15||!mode(value.modeUsed)||typeof value.interrupted!=="boolean")return null;
  if(value.modeUsed==="steer"){
    if(requested!=="steer"||value.outcome!=="steered"||value.interrupted||value.messageId!==null)return null;
  }else{
    if((value.modeUsed==="interrupt"&&(requested!=="interrupt"||!value.interrupted))||(value.modeUsed==="followup"&&value.interrupted)
      ||!id(value.messageId)||!(value.outcome==="buffered"||value.outcome==="woken"))return null;
  }
  return {modeUsed:value.modeUsed,outcome:value.outcome as DirectMessageSettlement["outcome"],
    messageId:value.messageId as string|null,interrupted:value.interrupted,recordedAt:Number(value.recordedAt)};
}
export function decodeDirectMessageObservation(value:unknown,request:DirectMessageRequest):DirectMessageObservation|null{
  if(!sameDirectMessageRequest(value,request)||!obj(value))return null;
  if(value.state==="unconfirmed"&&value.receipt===undefined&&
    ["missing","pending","legacy","operation-mismatch","unreadable"].includes(String(value.reason)))return {...request,state:"unconfirmed",reason:value.reason as Extract<DirectMessageObservation,{state:"unconfirmed"}>["reason"]};
  if(value.state==="confirmed"&&value.reason===undefined){
    const receipt=decodeDirectMessageSettlement(value.receipt,request.mode);
    if(receipt)return {...request,state:"confirmed",receipt};
  }
  return null;
}
