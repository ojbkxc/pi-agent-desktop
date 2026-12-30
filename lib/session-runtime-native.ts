/** Explicit test/development bridge to the fixed real Rust conversation
 * journal. No production import, provider, worker, arbitrary executable or
 * user record. Returned evidence is not legacy SDK streaming/busy state. */
import {spawn,type ChildProcessWithoutNullStreams} from "node:child_process";
import {createHash,randomUUID} from "node:crypto";
import {constants,type BigIntStats} from "node:fs";
import {lstat,open,realpath,type FileHandle} from "node:fs/promises";
import {resolve,join} from "node:path";
import {fileURLToPath} from "node:url";

const SCOPE=Object.freeze({sessionId:"fixture-session",incarnationId:"fixture-incarnation"});
const MAX_FRAME=8192,MAX_REPLY=16*1024,MAX_FRAMES=64,FRAME_TIMEOUT=10000,LIFETIME=60000,REAP_TIMEOUT=3000;
const sha=(text:string|Buffer)=>createHash("sha256").update(text).digest("hex");
const hex=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{64}$/u.test(value);
const fixtureId=(value:unknown):value is string=>typeof value==="string"&&value.length<=128&&/^fixture-[A-Za-z0-9._:-]+$/u.test(value);
const revision=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>=0&&value<=2048;
type Outcome="completed"|"failed"|"cancelled"|"not_started";
export type SyntheticRunCommand={kind:"admit";inputSha256:string}|{kind:"observe_host_started"|"observe_unknown";evidenceId:string}|
  {kind:"request_cancel"}|{kind:"settle"|"reconcile";outcome:Outcome;evidenceId:string};
