/** Team scope verification using only bounded current metadata. No worker
 * session files, runtime effect admission, locks or writes. */
import {createHash} from "node:crypto";
import {realpath} from "node:fs/promises";
import {join} from "node:path";
import {DESKTOP_LEAD_FILE,sanitizeTeamName,teamsRootDir,UNKNOWN_LEAD_SESSION} from "../agent-teams-swimlane-store";
import {parseTeamPlanRecord} from "../team-engine/teamPlan";
import {SnapshotReader,isExecutionTeamLookup} from "./read-legacy-execution";

const obj=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);
const id=(value:unknown):value is string=>typeof value==="string"&&!!value.trim()&&value.length<=256;
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export class ScopedTeamObservationChanged extends Error {}
export async function openScopedTeamObservation(teamLookup:string,identity:{incarnationId:string;leadSessionId:string}) {
  if(!isExecutionTeamLookup(teamLookup)||!/^[a-f0-9]{64}$/.test(identity.incarnationId)||!id(identity.leadSessionId)
    ||identity.leadSessionId===UNKNOWN_LEAD_SESSION)throw new ScopedTeamObservationChanged();
  const slug=sanitizeTeamName(teamLookup);
  const root=await realpath(teamsRootDir());
  const reader=new SnapshotReader(),dir=join(root,slug);
  if(!await reader.directory(dir))throw new ScopedTeamObservationChanged();
  const config=await reader.json(join(dir,"config.json"));
  if(!obj(config)||!id(config.name)||sanitizeTeamName(config.name)!==slug
    ||typeof config.createdAt!=="number"||!Number.isFinite(config.createdAt)
    ||(config.leadSessionId!==undefined&&!id(config.leadSessionId)))throw Error("Team evidence incomplete");
  if(teamLookup!==slug&&teamLookup!==config.name)throw new ScopedTeamObservationChanged();
  const rawPlan=await reader.json(join(dir,"plan.json"));
  if(!rawPlan)throw new ScopedTeamObservationChanged();
  const plan=parseTeamPlanRecord(rawPlan);
  let currentLead=config.leadSessionId;
  if(!currentLead||currentLead===UNKNOWN_LEAD_SESSION){
    const marker=await reader.json(join(dir,DESKTOP_LEAD_FILE));
    currentLead=obj(marker)&&id(marker.leadSessionId)?marker.leadSessionId:undefined;
  }
  if(currentLead!==identity.leadSessionId||plan.sessionId!==identity.leadSessionId||plan.teamName!==config.name
    ||plan.incarnationId!==identity.incarnationId||digest([config.name,config.leadSessionId??"",config.createdAt])!==identity.incarnationId)throw new ScopedTeamObservationChanged();
  return {reader,dir,rawName:config.name,plan,config};
}
