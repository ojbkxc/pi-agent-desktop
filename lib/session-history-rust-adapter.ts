/** Opt-in independent-development read bridge. No live model/SDK execution,
 * arbitrary caller path or executable, raw message payload in subprocess,
 * production route enablement, or fallback from an unverified native reply. */
import {spawn,type ChildProcess} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {constants,type BigIntStats} from "node:fs";
import {lstat,open,realpath,type FileHandle} from "node:fs/promises";
import {join,relative,resolve,sep} from "node:path";
import type {SessionEntry,SessionContext} from "./types";
import {asSessionHistoryEntries,getSessionSettings,sliceActiveBranch,renderSessionHistoryPage,type BuildSessionContextOptions,type SessionHistorySource} from "./session-history-projection";

const MAX_SOURCE=16*1024*1024,MAX_INPUT=4*1024*1024,MAX_OUTPUT=2*1024*1024,MAX_ENTRIES=16384;
const TIMEOUT=10000,REAP_GRACE=3000;
const BUILD_SEGMENTS=["src-tauri","crates","session-history","target","debug"] as const;
type Code="disabled"|"invalid_request"|"pinned_snapshot_required"|"snapshot_changed"|"source_unavailable"|"source_unsupported"|"source_changed"|"source_invalid"|"source_too_large"|"artifact_unavailable"|"invalid_reply"|"native_rejected"|"cancelled"|"timeout"|"child_unavailable";
export class RustHistoryError extends Error {
  constructor(readonly code:Code){super(code);this.name="RustHistoryError";}
}
function deny(code:Code):never{throw new RustHistoryError(code);}
function hash(text:string|Buffer){return createHash("sha256").update(text).digest("hex");}
function hex(value:unknown):value is string{return typeof value==="string"&&/^[0-9a-f]{64}$/u.test(value);}
function text(value:unknown):value is string{return typeof value==="string"&&value.length>0;}
function record(raw:unknown):Record<string,unknown>{
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return deny("invalid_reply");
  return raw as Record<string,unknown>;
}
function exact(raw:unknown,keys:readonly string[]):Record<string,unknown>{
  const r=record(raw);
  if(Object.keys(r).length!==keys.length||keys.some(key=>!Object.hasOwn(r,key)))return deny("invalid_reply");
  return r;
}
function cancelled(signal?:AbortSignal){if(signal?.aborted)deny("cancelled");}
function same(a:BigIntStats,b:BigIntStats){return a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.mode===b.mode;}
function ownerDirectory(s:BigIntStats){return s.isDirectory()&&s.uid===BigInt(process.getuid!())&&(s.mode&BigInt(0o022))===BigInt(0);}
function ownerFile(s:BigIntStats){return s.isFile()&&s.nlink===BigInt(1)&&s.uid===BigInt(process.getuid!())&&(s.mode&BigInt(0o022))===BigInt(0);}
function privateRoot():string|null{
  const root=process.env.PI_INDEPENDENT_DATA_ROOT;
  if(!root||resolve(root)!==root||process.env.PI_AGENT_HOME!==join(root,"home")||
    process.env.PI_CODING_AGENT_DIR!==join(root,"home",".pi","agent"))return null;
  return root;
}
function rustRuntimeAllowed():boolean{
  return process.platform==="linux"&&(process.env.NODE_ENV==="development"||process.env.NODE_ENV==="test")
    &&process.env.PI_AGENT_INDEPENDENT_DEV==="1"&&process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV==="1"
    &&process.env.PI_INDEPENDENT_RUST_SESSION_HISTORY==="1"&&process.env.PI_WEB_DESKTOP_BUILD!=="1"
    &&privateRoot()!==null;
}
export function rustHistoryAllowed(url:URL):boolean{return rustRuntimeAllowed()&&url.origin==="http://127.0.0.1:30142";}
export type PersistedHistory=SessionHistorySource&{entries:readonly SessionEntry[];cwd:string;sourceSha256:string};
/** Strict read-only compact v3 JSONL of an already authorized resolver path.
 * No Pi manager/cache/migration; live and legacy opt-in deliberately refused.
 * Path cannot originate in renderer query. Retain exact captured source and
 * never read more than the bounded file; reject change while capturing. */
