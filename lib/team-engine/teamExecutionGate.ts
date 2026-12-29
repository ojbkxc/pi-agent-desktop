/**
 * Cooperative team execution interlock. Reads the authoritative persisted
 * runtime record at the effect boundary; ordinary messages may be buffered
 * while stopped but must not wake a model. The lock and durable partial
 * pause close admissions before the runtime controller stops sessions.
 *
 * This is not an atomic cross-process reservation protocol: an already
 * admitted host call can still race a pause, which must reconcile the actual
 * live roster. It does not gate unrelated chats or external Pi processes.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename,dirname,join } from "node:path";
import { getTeamDir,sanitizeName } from "./teamHelpers";
import { isRuntimeRecord } from "./runtimeControlRecord";

type Kind="start"|"revive"|"wake"|"waiter"|"auto-prompt"|"auto-member";
type Target={name?:string;sessionId?:string};
type Permit={teamName:string;leadSessionId:string;incarnationId:string;revision:number;name:string;sessionId:string;active:boolean};
const resumeContext=new AsyncLocalStorage<Permit>();

/** A process-local, one-worker capability; scoped controller only. It cannot
 * authorize start, wake, other teams, or async work after the explicit call. */
export async function withTeamResumePermit<T>(value:Omit<Permit,"active">,run:()=>Promise<T>):Promise<T>{
  const permit={...value,active:true};
  try{return await resumeContext.run(permit,run);}
  finally{permit.active=false;}
}

export type TeamExecutionDecision={allowed:true}|{allowed:false;bufferable:boolean;reason:string};
const denied=(bufferable=false):TeamExecutionDecision=>({allowed:false,bufferable,reason:bufferable?"团队暂停或运行时操作待确认；仅保留消息，不启动会话。":"无法核对团队执行身份，未发出操作。"});
async function existsFile(path:string) {
  try{return await lstat(path);}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}
}
async function readObject(path:string):Promise<Record<string,unknown>|null>{
  const info=await existsFile(path);
  if(!info)return null;
  if(!info.isFile()||info.isSymbolicLink()||info.size>1024*1024)throw Error("Invalid runtime evidence");
  const parsed:unknown=JSON.parse(await readFile(path,"utf8"));
  if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw Error("Invalid runtime evidence");
  return parsed as Record<string,unknown>;
}
export async function teamExecutionDecision(teamName:string|undefined,kind:Kind,target:Target={},trustedDirectory?:string):Promise<TeamExecutionDecision>{
  if(typeof teamName!=="string"||!teamName.trim()||!sanitizeName(teamName))return denied();
  const dir=trustedDirectory??getTeamDir(teamName);
  if(basename(dir)!==sanitizeName(teamName))return denied();
  const path=join(dir,"runtime-control.json");
  try{
    const beforeDir=await existsFile(dir);
    if(!beforeDir?.isDirectory()||beforeDir.isSymbolicLink())return denied();
    const locked=!!await existsFile(path+".lock");
    const record=await readObject(path);
    const config=await readObject(join(dir,"config.json"));
    if(!config||config.name!==teamName||!Array.isArray(config.members))return denied();
    const storedLead=typeof config.leadSessionId==="string"?config.leadSessionId:"";
    const resolveLead=async()=>{
      if(storedLead&&storedLead!=="unknown-session")return storedLead;
      const {resolveTeamLeadSession}=await import("../agent-teams-swimlane-store");
      return resolveTeamLeadSession(teamName,{...process.env,PI_TEAM_DIR:dirname(dir)});
    };
    if(kind==="auto-prompt" && (!target.sessionId||await resolveLead()!==target.sessionId))return denied();
    // Reusable names are not membership evidence. At the actual revival or
    // wake boundary a concrete session must agree with the current roster
    // or current lifecycle (the latter is authoritative when present).
    if((kind==="revive"||kind==="wake"||kind==="auto-member")&&target.sessionId){
      if(!target.name)return denied();
      const matches=config.members.filter(item=>item && typeof item==="object" && (item as Record<string,unknown>).name===target.name) as Array<Record<string,unknown>>;
      if(matches.length>1)return denied();
      const life=await readObject(join(dir,"lifecycle.json"));
      const table=life?.members;
      if(life && (!table||typeof table!=="object"||Array.isArray(table)))return denied();
      const entry=table && typeof table==="object"?(table as Record<string,unknown>)[target.name]:undefined;
      const session=(entry&&typeof entry==="object")?(entry as Record<string,unknown>).sessionId:matches[0]?.sessionId;
      if(session!==target.sessionId && !(kind==="wake" && target.name==="team-lead" && await resolveLead()===target.sessionId))return denied();
      if(entry && (entry as Record<string,unknown>).name!==target.name)return denied();
    }
    const sameDirectory=async()=>{
      const now=await existsFile(dir);
      return !!now&&now.isDirectory()&&!now.isSymbolicLink()&&now.dev===beforeDir.dev&&now.ino===beforeDir.ino&&
        JSON.stringify(await readObject(join(dir,"config.json")))===JSON.stringify(config);
    };
    if(!record){
      // Sidecar absence is only evidence for a real current team, not a
      // stale registry handle or a deleted/recreated directory.
      if(!await sameDirectory())return denied();
      return locked||!!await readObject(path)||!!await existsFile(path+".lock")?denied(true):{allowed:true};
    }
    if(!isRuntimeRecord(record)||record.teamName!==teamName||await resolveLead()!==record.leadSessionId||
      (kind==="auto-prompt" && target.sessionId!==record.leadSessionId))return denied();
    const plan=await readObject(join(dir,"plan.json"));
    if(plan){
      if(plan.incarnationId!==record.incarnationId||(plan.sessionId!==record.leadSessionId&&plan.sessionId!=="unknown-session")||
        (typeof config.createdAt!=="number"||!Number.isFinite(config.createdAt))||
        createHash("sha256").update(JSON.stringify([config.name,storedLead,config.createdAt])).digest("hex")!==record.incarnationId)return denied();
    }else if(record.incarnationId!==sanitizeName(teamName)){
      return denied();
    }
    // Re-read control evidence across the other filesystem awaits.
    const latest=await readObject(path);
    const stillLocked=!!await existsFile(path+".lock");
    if(!await sameDirectory()||JSON.stringify(latest)!==JSON.stringify(record))return denied(true);
    const permit=resumeContext.getStore();
    if(kind==="revive"&&locked&&stillLocked&&permit?.active&&permit.teamName===teamName&&
      permit.leadSessionId===record.leadSessionId&&permit.incarnationId===record.incarnationId&&
      permit.revision===record.revision&&permit.name===target.name&&permit.sessionId===target.sessionId&&
      (record.status==="paused"||(record.status==="partial"&&record.resume?.epoch===record.epoch)))return {allowed:true};
    if(locked||stillLocked||record.status!=="running")return denied(true);
    return {allowed:true};
  }catch{return denied();}
}
export async function assertTeamExecutionAllowed(teamName:string,kind:Kind,target:Target={}){
  const result=await teamExecutionDecision(teamName,kind,target);
  if(!result.allowed)throw Error(result.reason);
}
