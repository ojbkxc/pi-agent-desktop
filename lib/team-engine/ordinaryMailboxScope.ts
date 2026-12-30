/** Local, app-owned ordinary mailbox admission evidence. No global roster
 * scan, SDK session calls or mutation. A delayed send is bound to the team
 * directory, config incarnation and runtime epoch originally observed. */
import {lstat,open} from "node:fs/promises";
import {constants} from "node:fs";
import {basename,join} from "node:path";
import {getTeamDir,sanitizePathComponent} from "./teamHelpers";
import {isRuntimeRecord} from "./runtimeControlRecord";
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const fingerprint=(s:{dev:bigint;ino:bigint;size:bigint;mtimeNs:bigint;ctimeNs:bigint})=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(":");
async function metadata(dir:string,name:string){
  const path=join(dir,name);
  let before;
  try{before=await lstat(path,{bigint:true});}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}
  // Only the initial ENOENT is genuine absence. Disappearance while reading
  // is a changed observation, never an uninitialized runtime.
  // POSIX lookup/getattr may observe the old regular inode after an
  // atomic sibling rename unlinks it (nlink=0). Never read that inode;
  // classify it as interrupted observation so exact completion readback
  // may revalidate the current pathname. Hardlinks remain invalid.
  if(before.isFile()&&!before.isSymbolicLink()&&before.nlink===BigInt(0))throw Error("Team metadata changed");
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==BigInt(1)||before.size>BigInt(1024*1024))throw Error("Invalid team metadata");
  const handle=await open(path,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
  try{
    const opened=await handle.stat({bigint:true});
    if(!opened.isFile()||opened.nlink!==BigInt(1)||fingerprint(opened)!==fingerprint(before))throw Error("Team metadata changed");
    const bytes=Buffer.alloc(Number(opened.size));
    let offset=0;
    while(offset<bytes.length){
      const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead)throw Error("Team metadata truncated");
      offset+=bytesRead;
    }
    const parsed:unknown=JSON.parse(bytes.toString("utf8"));
    if(!object(parsed)||fingerprint(await handle.stat({bigint:true}))!==fingerprint(opened)||
      fingerprint(await lstat(path,{bigint:true}))!==fingerprint(before))throw Error("Team metadata changed");
    return parsed;
  }finally{await handle.close();}
}
async function directoryIdentity(dir:string){
  const stat=await lstat(dir,{bigint:true});
  if(!stat.isDirectory()||stat.isSymbolicLink())throw Error("Invalid team directory");
  return `${stat.dev}:${stat.ino}`;
}
function configIdentity(config:Record<string,unknown>|null,team:string){
  if(!config||config.name!==team||!Array.isArray(config.members)
    ||(config.createdAt!==undefined&&(typeof config.createdAt!=="number"||!Number.isFinite(config.createdAt)))
    ||(config.leadSessionId!==undefined&&typeof config.leadSessionId!=="string"))throw Error("Invalid team config identity");
  return JSON.stringify([team,config.createdAt??null,config.leadSessionId??null]);
}
async function runtimeIdentity(dir:string){
  const raw=await metadata(dir,"runtime-control.json");
  if(raw===null)return "uninitialized";
  if(!isRuntimeRecord(raw))throw Error("Invalid team runtime identity");
  return JSON.stringify([raw.teamName,raw.incarnationId,raw.leadSessionId,raw.revision,raw.epoch,raw.status]);
}
async function memberIdentity(dir:string,config:Record<string,unknown>,name:string){
  const roster=config.members as unknown[];
  const plan=await metadata(dir,"plan.json");
  const proposed=Array.isArray(plan?.members)?plan.members:[];
  const mailboxName=sanitizePathComponent(name);
  if(!mailboxName)throw Error("Invalid mailbox recipient path");
  // The legacy mailbox filename sanitizer is not injective for Unicode or
  // punctuation. Different current names must never share a wakeable inbox.
  for(const row of [...roster,...proposed]){
    if(object(row)&&typeof row.name==="string"&&row.name!==name&&sanitizePathComponent(row.name)===mailboxName)
      throw Error("Ambiguous mailbox recipient path");
  }
  const found=roster.filter(row=>object(row)&&row.name===name);
  if(found.length>1)throw Error("Ambiguous member identity");
  const row=found[0];
  if(object(row)){
    // Original older roster members may lack agentId/joinedAt; concrete
    // lifecycle/session proof still required at the host boundary.
    return JSON.stringify(["config",row.name,row.agentId??null,row.joinedAt??null]);
  }
  const planned=proposed.filter(row=>object(row)&&row.name===name);
  if(planned.length>1)throw Error("Ambiguous planned member identity");
  return object(planned[0])?JSON.stringify(["plan",plan?.planId??null,plan?.createdAt??null,planned[0].id??null,name])
    :JSON.stringify(["unbound",name]);
}
export interface MailboxDirectoryScope{
  team:string;dir:string;directoryIdentity:string;configIdentity:string;runtimeIdentity:string;
}
export interface OrdinaryMailboxScope extends MailboxDirectoryScope{recipient:string;memberIdentity:string}
export async function captureMailboxDirectoryScope(team:string, options:{observeRuntime?:boolean}={}):Promise<MailboxDirectoryScope>{
  const dir=getTeamDir(team);
  // Don't let the ordinary mailbox writer follow a different raw-name
  // sanitizer from the directory whose runtime/identity we just verified.
  if(basename(dir)!==sanitizePathComponent(team))throw Error("Team mailbox path differs from verified directory");
  const directory=await directoryIdentity(dir);
  const config=configIdentity(await metadata(dir,"config.json"),team);
  const runtime=options.observeRuntime===false?"not-observed":await runtimeIdentity(dir);
  if(await directoryIdentity(dir)!==directory)throw Error("Team mailbox directory changed");
  return {team,dir,directoryIdentity:directory,configIdentity:config,runtimeIdentity:runtime};
}
export async function verifyMailboxDirectoryScope(scope:MailboxDirectoryScope,requireRuntime:boolean){
  if(await directoryIdentity(scope.dir)!==scope.directoryIdentity)throw Error("Team mailbox directory changed");
  const config=await metadata(scope.dir,"config.json");
  if(configIdentity(config,scope.team)!==scope.configIdentity)throw Error("Team mailbox incarnation changed");
  if(requireRuntime&&await runtimeIdentity(scope.dir)!==scope.runtimeIdentity)throw Error("Team mailbox runtime epoch changed");
  if(await directoryIdentity(scope.dir)!==scope.directoryIdentity)throw Error("Team mailbox directory changed");
  return config!;
}
export async function captureOrdinaryMailboxScope(scope:MailboxDirectoryScope,recipient:string):Promise<OrdinaryMailboxScope>{
  const config=await verifyMailboxDirectoryScope(scope,false);
  return {...scope,recipient,memberIdentity:await memberIdentity(scope.dir,config,recipient)};
}
export async function verifyOrdinaryMailboxScope(scope:OrdinaryMailboxScope,requireRuntime:boolean){
  const config=await verifyMailboxDirectoryScope(scope,requireRuntime);
  if(await memberIdentity(scope.dir,config,scope.recipient)!==scope.memberIdentity)throw Error("Team mailbox recipient changed");
  if(await directoryIdentity(scope.dir)!==scope.directoryIdentity)throw Error("Team mailbox directory changed");
}