export type SyntheticRunEnvelope={schemaVersion:1;scope:typeof SCOPE;requestId:string;expectedRevision:number;runId:string;attemptId:string;command:SyntheticRunCommand};
type Run=Readonly<{runId:string;attemptId:string;inputSha256:string;phase:"admitted"|"running"|"cancel_requested"|"uncertain"|"settled";hostStarted:boolean;cancelRequested:boolean;settlement:Outcome|null}>;
export type RunProjection=Readonly<{schemaVersion:1;scope:typeof SCOPE;revision:number;headSha256:string;active:Run|null;lastSettled:Run|null;executionAuthorized:false}>;
type Phase="fresh"|"open"|"stopped"|"faulted"|"closed";
type WireReply={schemaVersion:1;requestId:string;phase:Phase;status:"reply"|"rejected"|"unknown";code:string|null;data:unknown};
type Rejection=Readonly<{status:"rejected";code:string}>;
type ApplyReply=Readonly<{status:"applied"|"duplicate";revision:number;projection:RunProjection}>|Rejection;
type Closure=Readonly<{reaped:boolean;temporaryStoreRemoved:boolean}>;
export class SyntheticRunTransportError extends Error{
  constructor(readonly code:string,readonly outcome:"not-attempted"|"unknown",readonly closure?:Closure){super(code);this.name="SyntheticRunTransportError";}
}
function error(code:string,outcome:"not-attempted"|"unknown"="unknown"):never{throw new SyntheticRunTransportError(code,outcome);}
function record(raw:unknown,keys:readonly string[]):Record<string,unknown>{
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||Reflect.ownKeys(raw).length!==keys.length)error("invalid_reply");
  const out:Record<string,unknown>={};
  for(const key of keys){const p=Object.getOwnPropertyDescriptor(raw,key);if(!p||!Object.hasOwn(p,"value"))error("invalid_reply");out[key]=p.value;}
  return out;
}
function canonical(value:unknown):string{
  if(value===null||typeof value!=="object")return JSON.stringify(value);
  if(Array.isArray(value))return "["+value.map(canonical).join(",")+"]";
  const r=value as Record<string,unknown>;
  return "{"+Object.keys(r).sort().map(k=>JSON.stringify(k)+":"+canonical(r[k])).join(",")+"}";
}
function freeze<T>(value:T):T{
  if(value&&typeof value==="object"){for(const child of Object.values(value))freeze(child);Object.freeze(value);}return value;
}
function envelope(input:unknown):SyntheticRunEnvelope{
  try{
    const r=record(input,["schemaVersion","scope","requestId","expectedRevision","runId","attemptId","command"]),scope=record(r.scope,["sessionId","incarnationId"]);
    if(r.schemaVersion!==1||scope.sessionId!==SCOPE.sessionId||scope.incarnationId!==SCOPE.incarnationId||!fixtureId(r.requestId)||!revision(r.expectedRevision)||!fixtureId(r.runId)||!fixtureId(r.attemptId))error("invalid_command");
    const kind=r.command&&typeof r.command==="object"?Object.getOwnPropertyDescriptor(r.command,"kind")?.value:undefined;
    let command:SyntheticRunCommand;
    switch(kind){
      case "admit":{const c=record(r.command,["kind","inputSha256"]);if(!hex(c.inputSha256))error("invalid_command");command={kind,inputSha256:c.inputSha256};break;}
      case "request_cancel":record(r.command,["kind"]);command={kind};break;
      case "observe_host_started":case "observe_unknown":{const c=record(r.command,["kind","evidenceId"]);if(!fixtureId(c.evidenceId))error("invalid_command");command={kind,evidenceId:c.evidenceId};break;}
      case "settle":case "reconcile":{const c=record(r.command,["kind","outcome","evidenceId"]);if(typeof c.outcome!=="string"||!["completed","failed","cancelled","not_started"].includes(c.outcome)||!fixtureId(c.evidenceId))error("invalid_command");command={kind,outcome:c.outcome as Outcome,evidenceId:c.evidenceId};break;}
      default:return error("invalid_command");
    }
    // Exact Rust struct field order for the independent event hash.
    return {schemaVersion:1,scope:SCOPE,requestId:r.requestId,expectedRevision:r.expectedRevision,runId:r.runId,attemptId:r.attemptId,command};
  }catch{return error("invalid_command","not-attempted");}
}
function same(a:BigIntStats,b:BigIntStats){return a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs&&a.mode===b.mode;}
function dir(s:BigIntStats){return s.isDirectory()&&s.uid===BigInt(process.getuid!())&&(s.mode&BigInt(0o022))===BigInt(0);}
function file(s:BigIntStats){return s.isFile()&&s.nlink===BigInt(1)&&s.uid===BigInt(process.getuid!())&&(s.mode&BigInt(0o022))===BigInt(0);}
async function artifact():Promise<FileHandle>{
  let handle:FileHandle|undefined;
  try{
    let root=resolve(fileURLToPath(new URL("../",import.meta.url)));
    if(await realpath(root)!==root||!dir(await lstat(root,{bigint:true})))throw Error();
    for(const segment of ["src-tauri","crates","session-runtime","target","debug"]){root=join(root,segment);if(!dir(await lstat(root,{bigint:true})))throw Error();}
    const path=join(root,"session-runtime"),stampPath=path+".sha256";
    const before=await lstat(path,{bigint:true}),stampBefore=await lstat(stampPath,{bigint:true});
    if(!file(before)||!file(stampBefore)||before.size<BigInt(4)||before.size>BigInt(64*1024*1024)||
      (before.mode&BigInt(0o100))===BigInt(0)||stampBefore.size!==BigInt(65))throw Error();
    const stamp=await open(stampPath,constants.O_RDONLY|constants.O_NOFOLLOW);let expected:string;
    try{
      if(!same(stampBefore,await stamp.stat({bigint:true})))throw Error();
      const bytes=Buffer.alloc(66),{bytesRead}=await stamp.read(bytes,0,66,0),text=new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,bytesRead));
      if(bytesRead!==65||!/^[a-f0-9]{64}\n$/u.test(text)||!same(stampBefore,await stamp.stat({bigint:true})))throw Error();
      expected=text.slice(0,-1);
    }finally{await stamp.close();}
    handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
    if(!same(before,await handle.stat({bigint:true})))throw Error();
    const digest=createHash("sha256"),buffer=Buffer.alloc(1024*1024);
    for(let pos=0;pos<Number(before.size);){
      const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,Number(before.size)-pos),pos);
      if(bytesRead<=0||pos===0&&!buffer.subarray(0,4).equals(Buffer.from([0x7f,0x45,0x4c,0x46])))throw Error();
      digest.update(buffer.subarray(0,bytesRead));pos+=bytesRead;
    }
    if(digest.digest("hex")!==expected||!same(before,await handle.stat({bigint:true})))throw Error();
    return handle;
  }catch{await handle?.close();return error("artifact_unavailable","not-attempted");}
}
/** Test-only fixed synthetic queue child. Callers must bound frames and reap it. */
export async function openSyntheticQueueFixtureProcess():Promise<ChildProcessWithoutNullStreams>{
  if(process.platform!=="linux"||process.env.NODE_ENV!=="test"||process.env.PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST!=="1")error("disabled","not-attempted");
  const handle=await artifact();
  try{return spawn("/proc/self/fd/3",["--synthetic-queue-transport"],{cwd:"/",env:{NODE_ENV:"test",LANG:"C",LC_ALL:"C"},stdio:["pipe","pipe","pipe",handle.fd]}) as ChildProcessWithoutNullStreams;}
  catch{return error("child_unavailable","not-attempted");}
  finally{await handle.close();}
}
const initial:RunProjection=freeze({schemaVersion:1,scope:SCOPE,revision:0,headSha256:sha("pi-independent-run-genesis-v1\0"+JSON.stringify(SCOPE)),active:null,lastSettled:null,executionAuthorized:false});
const REJECT_CODES=new Set(["invalid_wire","invalid_identity","wrong_scope","revision_conflict","request_conflict","active_run","attempt_mismatch","run_reuse","invalid_transition","evidence_conflict","limit_exceeded","store_unavailable","corrupt_store","invalid_frame","duplicate_transport_id"]);
type Prior={envelope:SyntheticRunEnvelope;revision:number};
/** Verify an already accepted Rust transition; never decide admission or
 * execute a command here. Unknown/incorrect native evidence is discarded. */
