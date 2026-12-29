/** Narrow workbench approval evidence; no prompts, provider tokens, full plan,
 * launch error bodies, or mutation authorization. */
import {isPlanState,type PlanState} from "../agent-teams-plan";
export type PlanDeliveryObservation="pending"|"delivered"|"unknown"|"not-delivered"|"missing"|"unreadable"|"unverified-lead"|"other-request";
export interface PlanApprovalObservation {
  teamId:string;
  incarnationId:string;
  recordedLeadSessionId:string|null;
  /** Verified current config/desktop lead marker, for explicit navigation only. */
  leadSessionId:string|null;
  planId:string;
  revision:number;
  state:PlanState;
  updatedAt:number;
  memberCount:number;
  taskCount:number;
  approved:{revision:number;at:number}|null;
  delivery:{reviewRevision:number;state:PlanDeliveryObservation};
  launch:"pending"|"running"|"failed"|null;
}
/** Only plan lifecycle metadata captured in a workbench frame. No delivery
 * sidecar is claimed to have been captured in this historical projection. */
export type PlanLifecycleFrame=Pick<PlanApprovalObservation,"incarnationId"|"planId"|"revision"|"state"|"updatedAt"|"memberCount"|"taskCount"|"approved"|"launch">;
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==="string"&&!!v.trim()&&v.length<=256;
const finite=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v);
const pos=(v:unknown):v is number=>finite(v)&&Number.isSafeInteger(v)&&v>0;
const count=(v:unknown):v is number=>finite(v)&&Number.isSafeInteger(v)&&v>=0;
const states=["pending","delivered","unknown","not-delivered","missing","unreadable","unverified-lead","other-request"];
function decodeApproved(value:unknown,revision:number):{revision:number;at:number}|null|undefined {
  if(value===null)return null;
  if(!obj(value)||!pos(value.revision)||value.revision>=revision||!finite(value.at))return undefined;
  return {revision:value.revision,at:value.at};
}

export function decodePlanApprovalObservation(value:unknown,expected:{teamId:string;incarnationId:string;recordedLeadSessionId:string|null}):PlanApprovalObservation|null{
  if(!obj(value)||value.teamId!==expected.teamId||value.incarnationId!==expected.incarnationId
    ||value.recordedLeadSessionId!==expected.recordedLeadSessionId||!id(value.planId)
    ||!(value.leadSessionId===null||(id(value.leadSessionId)&&value.leadSessionId!=="unknown-session"))
    ||!pos(value.revision)||!isPlanState(value.state)||!finite(value.updatedAt)||!count(value.memberCount)||!count(value.taskCount)
    ||!(value.launch===null||["pending","running","failed"].includes(String(value.launch)))
    ||!obj(value.delivery)||!pos(value.delivery.reviewRevision)||value.delivery.reviewRevision>value.revision
    ||!states.includes(String(value.delivery.state)))return null;
  if(expected.recordedLeadSessionId&&expected.recordedLeadSessionId!=="unknown-session"&&value.leadSessionId!==expected.recordedLeadSessionId)return null;
  const approved=decodeApproved(value.approved,value.revision);
  if(approved===undefined)return null;
  const checkedRevision=approved&&value.state!=="review_pending"&&value.state!=="draft"?approved.revision:value.revision;
  if(value.delivery.reviewRevision!==checkedRevision||(!value.leadSessionId&&value.delivery.state!=="unverified-lead"))return null;
  return {...expected,leadSessionId:value.leadSessionId,planId:value.planId,revision:value.revision,state:value.state,updatedAt:value.updatedAt,
    memberCount:value.memberCount,taskCount:value.taskCount,approved,
    delivery:{reviewRevision:value.delivery.reviewRevision,state:value.delivery.state as PlanDeliveryObservation},
    launch:value.launch as PlanApprovalObservation["launch"]};
}

export function decodePlanLifecycleFrame(value:unknown,incarnationId:string):PlanLifecycleFrame|null{
  if(!obj(value)||value.incarnationId!==incarnationId||!id(value.planId)||!pos(value.revision)||!isPlanState(value.state)
    ||!finite(value.updatedAt)||!count(value.memberCount)||!count(value.taskCount)
    ||!(value.launch===null||["pending","running","failed"].includes(String(value.launch))))return null;
  const approved=decodeApproved(value.approved,value.revision);
  if(approved===undefined)return null;
  return {incarnationId,planId:value.planId,revision:value.revision,state:value.state,updatedAt:value.updatedAt,
    memberCount:value.memberCount,taskCount:value.taskCount,approved,
    launch:value.launch as PlanLifecycleFrame["launch"]};
}
