/** Derive plan lifecycle metadata from the config and plan already loaded for
 * a workbench frame. No additional disk reads or approval/launch actions. */
import {createHash} from "node:crypto";
import {parseTeamPlanRecord,type TeamPlanRecord} from "../team-engine/teamPlan";
import {decodePlanLifecycleFrame,type PlanLifecycleFrame} from "./plan-approval-observation";

export function planLifecycleFrame(plan:TeamPlanRecord):PlanLifecycleFrame {
  const frame=decodePlanLifecycleFrame({incarnationId:plan.incarnationId,planId:plan.planId,revision:plan.revision,state:plan.state,
    updatedAt:plan.updatedAt,memberCount:plan.members.length,taskCount:plan.tasks.length,
    approved:plan.approvedSnapshot?{revision:plan.approvedSnapshot.revision,at:plan.approvedSnapshot.approvedAt}:null,
    launch:plan.launch?.status??null},plan.incarnationId);
  if(!frame)throw Error("Invalid plan lifecycle evidence");
  return frame;
}
/** The plan and config must agree on the current incarnation. A placeholder
 * lead is not a navigation target and is intentionally not returned. */
export function projectVerifiedPlanLifecycleFrame(config:unknown,rawPlan:unknown):PlanLifecycleFrame|undefined {
  try{
    if(!config||typeof config!=="object"||Array.isArray(config))return undefined;
    const row=config as Record<string,unknown>;
    if(typeof row.name!=="string"||!row.name||typeof row.createdAt!=="number"||!Number.isFinite(row.createdAt)
      ||(row.leadSessionId!==undefined&&(typeof row.leadSessionId!=="string"||!row.leadSessionId)))return undefined;
    const plan=parseTeamPlanRecord(rawPlan);
    const incarnation=createHash("sha256").update(JSON.stringify([row.name,row.leadSessionId??"",row.createdAt])).digest("hex");
    if(plan.teamName!==row.name||plan.incarnationId!==incarnation)return undefined;
    if(row.leadSessionId&&row.leadSessionId!=="unknown-session"&&plan.sessionId!=="unknown-session"&&plan.sessionId!==row.leadSessionId)return undefined;
    return planLifecycleFrame(plan);
  }catch{return undefined;}
}