export async function readPersistedRustHistory(path:string,id:string,signal?:AbortSignal):Promise<PersistedHistory>{
  cancelled(signal);
  if(!rustRuntimeAllowed())deny("disabled");
  const root=privateRoot();if(!root)return deny("disabled");
  let handle:FileHandle|undefined;
  try{
    const sessions=join(root,"home",".pi","agent","sessions");
    // Check every independent root descendant (no symlink or writable parent).
    for(const p of [root,join(root,"home"),join(root,"home",".pi"),join(root,"home",".pi","agent"),sessions]){
      if(!ownerDirectory(await lstat(p,{bigint:true})))deny("source_unavailable");
    }
    if(await realpath(sessions)!==sessions)deny("source_unavailable");
    const resolved=resolve(path),rel=relative(sessions,resolved);
    if(!rel||rel.startsWith(".."+sep)||rel===".."||resolve(sessions,rel)!==resolved)deny("source_unavailable");
    if(await realpath(resolved)!==resolved)deny("source_unavailable");
    for(let dir=sessions,i=0,parts=rel.split(sep);i<parts.length-1;i++){
      dir=join(dir,parts[i]);if(!ownerDirectory(await lstat(dir,{bigint:true})))deny("source_unavailable");
    }
    const before=await lstat(resolved,{bigint:true});
    if(!ownerFile(before))deny("source_unavailable");
    if(before.size>BigInt(MAX_SOURCE))deny("source_too_large");
    handle=await open(resolved,constants.O_RDONLY|constants.O_NOFOLLOW);
    if(!same(before,await handle.stat({bigint:true})))deny("source_changed");
    const bytes=Buffer.alloc(Number(before.size));
    for(let pos=0;pos<bytes.length;){
      cancelled(signal);const {bytesRead}=await handle.read(bytes,pos,Math.min(1024*1024,bytes.length-pos),pos);
      if(!bytesRead)deny("source_changed");pos+=bytesRead;
    }
    if(!same(before,await handle.stat({bigint:true}))||!same(before,await lstat(resolved,{bigint:true})))deny("source_changed");
    cancelled(signal);
    const sourceSha256=hash(bytes),raw=new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
    if(!raw.endsWith("\n"))deny("source_invalid");
    const lines=raw.slice(0,-1).split("\n");
    if(lines.length>MAX_ENTRIES+1)deny("source_too_large");
    const parsed=lines.map(line=>{
      if(!line)deny("source_invalid");
      const value=JSON.parse(line);
      // SDK v3 writers emit compact JSON.stringify lines; refuse duplicate
      // keys, lossy numerics/alternate escapes, torn or malformed lines.
      if(JSON.stringify(value)!==line||!value||typeof value!=="object"||Array.isArray(value))deny("source_invalid");
      // Rust receives only hashes/metadata, so enforce unsafe integer refusal
      // on the original decoded source before hashing or display formatting.
      const stack:unknown[]=[value];
      while(stack.length){const item=stack.pop();
        if(typeof item==="number"&&Number.isInteger(item)&&!Number.isSafeInteger(item))deny("source_invalid");
        if(item&&typeof item==="object")for(const child of Object.values(item))stack.push(child);
      }
      return value;
    });
    const header=parsed.shift();
    if(header?.type!=="session"||header.id!==id)deny("source_unavailable");
    if(header.version!==3||typeof header.cwd!=="string")deny("source_unsupported");
    const entries=asSessionHistoryEntries(parsed);
    return {entries,cwd:header.cwd,sourceSha256,getEntries:()=>entries,getSessionId:()=>id,
      getLeafId:()=>entries.at(-1)?.id??null,getSessionName:()=>undefined};
  }catch(error){if(error instanceof RustHistoryError)throw error;return deny("source_invalid");}
  finally{await handle?.close();}
}
// Only branch/settings primitives and source hashes enter native stdin.
// Tokens are opaque within the immutable captured source and preserve IDs,
// dangling parents, known roles/metadata selectors; no path/content/detail
// strings or original provider/model names are passed to the child.
type Lens=Record<string,unknown>&{id:string;parentId:string|null};
function canonical(value:unknown):string{
  if(value===null||typeof value!=="object")return JSON.stringify(value);
  if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
  const r=value as Record<string,unknown>;
  return "{"+Object.keys(r).sort().map(k=>JSON.stringify(k)+":"+canonical(r[k])).join(",")+"}";
}
export function buildRustHistoryLens(source:PersistedHistory){
  const byId=new Map(source.entries.map((e,i)=>[e.id,"e"+i]));
  const tokens=new Map<string,string>();
  const token=(v:unknown)=>{
    if(typeof v!=="string")deny("source_invalid");
    const t="v-"+hash(v);tokens.set(t,v);return t;
  };
  const lens:Lens[]=source.entries.map((entry,i)=>{
    const e=entry as unknown as Record<string,unknown>;
    if(!text(e.type)||!text(e.id)||!(e.parentId===null||text(e.parentId))||!text(e.timestamp))deny("source_invalid");
    const type=["message","model_change","thinking_level_change","compaction","branch_summary","custom_message"].includes(e.type)?e.type:"opaque";
    const v:Lens={type,id:"e"+i,parentId:e.parentId===null?null:byId.get(e.parentId)??"gap-"+hash(e.parentId),
      timestamp:"recorded",sourceSha256:hash(JSON.stringify(entry))};
    if(type==="message"){
      const m=record(e.message);
      if(!text(m.role)||!Object.hasOwn(m,"content"))deny("source_invalid");
      v.message={role:["user","assistant","system"].includes(m.role)?m.role:"opaque",content:"",
        ...(typeof m.provider==="string"&&typeof m.model==="string"&&m.role==="assistant"?{provider:token(m.provider),model:token(m.model)}:{})};
    }else if(type==="model_change"){v.provider=token(e.provider);v.modelId=token(e.modelId);}
    else if(type==="thinking_level_change"){v.thinkingLevel=token(e.thinkingLevel);}
    else if(type==="compaction"||type==="branch_summary"){
      if(typeof e.summary!=="string")deny("source_invalid");v.summary=e.summary?"present":"";
    }else if(type==="custom_message"){
      if(!text(e.customType)||typeof e.display!=="boolean"||!Object.hasOwn(e,"content"))deny("source_invalid");
      v.customType=e.customType==="pi-web:subagent-notification"?e.customType:"opaque";v.display=e.display;v.content="";
    }
    return v;
  });
  // Include the entire immutable source-byte digest in all nonempty lens
  // records, binding header/opaque/whitespace changes and inactive branches.
  if(lens.length)lens[0].sourceFileSha256=source.sourceSha256;
  const sessionToken="s-"+hash(source.getSessionId()+"\0"+source.sourceSha256);
  const snapshotSha256=hash("pi-independent-history-v1\0"+canonical([sessionToken,lens]));
  return {lens,byId,tokens,sessionToken,snapshotSha256};
}
async function fixedArtifact(signal?:AbortSignal):Promise<FileHandle>{
  let handle:FileHandle|undefined;
  try{
    cancelled(signal);
    // Next dev's trusted launch cwd (not a bundled module URL, request,
    // environment target override, PATH or install search).
    const root=resolve(process.cwd());
    if(await realpath(root)!==root||!ownerDirectory(await lstat(root,{bigint:true})))deny("artifact_unavailable");
    let dir=root;
    for(const seg of BUILD_SEGMENTS){dir=join(dir,seg);if(!ownerDirectory(await lstat(dir,{bigint:true})))deny("artifact_unavailable");}
    const path=join(dir,"session-history"),stampPath=path+".sha256";
    const before=await lstat(path,{bigint:true}),stampBefore=await lstat(stampPath,{bigint:true});
    if(!ownerFile(before)||!ownerFile(stampBefore)||before.size<BigInt(4)||before.size>BigInt(64*1024*1024)||(before.mode&BigInt(0o100))===BigInt(0)||stampBefore.size!==BigInt(65))deny("artifact_unavailable");
    const stamp=await open(stampPath,constants.O_RDONLY|constants.O_NOFOLLOW);
    let digest:string;
    try{
      if(!same(stampBefore,await stamp.stat({bigint:true})))deny("artifact_unavailable");
      const raw=Buffer.alloc(66),{bytesRead}=await stamp.read(raw,0,66,0);
      const line=raw.subarray(0,bytesRead).toString("ascii");
      if(bytesRead!==65||!/^[0-9a-f]{64}\n$/u.test(line)||!same(stampBefore,await stamp.stat({bigint:true})))deny("artifact_unavailable");
      digest=line.slice(0,-1);
    }finally{await stamp.close();}
    handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    if(!same(before,await handle.stat({bigint:true})))deny("artifact_unavailable");
    const sha=createHash("sha256"),buf=Buffer.alloc(1024*1024);
    for(let pos=0;pos<Number(before.size);){
      cancelled(signal);const {bytesRead}=await handle.read(buf,0,Math.min(buf.length,Number(before.size)-pos),pos);
      if(!bytesRead||(pos===0&&!buf.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46]))))deny("artifact_unavailable");
      sha.update(buf.subarray(0,bytesRead));pos+=bytesRead;
    }
    if(sha.digest("hex")!==digest||!same(before,await handle.stat({bigint:true})))deny("artifact_unavailable");
    return handle;
  }catch(error){await handle?.close();if(error instanceof RustHistoryError)throw error;return deny("artifact_unavailable");}
}
// Single bounded request, fixed inherited pinned executable fd. Never log
// stderr, inherit environment, pass shell args, or retry/fallback. Child
// exit/close is required before reading successful evidence.
async function invoke(input:Buffer,signal?:AbortSignal):Promise<unknown>{
  if(input.length>MAX_INPUT)deny("source_too_large");
  const handle=await fixedArtifact(signal);
  try{
    cancelled(signal);
    const child:ChildProcess=spawn("/proc/self/fd/3",["--history-page-v1"],{cwd:"/",env:{LANG:"C",LC_ALL:"C",NODE_ENV:"development"},stdio:["pipe","pipe","pipe",handle.fd]});
    return await new Promise((resolveReply,reject)=>{
      let failure:Code|null=null,total=0,stderr=0,finished=false,reapTimer:ReturnType<typeof setTimeout>|undefined;
      const chunks:Buffer[]=[];
      const finish=(error?:Code,value?:unknown)=>{
        if(finished)return;finished=true;clearTimeout(timer);clearTimeout(reapTimer);signal?.removeEventListener("abort",abort);
        if(error)reject(new RustHistoryError(error));else resolveReply(value);
      };
      const fail=(code:Code)=>{
        if(failure)return;failure=code;child.stdin?.destroy();try{child.kill("SIGKILL");}catch{/* bounded wait */ }
        reapTimer=setTimeout(()=>finish(code),REAP_GRACE);
      };
      const abort=()=>fail("cancelled"),timer=setTimeout(()=>fail("timeout"),TIMEOUT);
      signal?.addEventListener("abort",abort,{once:true});
      child.on("error",()=>fail("child_unavailable"));
      child.stdin?.on("error",()=>fail("child_unavailable"));
      child.stdout?.on("data",(b:Buffer)=>{total+=b.length;if(total>MAX_OUTPUT+1)fail("invalid_reply");else if(!failure)chunks.push(b);});
      child.stderr?.on("data",(b:Buffer)=>{stderr+=b.length;if(stderr>0)fail("child_unavailable");});
      child.on("close",(code,signalName)=>{
        if(failure)return finish(failure);
        if(code!==0||signalName!==null||stderr)return finish("child_unavailable");
        try{
          const text=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
          if(!text.endsWith("\n"))return finish("invalid_reply");
          const raw=text.slice(0,-1),parsed=JSON.parse(raw);
          if(JSON.stringify(parsed)!==raw)return finish("invalid_reply");
          finish(undefined,parsed);
        }catch{return finish("invalid_reply");}
      });
      if(signal?.aborted)abort();else child.stdin?.end(input);
    });
  }finally{await handle.close();}
}
export async function rustHistoryContext(source:PersistedHistory,leafId:string|null,options:BuildSessionContextOptions & {tail:number},expectedSnapshot:string|null,signal?:AbortSignal){
  cancelled(signal);
  if(!rustRuntimeAllowed())deny("disabled");
  if(options.excludeLeaf&&!hex(expectedSnapshot))deny("pinned_snapshot_required");
  if(expectedSnapshot!==null&&!hex(expectedSnapshot))deny("invalid_request");
  if(!Number.isInteger(options.tail)||options.tail<1||options.tail>1000)deny("invalid_request");
  const {lens,byId,tokens,sessionToken,snapshotSha256}=buildRustHistoryLens(source);
  const leafToken=leafId===null?null:byId.get(leafId);
  if(leafId!==null&&!leafToken)deny("invalid_request");
  if(expectedSnapshot!==null&&expectedSnapshot!==snapshotSha256)deny("snapshot_changed");
  const requestId=randomUUID();
  const raw=await invoke(Buffer.from(JSON.stringify({schemaVersion:1,kind:"session-history-page",requestId,sessionId:sessionToken,
    entries:lens,selection:leafToken?{kind:"leaf",leafId:leafToken}:{kind:"empty"},tail:options.tail,
    excludeLeaf:!!options.excludeLeaf,wholeTurns:!!options.wholeTurns,expectedSnapshotSha256:expectedSnapshot})),signal);
  cancelled(signal);
  const r=record(raw);
  if(r.status==="rejected"){
    const error=exact(r,["status","requestId","code"]);
    if(error.requestId!==requestId)deny("invalid_reply");
    if(error.code==="snapshot_changed")deny("snapshot_changed");
    return deny("native_rejected");
  }
  const reply=exact(r,["status","requestId","page"]),p=exact(reply.page,["schemaVersion","kind","sessionId","snapshotSha256","selectedLeafId","oldestEntryId","nextBefore","hasMore","ancestorGap","rawEntries","displayEntryIds","thinkingLevel","model","executionAuthorized"]);
  if(reply.status!=="reply"||reply.requestId!==requestId||p.schemaVersion!==1||p.kind!=="session-history-page"||p.sessionId!==sessionToken||p.snapshotSha256!==snapshotSha256||p.selectedLeafId!==leafToken||p.executionAuthorized!==false||typeof p.hasMore!=="boolean"||typeof p.ancestorGap!=="boolean"||!Array.isArray(p.rawEntries)||!Array.isArray(p.displayEntryIds))deny("invalid_reply");
  const entries=source.entries;
  const index=new Map(lens.map((e,i)=>[e.id,i]));
  const selected:SessionEntry[]=p.rawEntries.map(rawEntry=>{
    const entry=record(rawEntry);if(!text(entry.id))return deny("invalid_reply");
    const n=index.get(entry.id);if(n===undefined||canonical(entry)!==canonical(lens[n]))return deny("invalid_reply");
    return entries[n];
  });
  // Transition-time independent parity check, not fallback: rendered page
  // uses exactly native selected records/settings only after verification.
  const expected=leafId===null?[]:sliceActiveBranch(entries,leafId,options.tail,options.excludeLeaf,options.wholeTurns);
  if(selected.length!==expected.length||selected.some((e,i)=>e.id!==expected[i].id))deny("invalid_reply");
  const oldest=selected[0],oldestToken=oldest?byId.get(oldest.id):null;
  const hasMore=!!oldest?.parentId&&byId.has(oldest.parentId);
  const gap=oldest??(options.excludeLeaf?entries.find(e=>e.id===leafId):undefined);
  if(p.oldestEntryId!==oldestToken||p.hasMore!==hasMore||p.nextBefore!==(hasMore?oldestToken:null)
    ||p.ancestorGap!==Boolean(gap?.parentId&&!byId.has(gap.parentId)))deny("invalid_reply");
  const decodeToken=(value:unknown)=>{if(!text(value)||!tokens.has(value))return deny("invalid_reply");return tokens.get(value)!;};
  const settings:Pick<SessionContext,"thinkingLevel"|"model">={thinkingLevel:p.thinkingLevel==="off"?"off":decodeToken(p.thinkingLevel),model:null};
  if(p.model!==null){const m=exact(p.model,["provider","modelId"]);settings.model={provider:decodeToken(m.provider),modelId:decodeToken(m.modelId)};}
  if(JSON.stringify(settings)!==JSON.stringify(getSessionSettings(entries,leafId)))deny("invalid_reply");
  const context=renderSessionHistoryPage(entries,selected,hasMore,settings,options);
  if(JSON.stringify(p.displayEntryIds)!==JSON.stringify(context.entryIds.map(id=>byId.get(id))))deny("invalid_reply");
  return {context,historySnapshot:snapshotSha256};
}
