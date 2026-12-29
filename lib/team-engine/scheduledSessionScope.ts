/** Classify a scheduled continuation from current disk evidence. Ordinary
 * means verified absence from the team inventory, not an omitted teamName.
 * Corrupt/ambiguous inventory fails closed. */
import { readdir, lstat, readFile } from "node:fs/promises";
import { lstatSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { getTeamsDir } from "./constants";
import { sanitizeName } from "./teamHelpers";
import { teamExecutionDecision } from "./teamExecutionGate";
import { isRuntimeRecord } from "./runtimeControlRecord";
import { ScheduledExecutionBlocked } from "./scheduledPromptGuard";
export { ScheduledExecutionBlocked } from "./scheduledPromptGuard";
export type ScheduledSessionScope=
  |{kind:"ordinary"}
  |{kind:"unknown"}
  |{kind:"team";teamName:string;lead:boolean;memberName?:string;memberId?:string;memberGeneration:number|null;
    sessionId:string;leadSessionId:string;incarnationId:string;directoryIdentity:string;
    planId:string|null;planIncarnationId:string|null;planRevision:number|null;
    runtimeRevision:number|null;runtimeEpoch:number|null;runtimeIncarnationId:string|null};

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
      const directory=await lstat(dir);
      if(!directory.isDirectory()||directory.isSymbolicLink())return {kind:"unknown"};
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
      // An unresolved team lead is not proof of ordinary-chat ownership.
      // A missing marker on a legacy/unbound team must be repaired before
      // unattended execution, rather than treating its real lead as ordinary.
      if(leads.size!==1||knownSessionNames.size>1)return {kind:"unknown"};
      const leadSessionId=[...leads][0],isLead=leadSessionId===sessionId;
      if(!isLead&&knownSessionNames.size===0)continue;
      if(typeof config.createdAt!=="number"||!Number.isFinite(config.createdAt)||
        (config.leadSessionId!==undefined&&typeof config.leadSessionId!=="string")||
        (runtime&&!isRuntimeRecord(runtime)))return {kind:"unknown"};
      const incarnationId=createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId??"",config.createdAt])).digest("hex");
      const control=isRuntimeRecord(runtime)?runtime:null;
      if(typeof plan?.incarnationId==="string" && plan.incarnationId!==incarnationId)return {kind:"unknown"};
      if(control&&(control.teamName!==config.name||control.leadSessionId!==leadSessionId||
        (control.incarnationId!==incarnationId&&(plan!==null||control.incarnationId!==entry.name))))return {kind:"unknown"};
      const currentDir=await lstat(dir);
      if(!currentDir.isDirectory()||currentDir.isSymbolicLink()||currentDir.dev!==directory.dev||currentDir.ino!==directory.ino||
        JSON.stringify(await readEvidence(join(dir,"config.json")))!==JSON.stringify(config))return {kind:"unknown"};
      const base={kind:"team" as const,teamName:config.name,sessionId,leadSessionId,incarnationId,
        directoryIdentity:`${directory.dev}:${directory.ino}`,
        planId:typeof plan?.planId==="string"?plan.planId:null,
        planIncarnationId:typeof plan?.incarnationId==="string"?plan.incarnationId:null,
        planRevision:typeof plan?.revision==="number"&&Number.isSafeInteger(plan.revision)?plan.revision:null,
        runtimeRevision:control?.revision??null,runtimeEpoch:control?.epoch??null,runtimeIncarnationId:control?.incarnationId??null};
      if(isLead){
        if([...knownSessionNames].some(name=>name!=="team-lead" && name!==members[0]?.name))return {kind:"unknown"};
        matches.push({...base,lead:true,memberGeneration:null});
      }else{
        const memberName=[...knownSessionNames][0];
        const known=members.find(item=>item.name===memberName);
        const proposed=Array.isArray(plan?.members)?plan.members.filter(item=>item&&typeof item==="object"&&item.name===memberName):[];
        if(proposed.length>1)return {kind:"unknown"};
        const memberId=typeof known?.agentId==="string"&&known.agentId?known.agentId:typeof proposed[0]?.id==="string"?proposed[0].id:"";
        const row=table&&typeof table==="object"?(table as Record<string,unknown>)[memberName] as Record<string,unknown>|undefined:undefined;
        if(!memberId || (row&&(row.sessionId!==sessionId||typeof row.generation!=="number"||!Number.isSafeInteger(row.generation)||row.generation<0)) ||
          (!row&&known?.sessionId!==sessionId))return {kind:"unknown"};
        matches.push({...base,lead:false,memberName,memberId,memberGeneration:row?Number(row.generation):null});
      }
    }
    return matches.length===1?matches[0]:matches.length===0?{kind:"ordinary"}:{kind:"unknown"};
  }catch{return {kind:"unknown"};}
}
export async function canContinueScheduledSession(sessionId:string,scope:ScheduledSessionScope):Promise<boolean>{
  const fresh=await resolveScheduledSessionScope(sessionId);
  if(scope.kind==="unknown"||JSON.stringify(scope)!==JSON.stringify(fresh))return false;
  if(scope.kind==="ordinary")return true;
  return (await teamExecutionDecision(scope.teamName,scope.lead?"auto-prompt":"auto-member",{sessionId,name:scope.memberName},undefined,scope)).allowed;
}

