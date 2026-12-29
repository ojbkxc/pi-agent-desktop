/** Exact read-only plan/approval observation using bounded, verified metadata.
 * A placeholder plan identity can legitimately differ from the actual lead
 * session; only the existing desktop marker or config can verify navigation.
 * Never scan member history, call an admission, or dispatch a model turn. */
import {createHash} from "node:crypto";
import {realpath} from "node:fs/promises";
import {join} from "node:path";
import {DESKTOP_LEAD_FILE,sanitizeTeamName,teamsRootDir,UNKNOWN_LEAD_SESSION} from "../agent-teams-swimlane-store";
import {approvalRecordName,approvalRecordState} from "../agent-teams-plan-approval";
import {desktopApprovalRequestId} from "../agent-teams-plan";
import {parseTeamPlanRecord} from "../team-engine/teamPlan";
import {SnapshotReader,isExecutionTeamLookup} from "./read-legacy-execution";
import {ScopedTeamObservationChanged} from "./scoped-team-observation";
import {planLifecycleFrame} from "./project-plan-lifecycle-frame";
import type {PlanApprovalObservation,PlanDeliveryObservation} from "./plan-approval-observation";

const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==="string"&&!!v.trim()&&v.length<=256;
export async function readPlanApprovalObservation(expected:{teamId:string;incarnationId:string;recordedLeadSessionId:string|null}):Promise<PlanApprovalObservation>{
  const {teamId,incarnationId,recordedLeadSessionId}=expected;
  if(!isExecutionTeamLookup(teamId)||!/^[a-f0-9]{64}$/.test(incarnationId)||!(recordedLeadSessionId===null||id(recordedLeadSessionId)))throw new ScopedTeamObservationChanged();
  const slug=sanitizeTeamName(teamId),root=await realpath(teamsRootDir()),reader=new SnapshotReader(),dir=join(root,slug);
  if(!await reader.directory(dir))throw new ScopedTeamObservationChanged();
  const config=await reader.json(join(dir,"config.json"));
  if(!obj(config)||!id(config.name)||sanitizeTeamName(config.name)!==slug||
    typeof config.createdAt!=="number"||!Number.isFinite(config.createdAt)||(config.leadSessionId!==undefined&&!id(config.leadSessionId)))throw Error("Plan scope metadata invalid");
  if((teamId!==slug&&teamId!==config.name)||(config.leadSessionId??null)!==recordedLeadSessionId)throw new ScopedTeamObservationChanged();
  const planRaw=await reader.json(join(dir,"plan.json"));
  if(!planRaw)throw new ScopedTeamObservationChanged();
  const plan=parseTeamPlanRecord(planRaw);
  const hash=createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId??"",config.createdAt])).digest("hex");
  if(plan.teamName!==config.name||plan.incarnationId!==incarnationId||hash!==incarnationId)throw new ScopedTeamObservationChanged();
  let leadSessionId=recordedLeadSessionId&&recordedLeadSessionId!==UNKNOWN_LEAD_SESSION?recordedLeadSessionId:null;
  if(!leadSessionId){
    const marker=await reader.json(join(dir,DESKTOP_LEAD_FILE));
    if(obj(marker)&&id(marker.leadSessionId)&&marker.leadSessionId!==UNKNOWN_LEAD_SESSION)leadSessionId=marker.leadSessionId;
  }
  if(leadSessionId&&plan.sessionId!==UNKNOWN_LEAD_SESSION&&leadSessionId!==plan.sessionId)throw new ScopedTeamObservationChanged();
  const approved=plan.approvedSnapshot;
  if(approved&&approved.revision>=plan.revision)throw Error("Contradictory approval revision");
  const observedApproved=approved&&plan.state!=="draft"&&plan.state!=="review_pending"?approved:undefined;
  const reviewRevision=observedApproved?.revision??plan.revision;
  const requestId=desktopApprovalRequestId({planId:plan.planId,revision:reviewRevision});
  const identity={planId:plan.planId,sessionId:plan.sessionId,incarnationId,expectedRevision:reviewRevision};
  let delivery:PlanDeliveryObservation="unverified-lead";
  if(leadSessionId){
    if(observedApproved&&observedApproved.requestId!==requestId)delivery="other-request";
    else {
      // A torn JSON record remains unknown. A nonregular or replaced file is
      // rejected by SnapshotReader rather than bypassing parent/path custody.
      const text=await reader.file(join(dir,approvalRecordName(identity)));
      if(text===null)delivery="missing";
      else {
        try{delivery=approvalRecordState(JSON.parse(text),identity,leadSessionId,requestId)??"unreadable";}
        catch{delivery="unreadable";}
      }
    }
  }
  await reader.verify();
  return {...expected,...planLifecycleFrame(plan),leadSessionId,delivery:{reviewRevision,state:delivery}};
}