function accepted(previous:RunProjection,e:SyntheticRunEnvelope,prior:readonly Prior[]):RunProjection{
  let active=previous.active,last=previous.lastSettled;
  const c=e.command;
  if(c.kind==="admit"){
    if(active||prior.some(p=>p.envelope.command.kind==="admit"&&(p.envelope.runId===e.runId||p.envelope.attemptId===e.attemptId)))error("invalid_transition");
    active={runId:e.runId,attemptId:e.attemptId,inputSha256:c.inputSha256,phase:"admitted",hostStarted:false,cancelRequested:false,settlement:null};
  }else{
    if(!active||active.runId!==e.runId||active.attemptId!==e.attemptId)error("attempt_mismatch");
    if("evidenceId"in c&&prior.some(p=>"evidenceId"in p.envelope.command&&p.envelope.command.evidenceId===c.evidenceId))error("evidence_conflict");
    switch(c.kind){
      case "observe_host_started":
        if(active.hostStarted)error("invalid_transition");active={...active,hostStarted:true,phase:active.phase==="admitted"?"running":active.phase};break;
      case "request_cancel":
        if(active.cancelRequested)error("invalid_transition");active={...active,cancelRequested:true,phase:active.phase==="uncertain"?"uncertain":"cancel_requested"};break;
      case "observe_unknown":
        if(active.phase==="uncertain")error("invalid_transition");active={...active,phase:"uncertain"};break;
      case "settle":case "reconcile":
        if((c.kind==="reconcile")!==(active.phase==="uncertain")||
          c.outcome==="completed"&&!active.hostStarted||c.outcome==="cancelled"&&!active.cancelRequested||c.outcome==="not_started"&&active.hostStarted)error("invalid_transition");
        last={...active,phase:"settled",settlement:c.outcome};active=null;break;
    }
  }
  const next=previous.revision+1;
  return freeze({...previous,revision:next,headSha256:sha("pi-independent-run-event-v1\0"+previous.headSha256+JSON.stringify({revision:next,envelope:e})),active,lastSettled:last});
}
const issued=new WeakSet<object>();
export function isSyntheticRunProjection(value:unknown):value is RunProjection{return !!value&&typeof value==="object"&&issued.has(value);}
/** Compare with legacy agent-run-state vocabulary without pretending host
 * start or journal admission proves wrapper loading, busy or streaming. */