/** Late synchronous fence for an already verified team scope. The complete
 * inventory/ordinary classification must still run asynchronously before the
 * SDK call. This prevents a revoked team/epoch from passing its start ack. */
export function assertScheduledTeamFence(scope:ScheduledSessionScope):void{
  if(scope.kind==="unknown")throw new ScheduledExecutionBlocked();
  if(scope.kind==="ordinary")return;
  try{
    const dir=join(getTeamsDir(),sanitizeName(scope.teamName));
    const directory=lstatSync(dir);
    if(!directory.isDirectory()||directory.isSymbolicLink()||`${directory.dev}:${directory.ino}`!==scope.directoryIdentity)throw new ScheduledExecutionBlocked();
    const read=(name:string):Record<string,unknown>|null=>{
      const path=join(dir,name);
      try{
        const stat=lstatSync(path);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw new ScheduledExecutionBlocked();
        const object:unknown=JSON.parse(readFileSync(path,"utf8"));
        if(!object||typeof object!=="object"||Array.isArray(object))throw new ScheduledExecutionBlocked();
        return object as Record<string,unknown>;
      }catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}
    };
    const config=read("config.json"),plan=read("plan.json"),runtime=read("runtime-control.json"),marker=read("desktop-lead.json"),life=read("lifecycle.json");
    if(!config||config.name!==scope.teamName||!Array.isArray(config.members)||
      createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId??"",config.createdAt])).digest("hex")!==scope.incarnationId)throw new ScheduledExecutionBlocked();
    try{lstatSync(join(dir,"runtime-control.json.lock"));throw new ScheduledExecutionBlocked();}
    catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
    const str=(value:unknown)=>typeof value==="string"?value:null;
    const rev=(value:unknown)=>typeof value==="number"&&Number.isSafeInteger(value)?value:null;
    if(str(plan?.planId)!==scope.planId||str(plan?.incarnationId)!==scope.planIncarnationId||rev(plan?.revision)!==scope.planRevision||
      (runtime!==null&&(!isRuntimeRecord(runtime)||runtime.status!=="running")))throw new ScheduledExecutionBlocked();
    const control=isRuntimeRecord(runtime)?runtime:null;
    if((control?.revision??null)!==scope.runtimeRevision||(control?.epoch??null)!==scope.runtimeEpoch||
      (control?.incarnationId??null)!==scope.runtimeIncarnationId)throw new ScheduledExecutionBlocked();
    const leads=new Set([config.leadSessionId,marker?.leadSessionId,plan?.sessionId,control?.leadSessionId]
      .filter((v):v is string=>typeof v==="string"&&!!v&&v!=="unknown-session"));
    // A fallback-only legacy lead cannot be proven in a synchronous ack;
    // retain the async gate but fail closed rather than substitute identity.
    if(leads.size!==1||!leads.has(scope.leadSessionId))throw new ScheduledExecutionBlocked();
    const members=config.members;
    const table=life?.members;
    if(life&&(!table||typeof table!=="object"||Array.isArray(table)))throw new ScheduledExecutionBlocked();
    if(scope.lead){
      if(scope.sessionId!==scope.leadSessionId)throw new ScheduledExecutionBlocked();
    }else{
      if(!scope.memberName||scope.sessionId===scope.leadSessionId)throw new ScheduledExecutionBlocked();
      const found=members.filter(item=>item&&typeof item==="object"&&item.name===scope.memberName);
      const planned=Array.isArray(plan?.members)?plan.members.filter(item=>item&&typeof item==="object"&&item.name===scope.memberName):[];
      if(found.length>1||planned.length>1)throw new ScheduledExecutionBlocked();
      const member=found[0],id=typeof member?.agentId==="string"&&member.agentId?member.agentId:planned[0]?.id;
      const row=table&&typeof table==="object"?(table as Record<string,unknown>)[scope.memberName] as Record<string,unknown>|undefined:undefined;
      if(id!==scope.memberId||(row?row.name!==scope.memberName||row.sessionId!==scope.sessionId||rev(row.generation)!==scope.memberGeneration:member?.sessionId!==scope.sessionId||scope.memberGeneration!==null))throw new ScheduledExecutionBlocked();
    }
    const end=lstatSync(dir);
    if(!end.isDirectory()||end.isSymbolicLink()||end.dev!==directory.dev||end.ino!==directory.ino)throw new ScheduledExecutionBlocked();
  }catch{throw new ScheduledExecutionBlocked();}
}

export async function withScheduledSessionEffect<T>(sessionId:string,scope:ScheduledSessionScope,effect:()=>Promise<T>|T):Promise<T>{
  const verify=async()=>{if(!await canContinueScheduledSession(sessionId,scope))throw new ScheduledExecutionBlocked();};
  if(scope.kind!=="team"){await verify();return effect();}
  const {withTeamExecutionReservation,TeamExecutionReservationClosed}=await import("./teamExecutionReservations");
  const {getTeamDir}=await import("./teamHelpers");
  try{return await withTeamExecutionReservation(getTeamDir(scope.teamName),verify,effect);}
  catch(error){if(error instanceof TeamExecutionReservationClosed)throw new ScheduledExecutionBlocked();throw error;}
}
