/** Bounded current identity read shared by pending and historical start evidence.
 * No host, lifecycle, runtime-control, or mutation dependencies. */
import {createHash} from "node:crypto";
import {lstat,realpath} from "node:fs/promises";
import {join} from "node:path";
import {DESKTOP_LEAD_FILE,sanitizeTeamName,teamsRootDir,UNKNOWN_LEAD_SESSION} from "../agent-teams-swimlane-store";
import {SnapshotReader} from "./read-legacy-execution";
import {ScopedTeamObservationChanged} from "./scoped-team-observation";
import {validStartEvidenceId,validStartRecoveryRequest,type StartRecoveryRequest} from "./member-start-recovery";
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const digest=(v:string)=>createHash("sha256").update(v).digest("hex");

export async function openScopedStartRecoveryEvidence(request:StartRecoveryRequest){
  if(!validStartRecoveryRequest(request))throw new ScopedTeamObservationChanged();
  const reader=new SnapshotReader(),slug=sanitizeTeamName(request.team);
  const dir=join(await realpath(teamsRootDir()),slug);
  if(!await reader.directory(dir))throw new ScopedTeamObservationChanged();
  const directoryIdentity=async()=>{
    const stat=await lstat(dir,{bigint:true});
    if(!stat.isDirectory()||stat.isSymbolicLink())throw new ScopedTeamObservationChanged();
    return [stat.dev,stat.ino,stat.birthtimeNs].join(":");
  };
  const originalDirectory=await directoryIdentity();
  const config=await reader.json(join(dir,"config.json"));
  if(!obj(config)||!validStartEvidenceId(config.name)||sanitizeTeamName(config.name)!==slug||
     (request.team!==slug&&request.team!==config.name)||typeof config.createdAt!=="number"||!Number.isFinite(config.createdAt)||
     (config.leadSessionId!==undefined&&!validStartEvidenceId(config.leadSessionId))||
     !Array.isArray(config.members)||config.members.length>512)throw Error("Roster evidence unavailable");
  const plan=await reader.json(join(dir,"plan.json"));
  // Same identity fields as the actual scoped ADD admission; historic minimal
  // plan records remain readable. This cannot authorize a mutation.
  if(!obj(plan)||!validStartEvidenceId(plan.planId)||!Array.isArray(plan.members)||
    (plan.teamName!==undefined&&plan.teamName!==config.name)||
    plan.sessionId!==request.identity.leadSessionId||plan.incarnationId!==request.identity.incarnationId||
    digest(JSON.stringify([config.name,config.leadSessionId??"",config.createdAt]))!==request.identity.incarnationId)
    throw new ScopedTeamObservationChanged();
  let lead=config.leadSessionId;
  if(!lead||lead===UNKNOWN_LEAD_SESSION){
    const marker=await reader.json(join(dir,DESKTOP_LEAD_FILE));
    lead=obj(marker)&&validStartEvidenceId(marker.leadSessionId)?marker.leadSessionId:undefined;
  }
  if(lead!==request.identity.leadSessionId)throw new ScopedTeamObservationChanged();

  return {reader,dir,config,rawName:config.name,planId:plan.planId,rosterRows:config.members,lead,
    originalDirectory,directoryIdentity};
}
