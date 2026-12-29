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
import { basename,join } from "node:path";
import { getTeamDir,sanitizeName } from "./teamHelpers";
import { isRuntimeRecord } from "./runtimeControlRecord";

type Kind="start"|"revive"|"wake"|"waiter"|"auto-prompt";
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
    const locked=!!await existsFile(path+".lock");
    const record=await readObject(path);
    if(!record){
      // Genuine sidecar absence retains compatibility for never-controlled
      // teams; a controller currently claiming the lock blocks effects.
      return locked||!!await readObject(path)||!!await existsFile(path+".lock")?denied(true):{allowed:true};
    }
    if(!isRuntimeRecord(record)||record.teamName!==teamName||
      (kind==="auto-prompt" && target.sessionId!==record.leadSessionId))return denied();
    const config=await readObject(join(dir,"config.json"));
    if(!config||config.name!==teamName||config.leadSessionId!==record.leadSessionId)return denied();
    const plan=await readObject(join(dir,"plan.json"));
    if(plan){
      if(plan.incarnationId!==record.incarnationId||plan.sessionId!==record.leadSessionId||
        (typeof config.createdAt!=="number"||!Number.isFinite(config.createdAt))||
        createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex")!==record.incarnationId)return denied();
    }else if(record.incarnationId!==sanitizeName(teamName)){
      return denied();
    }
    // Re-read control evidence across the other filesystem awaits.
    const latest=await readObject(path);
    const stillLocked=!!await existsFile(path+".lock");
    if(JSON.stringify(latest)!==JSON.stringify(record))return denied(true);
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
