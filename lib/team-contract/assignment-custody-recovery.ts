/** Client-safe contract. Recovery is an explicit new assignment, never an
 * automatic retry or an inferred acceptance of historical work. */
import type {ReceiptObservationRequest} from "./assignment-receipt-observation";

export interface RecoveryAvailabilityRequest {
  team:string;
  identity:{incarnationId:string;leadSessionId:string};
}
export interface RecoveryCandidate {
  ticketId:string;
  assignmentId:string;
  expectedUpdatedAt:number;
  subject:string;
  target:{name:string;memberId:string;expectedSessionId:string};
  rowKey:string;
}
export interface RecoveryAvailability extends RecoveryAvailabilityRequest {
  candidates:RecoveryCandidate[];
}
export const MAX_RECOVERY_CANDIDATES=64;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const id=(v:unknown,n=256):v is string=>typeof v==="string"&&!!v.trim()&&v.length<=n&&!/[\u0000-\u001f\u007f]/u.test(v);
const safeTicketId=(v:unknown):v is string=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(v)&&!v.includes("..");
export function validRecoveryAvailabilityRequest(value:unknown):value is RecoveryAvailabilityRequest {
  return object(value)&&id(value.team)&&value.team!=="."&&value.team!==".."&&!/[\/\\]/u.test(value.team)&&object(value.identity)
    &&typeof value.identity.incarnationId==="string"&&/^[a-f0-9]{64}$/.test(value.identity.incarnationId)
    &&id(value.identity.leadSessionId)&&value.identity.leadSessionId!=="unknown-session";
}
export function recoveryRowKey(ticketId:string,assignmentId:string,expectedUpdatedAt:number):string {
  return `reassign:${ticketId}:${assignmentId}:${expectedUpdatedAt}`;
}
export function validRecoveryCandidate(value:unknown):value is RecoveryCandidate {
  return object(value)&&safeTicketId(value.ticketId)&&id(value.assignmentId,128)
    &&typeof value.expectedUpdatedAt==="number"&&Number.isFinite(value.expectedUpdatedAt)
    &&typeof value.subject==="string"&&value.subject.length<=512
    &&typeof value.rowKey==="string"&&value.rowKey===recoveryRowKey(value.ticketId,value.assignmentId,value.expectedUpdatedAt)
    &&object(value.target)&&typeof value.target.name==="string"&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.target.name)
    &&value.target.name!=="team-lead"&&id(value.target.memberId)&&id(value.target.expectedSessionId)&&value.target.expectedSessionId!=="unknown-session";
}
export function decodeRecoveryAvailability(value:unknown,request:RecoveryAvailabilityRequest):RecoveryAvailability|null {
  if(!validRecoveryAvailabilityRequest(request)||!validRecoveryAvailabilityRequest(value)||value.team!==request.team
    ||value.identity.incarnationId!==request.identity.incarnationId||value.identity.leadSessionId!==request.identity.leadSessionId)return null;
  const rows=(value as unknown as Record<string,unknown>).candidates;
  if(!Array.isArray(rows)||rows.length>MAX_RECOVERY_CANDIDATES||!rows.every(validRecoveryCandidate)||rows.some(row=>row.target.expectedSessionId===request.identity.leadSessionId))return null;
  if(new Set(rows.map(row=>row.rowKey)).size!==rows.length||new Set(rows.map(row=>row.ticketId)).size!==rows.length)return null;
  return {...request,candidates:rows.map(row=>({ticketId:row.ticketId,assignmentId:row.assignmentId,expectedUpdatedAt:row.expectedUpdatedAt,
    subject:row.subject,rowKey:row.rowKey,target:{name:row.target.name,memberId:row.target.memberId,expectedSessionId:row.target.expectedSessionId}}))};
}
export function recoveryAvailabilityUrl(request:RecoveryAvailabilityRequest):string {
  if(!validRecoveryAvailabilityRequest(request))throw Error("Invalid recovery scope");
  return `/api/teams/${encodeURIComponent(request.team)}/assignments/recovery?${new URLSearchParams(request.identity)}`;
}
export function recoveryDispatchBody(candidate:RecoveryCandidate,identity:RecoveryAvailabilityRequest["identity"],clientRequestId:string){
  if(!validRecoveryCandidate(candidate)||!validRecoveryAvailabilityRequest({team:"team",identity})||candidate.target.expectedSessionId===identity.leadSessionId||!id(clientRequestId,128))throw Error("Invalid recovery intent");
  return {ticketId:candidate.ticketId,assignmentId:candidate.assignmentId,expectedUpdatedAt:candidate.expectedUpdatedAt,
    toMember:candidate.target.name,identity:{...identity},target:{...candidate.target},clientRequestId,recoverCustody:true as const};
}
export function recoveryReceiptRequest(request:RecoveryAvailabilityRequest,candidate:RecoveryCandidate,clientRequestId:string):ReceiptObservationRequest {
  recoveryDispatchBody(candidate,request.identity,clientRequestId);
  if(!validRecoveryAvailabilityRequest(request))throw Error("Invalid recovery scope");
  return {...request,action:"reassign",recoverCustody:true,rowKey:candidate.rowKey,ticketId:candidate.ticketId,target:{...candidate.target},clientRequestId};
}

export type RecoveryDispatchReceipt = {
  phase:"delivered"|"skipped";
  outcome?:"buffered"|"woken"|"injected"|"revived";
  receipt:{assignmentId:string;status:"pending"|"running"|"ended";updatedAt:number};
};
/** Do not let a legacy assignment response or old predecessor masquerade as
 * confirmation of the explicit recovery. Delivery is not model completion. */
export function decodeRecoveryDispatchReceipt(value:unknown,request:RecoveryAvailabilityRequest,candidate:RecoveryCandidate,clientRequestId:string):RecoveryDispatchReceipt|null {
  if(!validRecoveryAvailabilityRequest(request)||!validRecoveryCandidate(candidate)||!id(clientRequestId,128)||
    candidate.target.expectedSessionId===request.identity.leadSessionId||!object(value)||value.ok!==true
    ||value.team!==request.team||value.action!=="reassign"||value.recoverCustody!==true
    ||value.ticketId!==candidate.ticketId||value.clientRequestId!==clientRequestId||!object(value.identity)
    ||value.identity.incarnationId!==request.identity.incarnationId||value.identity.leadSessionId!==request.identity.leadSessionId
    ||!object(value.target)||value.target.name!==candidate.target.name||value.target.memberId!==candidate.target.memberId
    ||value.target.expectedSessionId!==candidate.target.expectedSessionId||!object(value.assignment)||!object(value.delivery))return null;
  const a=value.assignment,d=value.delivery;
  if(!id(a.id,128)||a.id===candidate.assignmentId||a.assignee!==candidate.target.name||!["pending","running","ended"].includes(String(a.status))
    ||typeof a.updatedAt!=="number"||!Number.isFinite(a.updatedAt)||d.to!==candidate.target.name)return null;
  const receipt={assignmentId:a.id,status:a.status as RecoveryDispatchReceipt["receipt"]["status"],updatedAt:a.updatedAt};
  if(d.skipped==="already-delivered"&&d.outcome===undefined)return {phase:"skipped",receipt};
  if(d.skipped===undefined&&["buffered","woken","injected","revived"].includes(String(d.outcome))&&a.status==="pending")
    return {phase:"delivered",outcome:d.outcome as RecoveryDispatchReceipt["outcome"],receipt};
  return null;
}