/** Only independently recorded lead identities can authorize a review.
 * Unlike read-only team discovery, do not guess from a member session's
 * ancestry (which may include retired or ambiguous sessions). */
export async function readScopedReviewerSession(scope:MailboxDirectoryScope):Promise<string|null>{
  const config=await verifyMailboxDirectoryScope(scope,false);
  const recorded=config.leadSessionId;
  if(typeof recorded==="string"&&recorded.length>0&&recorded!=="unknown-session")return recorded;
  const marker=await metadata(scope.dir,"desktop-lead.json");
  const lead=marker?.leadSessionId;
  await verifyMailboxDirectoryScope(scope,false);
  return typeof lead==="string"&&lead.trim()&&lead!=="unknown-session"&&lead.trim()===lead?lead:null;
}

/** Read only the current member's durable registration through the bounded
 * nofollow metadata reader. No session content or inferred history. */
export async function readScopedPersistedMember(scope:OrdinaryMailboxScope):Promise<Record<string,unknown>|null>{
  await verifyOrdinaryMailboxScope(scope,false);
  const lifecycle=await metadata(scope.dir,"lifecycle.json");
  const members=lifecycle?.members;
  const entry=object(members)?members[scope.recipient]:undefined;
  await verifyOrdinaryMailboxScope(scope,false);
  return object(entry)&&entry.name===scope.recipient?entry:null;
}

/** Bounded durable lifecycle snapshot for completion writers that persist the
 * entire roster, not just one member. Never infer missing state from cache. */
export async function readScopedPersistedLifecycle(scope:MailboxDirectoryScope):Promise<Record<string,unknown>|null>{
  await verifyMailboxDirectoryScope(scope,false);
  const lifecycle=await metadata(scope.dir,"lifecycle.json");
  await verifyMailboxDirectoryScope(scope,false);
  if(lifecycle===null)return null;
  if(!object(lifecycle.members)||(lifecycle.version!==undefined&&lifecycle.version!==1))throw Error("Invalid lifecycle snapshot");
  return lifecycle.members;
}

/** Destructive controls must not mistake an unconfirmed host admission for
 * an inactive worker. Raw own properties matter even on malformed/hidden
 * rows: projection and lifecycle normalization can discard this evidence.
 * This is a bounded observation, not a cross-process transaction. */
export async function assertNoUnresolvedTeamMemberEffects(scope:MailboxDirectoryScope):Promise<void>{
  const config=await verifyMailboxDirectoryScope(scope,false);
  const lifecycle=await readScopedPersistedLifecycle(scope);
  const current=await verifyMailboxDirectoryScope(scope,false);
  const pending=(record:unknown,key:string)=>object(record)&&Object.hasOwn(record,key);
  if([config,current].some(row=>(row.members as unknown[]).some(member=>pending(member,"scopedStartIntent")))||
    Object.values(lifecycle??{}).some(member=>pending(member,"scopedReviveIntent")||pending(member,"scopedReviveIntentInvalid")))
    throw Error("成员启动或复活结果尚未确认，请先人工核对；未继续停止或删除团队。");
}
