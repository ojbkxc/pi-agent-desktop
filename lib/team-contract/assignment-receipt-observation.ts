/** Safe read-only reconciliation request/result. Exact historical operation
 * identity is not a fresh authorization to dispatch or accept a result. */
export interface ReceiptObservationRequest {
  team: string;
  ticketId: string;
  clientRequestId: string;
  action: "assign" | "reassign";
  recoverCustody?: true;
  rowKey: string;
  identity: {incarnationId:string;leadSessionId:string};
  target: {name:string;memberId:string;expectedSessionId:string|null};
}
export type ObservedAssignmentOutcome="buffered"|"woken"|"injected"|"revived";
export type UnconfirmedObservationReason="missing"|"prepared"|"pending-send"|"failed"|"assignment-unbound"|"operation-mismatch";
export type AssignmentReceiptObservation = ReceiptObservationRequest & (
  {state:"confirmed";outcome:ObservedAssignmentOutcome;receipt:{assignmentId:string;status:"pending"|"running"|"ended";updatedAt:number}}
  | {state:"unconfirmed";reason:UnconfirmedObservationReason}
);
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const id=(v:unknown,n=256):v is string=>typeof v==="string"&&!!v.trim()&&v.length<=n;
export function validReceiptObservationRequest(v:unknown):v is ReceiptObservationRequest {
  return obj(v)&&id(v.team)&&id(v.clientRequestId,128)&&id(v.ticketId,128)&&id(v.rowKey,512)
    &&(v.action==="assign"||v.action==="reassign")&&(v.recoverCustody===undefined||v.recoverCustody===true&&v.action==="reassign")&&obj(v.identity)&&id(v.identity.incarnationId)&&id(v.identity.leadSessionId)
    &&v.identity.leadSessionId!=="unknown-session"&&obj(v.target)&&id(v.target.name,64)&&id(v.target.memberId)
    &&(v.target.expectedSessionId===null||id(v.target.expectedSessionId));
}
export function decodeAssignmentReceiptObservation(value:unknown,request:ReceiptObservationRequest):AssignmentReceiptObservation|null {
  if(!validReceiptObservationRequest(value)||value.team!==request.team||value.ticketId!==request.ticketId
    ||value.clientRequestId!==request.clientRequestId||value.action!==request.action||value.recoverCustody!==request.recoverCustody||value.rowKey!==request.rowKey
    ||value.identity.incarnationId!==request.identity.incarnationId||value.identity.leadSessionId!==request.identity.leadSessionId
    ||value.target.name!==request.target.name||value.target.memberId!==request.target.memberId||value.target.expectedSessionId!==request.target.expectedSessionId)return null;
  const result=value as unknown as Record<string,unknown>;
  if(result.state==="unconfirmed"&&["missing","prepared","pending-send","failed","assignment-unbound","operation-mismatch"].includes(String(result.reason))
    &&result.receipt===undefined&&result.outcome===undefined)return {...request,state:"unconfirmed",reason:result.reason as UnconfirmedObservationReason};
  if(result.state==="confirmed"&&["buffered","woken","injected","revived"].includes(String(result.outcome))&&result.reason===undefined
    &&obj(result.receipt)&&id(result.receipt.assignmentId)&&["pending","running","ended"].includes(String(result.receipt.status))
    &&typeof result.receipt.updatedAt==="number"&&Number.isFinite(result.receipt.updatedAt)){
    return {...request,state:"confirmed",outcome:result.outcome as ObservedAssignmentOutcome,receipt:{
      assignmentId:result.receipt.assignmentId,status:result.receipt.status as "pending"|"running"|"ended",updatedAt:result.receipt.updatedAt}};
  }
  return null;
}
