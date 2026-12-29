/** Classify a scheduled continuation from current disk evidence. Ordinary
 * means verified absence from the team inventory, not an omitted teamName.
 * Corrupt/ambiguous inventory fails closed. */
import { readdir, lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getTeamsDir } from "./constants";
import { sanitizeName } from "./teamHelpers";
import { teamExecutionDecision } from "./teamExecutionGate";
export type ScheduledSessionScope=
  |{kind:"ordinary"}
  |{kind:"unknown"}
  |{kind:"team";teamName:string;lead:boolean;memberName?:string};

async function readEvidence(path:string):Promise<Record<string,unknown>|null>{
  try{
    const stat=await lstat(path);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw Error("Invalid team evidence");
    const raw:unknown=JSON.parse(await readFile(path,"utf8"));
    if(!raw||typeof raw!=="object"||Array.isArray(raw))throw Error("Invalid team evidence");
    return raw as Record<string,unknown>;
  }catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}
}
export async function resolveScheduledSessionScope(sessionId:string):Promise<ScheduledSessionScope>{
  if(!sessionId||sessionId==="unknown-session")return {kind:"unknown"};
  const root=getTeamsDir();
  let entries;
  try{entries=await readdir(root,{withFileTypes:true});}
  catch(error){return (error as NodeJS.ErrnoException).code==="ENOENT"?{kind:"ordinary"}:{kind:"unknown"};}
  const matches:Extract<ScheduledSessionScope,{kind:"team"}>[]=[];
  try{
    for(const entry of entries) {
      if(entry.name.startsWith("."))continue;
      if(entry.isSymbolicLink())return {kind:"unknown"};
      if(!entry.isDirectory())continue;
      if(sanitizeName(entry.name)!==entry.name)return {kind:"unknown"};
      const dir=join(root,entry.name);
      const [config,life,plan,marker,runtime]=await Promise.all(["config.json","lifecycle.json","plan.json","desktop-lead.json","runtime-control.json"].map(file=>readEvidence(join(dir,file))));
      if(!config){if(life||plan||marker||runtime)return {kind:"unknown"};continue;}
      if(typeof config.name!=="string"||!config.name||sanitizeName(config.name)!==entry.name||!Array.isArray(config.members))return {kind:"unknown"};
      const members=config.members;
      const memberNames=new Set<string>();
      const knownSessionNames=new Set<string>();
      for(const item of members){
        if(!item||typeof item!=="object"||typeof item.name!=="string"||!item.name||memberNames.has(item.name))return {kind:"unknown"};
        memberNames.add(item.name);
        if(item.sessionId===sessionId)knownSessionNames.add(item.name);
      }
      const table=life?.members;
      if(life&&(!table||typeof table!=="object"||Array.isArray(table)))return {kind:"unknown"};
      for(const [name,item] of Object.entries(table??{})){
        if(!item||typeof item!=="object"||item.name!==name)return {kind:"unknown"};
        if(item.sessionId===sessionId)knownSessionNames.add(name);
      }
      const leads=new Set([config.leadSessionId,marker?.leadSessionId,plan?.sessionId,runtime?.leadSessionId].filter((value):value is string=>typeof value==="string"&&!!value&&value!=="unknown-session"));
      if(leads.size===0){
        const {resolveTeamLeadSession}=await import("../agent-teams-swimlane-store");
        const lead=await resolveTeamLeadSession(entry.name);
        if(lead)leads.add(lead);
      }
      if(leads.size>1)return {kind:"unknown"};
      if(leads.has(sessionId)){
        if([...knownSessionNames].some(name=>name!=="team-lead" && name!==members[0]?.name))return {kind:"unknown"};
        matches.push({kind:"team",teamName:config.name,lead:true});
      } else if(knownSessionNames.size===1){
        matches.push({kind:"team",teamName:config.name,lead:false,memberName:[...knownSessionNames][0]});
      } else if(knownSessionNames.size>1)return {kind:"unknown"};
    }
    return matches.length===1?matches[0]:matches.length===0?{kind:"ordinary"}:{kind:"unknown"};
  }catch{return {kind:"unknown"};}
}
export async function canContinueScheduledSession(sessionId:string,scope:ScheduledSessionScope):Promise<boolean>{
  const fresh=await resolveScheduledSessionScope(sessionId);
  if(scope.kind==="unknown"||JSON.stringify(scope)!==JSON.stringify(fresh))return false;
  if(scope.kind==="ordinary")return true;
  return (await teamExecutionDecision(scope.teamName,scope.lead?"auto-prompt":"auto-member",{sessionId,name:scope.memberName})).allowed;
}

export class ScheduledExecutionBlocked extends Error {
  constructor(){super("目标会话团队身份或运行时状态未确认，未投递");this.name="ScheduledExecutionBlocked";}
}
export async function withScheduledSessionEffect<T>(sessionId:string,scope:ScheduledSessionScope,effect:()=>Promise<T>|T):Promise<T>{
  const verify=async()=>{if(!await canContinueScheduledSession(sessionId,scope))throw new ScheduledExecutionBlocked();};
  if(scope.kind!=="team"){await verify();return effect();}
  const {withTeamExecutionReservation,TeamExecutionReservationClosed}=await import("./teamExecutionReservations");
  const {getTeamDir}=await import("./teamHelpers");
  try{return await withTeamExecutionReservation(getTeamDir(scope.teamName),verify,effect);}
  catch(error){if(error instanceof TeamExecutionReservationClosed)throw new ScheduledExecutionBlocked();throw error;}
}
