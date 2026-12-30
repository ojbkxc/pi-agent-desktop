/** Client-safe, read-only pending start evidence. Never a start/retry permit. */
export interface StartRecoveryRequest {
  team:string;
  identity:{incarnationId:string;leadSessionId:string};
}
export const START_RECOVERY_REASONS=[
  "marker_invalid","start_receipt_missing","registration_missing","registration_mismatch","host_proof_unavailable","host_observation_confirmed",
] as const;
export type StartRecoveryReason=typeof START_RECOVERY_REASONS[number];
export interface StartRecoveryReceipt {sessionId:string;executionId:string;observedAt:number}
export interface StartRecoveryRegistration {
  sessionId:string;generation:number;executionId:string;status:"idle"|"running"|"parked"|"aborted";
}
export interface StartRecoveryHostObservation {
  sessionId:string;executionId:string;status:"queued"|"starting"|"running";
}
export interface StartRecoveryCandidate {
  name:string;memberId:string;admittedAt:number|null;
  status:"blocked";reasonCode:StartRecoveryReason;
  receipt?:StartRecoveryReceipt;
  registration?:StartRecoveryRegistration;
  /** Current in-process host identity only; never a terminal or unlock permit. */
  hostObservation?:StartRecoveryHostObservation;
}
export interface StartRecoveryObservation extends StartRecoveryRequest {candidates:StartRecoveryCandidate[]}
export const MAX_START_RECOVERY_CANDIDATES=64;
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);
export const validStartEvidenceId=(value:unknown):value is string=>typeof value==="string"&&!!value.trim()&&value===value.trim()&&value.length<=256&&!/[\u0000-\u001f\u007f]/u.test(value);
export const validStartExecutionId=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
export const validStartEvidenceTime=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>0;
export function validStartRecoveryRequest(value:unknown):value is StartRecoveryRequest {
  return object(value)&&validStartEvidenceId(value.team)&&value.team!=="."&&value.team!==".."&&!/[\/\\]/u.test(value.team)&&object(value.identity)&&
    typeof value.identity.incarnationId==="string"&&/^[a-f0-9]{64}$/.test(value.identity.incarnationId)&&
    validStartEvidenceId(value.identity.leadSessionId)&&value.identity.leadSessionId!=="unknown-session";
}
export function validStartRecoveryCandidate(v:unknown):v is StartRecoveryCandidate {
  if(!object(v)||typeof v.name!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v.name)||
    v.name.toLowerCase()==="team-lead"||!validStartEvidenceId(v.memberId)||v.status!=="blocked"||
    !START_RECOVERY_REASONS.includes(v.reasonCode as StartRecoveryReason))return false;
  if(v.reasonCode==="marker_invalid")return v.admittedAt===null&&v.receipt===undefined&&v.registration===undefined&&v.hostObservation===undefined;
  if(!validStartEvidenceTime(v.admittedAt))return false;
  if(v.reasonCode==="start_receipt_missing")return v.receipt===undefined&&v.registration===undefined&&v.hostObservation===undefined;
  if(!object(v.receipt)||!validStartEvidenceId(v.receipt.sessionId)||v.receipt.sessionId==="unknown-session"||
    !validStartExecutionId(v.receipt.executionId)||!validStartEvidenceTime(v.receipt.observedAt)||v.receipt.observedAt<v.admittedAt)return false;
  if(v.hostObservation!==undefined&&(!object(v.hostObservation)||v.hostObservation.sessionId!==v.receipt.sessionId||
    v.hostObservation.executionId!==v.receipt.executionId||!["queued","starting","running"].includes(String(v.hostObservation.status))))return false;
  if(v.reasonCode==="host_observation_confirmed"&&v.hostObservation===undefined)return false;
  if(v.reasonCode==="host_proof_unavailable"&&v.hostObservation!==undefined)return false;
  if(v.reasonCode!=="host_proof_unavailable"&&v.reasonCode!=="host_observation_confirmed")return v.registration===undefined;
  return object(v.registration)&&v.registration.sessionId===v.receipt.sessionId&&
    v.registration.executionId===v.receipt.executionId&&Number.isSafeInteger(v.registration.generation)&&Number(v.registration.generation)>0&&
    ["idle","running","parked","aborted"].includes(String(v.registration.status));
}
export function startRecoveryUrl(request:StartRecoveryRequest):string {
  if(!validStartRecoveryRequest(request))throw Error("Invalid pending start scope");
  return `/api/teams/${encodeURIComponent(request.team)}/members/start-recovery?${new URLSearchParams(request.identity)}`;
}
export function decodeStartRecoveryObservation(value:unknown,request:StartRecoveryRequest):StartRecoveryObservation|null {
  if(!validStartRecoveryRequest(request)||!validStartRecoveryRequest(value)||value.team!==request.team||
    value.identity.incarnationId!==request.identity.incarnationId||value.identity.leadSessionId!==request.identity.leadSessionId)return null;
  const candidates=(value as unknown as Record<string,unknown>).candidates;
  if(!Array.isArray(candidates)||candidates.length>MAX_START_RECOVERY_CANDIDATES||!candidates.every(validStartRecoveryCandidate)||
     new Set(candidates.map(row=>row.name.toLowerCase())).size!==candidates.length||
     new Set(candidates.map(row=>row.memberId)).size!==candidates.length||
     candidates.some(row=>row.receipt?.sessionId===request.identity.leadSessionId))return null;
  // Project only known metadata; never propagate arbitrary host/marker fields.
  return {...request,candidates:candidates.map(row=>({name:row.name,memberId:row.memberId,status:"blocked",
    admittedAt:row.admittedAt,reasonCode:row.reasonCode,
    ...(row.receipt?{receipt:{sessionId:row.receipt.sessionId,executionId:row.receipt.executionId,observedAt:row.receipt.observedAt}}:{}),
    ...(row.registration?{registration:{sessionId:row.registration.sessionId,executionId:row.registration.executionId,
      generation:row.registration.generation,status:row.registration.status}}:{}),
    ...(row.hostObservation?{hostObservation:{sessionId:row.hostObservation.sessionId,executionId:row.hostObservation.executionId,
      status:row.hostObservation.status}}:{})}))};
}