export function syntheticRunLifecycleEvidence(value:unknown){
  if(!isSyntheticRunProjection(value))return null;
  return Object.freeze({admittedRunPresent:value.active!==null,observedHostStart:value.active?.hostStarted??false,
    cancellationIntent:value.active?.cancelRequested??false,outcomeUncertain:value.active?.phase==="uncertain",
    lastSettlement:value.lastSettled?.settlement??null,sdkWrapperLoaded:null,sdkBusy:null,sdkRunActive:null,sdkStreaming:null,executionAuthorized:false});
}
class Transport{
  readonly #child:ChildProcessWithoutNullStreams;
  #phase:Phase="fresh";#projection=initial;#history:Prior[]=[];#seq=0;#nonce=randomUUID();
  #pending:{id:string;resolve:(reply:WireReply)=>void;reject:(reason:Error)=>void;timer:ReturnType<typeof setTimeout>}|null=null;
  #buffer=Buffer.alloc(0);#failed:string|null=null;#active=false;#exit:{code:number|null;signal:string|null}|null=null;#lifetime:ReturnType<typeof setTimeout>;#spawnFailed=false;
  #termination:Promise<Closure>|null=null;
  constructor(child:ChildProcessWithoutNullStreams){
    this.#child=child;
    this.#lifetime=setTimeout(()=>{this.#fail("lifetime_timeout");void this.#terminate();},LIFETIME);
    child.stdout.on("data",(bytes:Buffer)=>this.#receive(bytes));
    child.stderr.on("data",()=>{this.#fail("child_diagnostic");void this.#terminate();});
    child.on("error",()=>{this.#spawnFailed=child.pid===undefined;this.#fail("child_unavailable");void this.#terminate();});
    child.stdin.on("error",()=>{this.#fail("write_error");void this.#terminate();});
    child.on("close",(code,signal)=>{this.#exit={code,signal};if(this.#pending)this.#fail("reply_lost");});
  }
  get phase(){return this.#phase;}
  #fail(code:string){
    if(this.#failed)return;this.#failed=code;
    const p=this.#pending;this.#pending=null;if(p){clearTimeout(p.timer);p.reject(new SyntheticRunTransportError(code,"unknown"));}
  }
  #receive(bytes:Buffer){
    if(this.#failed)return;
    try{
      if(!this.#pending||this.#buffer.length+bytes.length>MAX_REPLY+1)error("unsolicited_reply");
      this.#buffer=Buffer.concat([this.#buffer,bytes]);const n=this.#buffer.indexOf(10);
      if(n<0)return;
      if(n!==this.#buffer.length-1)error("extra_reply");
      const raw=new TextDecoder("utf-8",{fatal:true}).decode(this.#buffer.subarray(0,n));this.#buffer=Buffer.alloc(0);
      const parsed=JSON.parse(raw);
      if(JSON.stringify(parsed)!==raw)error("invalid_wire");
      const r=record(parsed,["schemaVersion","requestId","phase","status","code","data"]);
      if(r.schemaVersion!==1||r.requestId!==this.#pending.id||!["fresh","open","stopped","faulted","closed"].includes(String(r.phase))||
        !["reply","rejected","unknown"].includes(String(r.status))||r.status==="reply"&&r.code!==null||
        r.status!=="reply"&&(typeof r.code!=="string"||r.data!==null))error("invalid_reply");
      const p=this.#pending;this.#pending=null;clearTimeout(p.timer);p.resolve(r as unknown as WireReply);
    }catch{this.#fail("invalid_or_uncorrelated_reply");void this.#terminate();}
  }
  async #waitClose(){
    const deadline=performance.now()+REAP_TIMEOUT;
    while(!this.#exit&&!this.#spawnFailed&&performance.now()<deadline)await new Promise(r=>setTimeout(r,20));
    return !!this.#exit||this.#spawnFailed;
  }
  #terminate():Promise<Closure>{
    if(this.#termination)return this.#termination;
    clearTimeout(this.#lifetime);
    this.#termination=(async()=>{
      this.#child.stdin.destroy();if(!this.#exit&&!this.#spawnFailed)try{this.#child.kill("SIGKILL");}catch{/* bounded reap below */}
      const reaped=await this.#waitClose();this.#child.stdout.destroy();this.#child.stderr.destroy();
      return Object.freeze({reaped,temporaryStoreRemoved:false});
    })();return this.#termination;
  }
  async dispose():Promise<Closure>{
    if(this.#phase==="closed"&&this.#exit?.code===0&&this.#exit.signal===null&&!this.#failed)return Object.freeze({reaped:true,temporaryStoreRemoved:true});
    this.#fail("disposed");return this.#terminate();
  }
  async #operation<T>(phases:Phase[],doWork:()=>Promise<T>):Promise<T>{
    if(this.#active)error("busy","not-attempted");
    if(this.#failed||this.#exit||!phases.includes(this.#phase))error("wrong_state","not-attempted");
    this.#active=true;
    try{const result=await doWork();if(this.#failed)error(this.#failed);return result;}
    catch(e){
      if(e instanceof SyntheticRunTransportError&&e.outcome==="not-attempted")throw e;
      const code=e instanceof SyntheticRunTransportError?e.code:"unverified_reply";this.#fail(code);
      throw new SyntheticRunTransportError(code,"unknown",await this.#terminate());
    }finally{this.#active=false;}
  }
  #send(command:object):Promise<WireReply>{
    if(this.#pending||this.#failed||this.#exit)error("child_unavailable");
    const shutdown="kind"in command&&command.kind==="shutdown";
    if(this.#seq>=MAX_FRAMES-(shutdown?0:1))error("frame_limit","not-attempted");
    const id="fixture-transport-"+this.#nonce+"-"+(++this.#seq);
    const bytes=Buffer.from(JSON.stringify({schemaVersion:1,requestId:id,scope:SCOPE,command})+"\n");
    if(bytes.length>MAX_FRAME+1)error("frame_too_large","not-attempted");
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.#fail("reply_timeout");void this.#terminate();},FRAME_TIMEOUT);
      this.#pending={id,resolve,reject,timer};this.#child.stdin.write(bytes,e=>{if(e)this.#fail("write_error");});
    });
  }
  #checked(reply:WireReply,phase:Phase,expected:RunProjection):RunProjection{
    if(reply.status!=="reply"||reply.phase!==phase)error("unexpected_reply");
    const data=record(reply.data,["projection"]);
    if(canonical(data.projection)!==canonical(expected))error("projection_mismatch");
    const p=freeze(data.projection as RunProjection);issued.add(p);this.#projection=p;this.#phase=phase;return p;
  }
  #reject(reply:WireReply,phase:Phase):Rejection{
    if(reply.status!=="rejected"||reply.phase!==phase||!reply.code||!REJECT_CODES.has(reply.code))error("unexpected_rejection");
    return Object.freeze({status:"rejected",code:reply.code});
  }
  open(){return this.#operation(["fresh"],async()=>this.#checked(await this.#send({kind:"open"}),"open",initial));}
  inspect(){return this.#operation(["open","stopped"],async()=>this.#checked(await this.#send({kind:"inspect"}),this.#phase,this.#projection));}
  stop(){return this.#operation(["open"],async()=>this.#checked(await this.#send({kind:"stop"}),"stopped",this.#projection));}
  resume(rev:number,headSha256:string){return this.#operation(["stopped"],async()=>{
    if(!revision(rev)||!hex(headSha256))error("invalid_checkpoint","not-attempted");
    const reply=await this.#send({kind:"resume",revision:rev,headSha256});
    const expected=rev===this.#projection.revision&&headSha256===this.#projection.headSha256;
    if(!expected){const rejected=this.#reject(reply,"stopped");if(rejected.code!=="revision_conflict")error("checkpoint_mismatch");return rejected;}
    return this.#checked(reply,"open",this.#projection);
  });}
  apply(input:SyntheticRunEnvelope):Promise<ApplyReply>{return this.#operation(["open"],async()=>{
    const e=envelope(input),reply=await this.#send({kind:"apply",envelope:e});
    if(reply.status==="rejected")return this.#reject(reply,"open");
    if(reply.status!=="reply"||reply.phase!=="open")error("outcome_unknown");
    const data=record(reply.data,["receipt","projection"]),r=record(data.receipt,["status","revision"]);
    if(!revision(r.revision))error("receipt_mismatch");
    const prior=this.#history.find(p=>p.envelope.requestId===e.requestId);
    if(r.status==="duplicate"){
      if(!prior||r.revision!==prior.revision||JSON.stringify(prior.envelope)!==JSON.stringify(e))error("duplicate_mismatch");
      const p=this.#checked({...reply,data:{projection:data.projection}},"open",this.#projection);
      return Object.freeze({status:"duplicate",revision:r.revision,projection:p});
    }
    if(r.status!=="applied"||prior||e.expectedRevision!==this.#projection.revision||r.revision!==this.#projection.revision+1)error("receipt_mismatch");
    const expected=accepted(this.#projection,e,this.#history);
    const p=this.#checked({...reply,data:{projection:data.projection}},"open",expected);
    this.#history.push({envelope:e,revision:r.revision});
    return Object.freeze({status:"applied",revision:r.revision,projection:p});
  });}
  shutdown():Promise<Closure>{return this.#operation(["fresh","open","stopped"],async()=>{
    const reply=await this.#send({kind:"shutdown"});
    if(reply.status!=="reply"||reply.phase!=="closed"||record(reply.data,["temporaryStoreRemoved"]).temporaryStoreRemoved!==true)error("cleanup_unverified");
    if(!await this.#waitClose()||this.#exit?.code!==0||this.#exit.signal!==null)error("exit_unverified");
    clearTimeout(this.#lifetime);this.#phase="closed";return Object.freeze({reaped:true,temporaryStoreRemoved:true});
  });}
}
export type SyntheticSessionRuntime=Pick<Transport,"phase"|"open"|"inspect"|"stop"|"resume"|"apply"|"shutdown"|"dispose">;
export function syntheticRunScope(){return SCOPE;}
export async function openSyntheticSessionRuntime():Promise<SyntheticSessionRuntime>{
  if(process.platform!=="linux"||!["development","test"].includes(process.env.NODE_ENV??"")||process.env.PI_INDEPENDENT_SESSION_RUNTIME_BRIDGE!=="1")error("disabled","not-attempted");
  const handle=await artifact();
  try{
    const child=spawn("/proc/self/fd/3",["--synthetic-run-transport"],{cwd:"/",env:{NODE_ENV:"test",LANG:"C",LC_ALL:"C"},stdio:["pipe","pipe","pipe",handle.fd]}) as ChildProcessWithoutNullStreams;
    return new Transport(child);
  }catch{return error("child_unavailable","not-attempted");}
  finally{await handle.close();}
}
