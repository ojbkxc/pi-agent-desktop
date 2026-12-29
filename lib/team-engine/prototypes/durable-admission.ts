/**
 * EXPERIMENT ONLY: cross-process effect admission for a local POSIX filesystem.
 * No production caller, no team/runtime-control integration, no host access.
 * The caller must execute an effect at most once, only after begin succeeds.
 * A confirmed transport receipt is not evidence that a worker has stopped.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readlink, rename, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const FILE = "durable-admission.prototype.v1.json";
const OWNER = "owner.json";
const RECOVERY = "recovery";
type ProcessIdentity = { pid: number; bootId: string; pidNamespace: string; startTicks: string };
type LockOwner = ProcessIdentity & { schemaVersion: 1; nonce: string };
type LocationStamp = { dev: number; ino: number };
type SnapshotRead = { state: AdmissionSnapshot; digest: string };
export interface AbandonedLockReview extends AdmissionIdentity {
  schemaVersion: 1;
  owner: LockOwner;
  directory: LocationStamp;
  lock: LocationStamp;
  journalDigest: string;
  revision: number;
  epoch: number;
}
/** Offline fixture hooks only. Never use a host callback while holding this lock. */
export interface AdmissionFixtureHooks {
  afterOwnerCommit?(): Promise<void>;
  afterJournalCommit?(): Promise<void>;
}

export const ADMISSION_MAX_BYTES = 2 * 1024 * 1024;
export const ADMISSION_MAX_INTENTS = 4096;
export const ADMISSION_MAX_UNRESOLVED = 64;
const MAX_BYTES = ADMISSION_MAX_BYTES;
const MAX_INTENTS = ADMISSION_MAX_INTENTS;
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const validText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128 && !!value.trim();
const counter = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1;
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function exact(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key));
}

export interface AdmissionIdentity { teamId: string; incarnationId: string }
export interface AdmissionWorkerTarget { workerId: string; sessionId: string; generation: number }
export interface AdmissionToken extends AdmissionIdentity { epoch: number; operationId: string; reservationId: string; workerTarget?:AdmissionWorkerTarget }
type IntentStatus = "reserved" | "started" | "never-started" | "confirmed" | "uncertain";
interface Intent { operationId: string; reservationId: string; epoch: number; status: IntentStatus; receiptId: string | null; workerTarget?:AdmissionWorkerTarget }
export interface AdmissionSnapshot extends AdmissionIdentity {
  schemaVersion: 1; epoch: number; revision: number; state: "open" | "closing" | "closed"; intents: Intent[];
}
export class DurableAdmissionError extends Error {
  constructor(public readonly code: "blocked" | "busy" | "invalid" | "duplicate" | "uncertain", message: string) {
    super(message); this.name = "DurableAdmissionError";
  }
}
const fail = (code: DurableAdmissionError["code"], message: string): never => { throw new DurableAdmissionError(code,message); };
function validIdentity(identity: unknown): identity is AdmissionIdentity {
  return object(identity) && validText(identity.teamId) && validText(identity.incarnationId);
}
function sameIdentity(value: AdmissionIdentity, expected: AdmissionIdentity) {
  return value.teamId === expected.teamId && value.incarnationId === expected.incarnationId;
}
export function isAdmissionWorkerTarget(value:unknown):value is AdmissionWorkerTarget {
  return object(value)&&exact(value,["workerId","sessionId","generation"])&&
    validText(value.workerId)&&validText(value.sessionId)&&counter(value.generation);
}
export function sameAdmissionWorkerTarget(left:AdmissionWorkerTarget|undefined,right:AdmissionWorkerTarget|undefined):boolean{
  return left===undefined||right===undefined?left===right:
    left.workerId===right.workerId&&left.sessionId===right.sessionId&&left.generation===right.generation;
}
export function isAdmissionSnapshot(value: unknown): value is AdmissionSnapshot {
  if (!object(value) || !exact(value,["schemaVersion","teamId","incarnationId","epoch","revision","state","intents"]) ||
      !validIdentity(value) || value.schemaVersion !== 1 || !counter(value.epoch) || !counter(value.revision) || value.epoch>value.revision ||
      typeof value.state!=="string" || !["open","closing","closed"].includes(value.state) || !Array.isArray(value.intents) ||
      value.intents.length > MAX_INTENTS) return false;
  const operations = new Set<string>(), reservations = new Set<string>();
  for (const i of value.intents) {
    if (!object(i) || !exact(i,["operationId","reservationId","epoch","status","receiptId",...(Object.hasOwn(i,"workerTarget")?["workerTarget"]:[])]) ||
        (Object.hasOwn(i,"workerTarget")&&!isAdmissionWorkerTarget(i.workerTarget)) ||
        !validText(i.operationId) || !validText(i.reservationId) || !counter(i.epoch) || i.epoch > value.epoch ||
        typeof i.status!=="string" || !["reserved","started","never-started","confirmed","uncertain"].includes(i.status) ||
        (i.status === "confirmed" ? !validText(i.receiptId) : i.receiptId !== null) ||
        operations.has(i.operationId) || reservations.has(i.reservationId)) return false;
    if ((i.status === "reserved" && (value.state !== "open" || i.epoch !== value.epoch)) ||
        (value.state === "closed" && ["reserved","started","uncertain"].includes(String(i.status))) ||
        (value.state === "open" && ["started","uncertain"].includes(String(i.status)) && i.epoch !== value.epoch)) return false;
    operations.add(i.operationId); reservations.add(i.reservationId);
  }
  return true;
}
function validToken(token: unknown): token is AdmissionToken {
  return object(token) && exact(token,["teamId","incarnationId","epoch","operationId","reservationId",...(Object.hasOwn(token,"workerTarget")?["workerTarget"]:[])]) &&
    (!Object.hasOwn(token,"workerTarget")||isAdmissionWorkerTarget(token.workerTarget)) && validIdentity(token) && counter(token.epoch) && validText(token.operationId) && validText(token.reservationId);
}

async function fileInfo(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
async function syncDirectory(directory: string) {
  const handle = await open(directory,"r");
  try { await handle.sync(); } finally { await handle.close(); }
}

function locationStamp(info: {dev:number;ino:number}): LocationStamp {
  return {dev:info.dev,ino:info.ino};
}
function equalLocation(left:LocationStamp,right:LocationStamp) {
  return left.dev===right.dev && left.ino===right.ino;
}
const digest = (text:string) => createHash("sha256").update(text).digest("hex");
function validOwner(value:unknown): value is LockOwner {
  return object(value) && exact(value,["schemaVersion","nonce","pid","bootId","pidNamespace","startTicks"]) &&
    value.schemaVersion===1 && validText(value.nonce) && counter(value.pid) &&
    validText(value.bootId) && typeof value.pidNamespace==="string" && /^pid:\[\d+\]$/.test(value.pidNamespace) &&
    typeof value.startTicks==="string" && /^\d+$/.test(value.startTicks);
}
async function processStartTicks(pid:number):Promise<string|null> {
  let value:string;
  try { value=await readFile(`/proc/${pid}/stat`,"utf8"); }
  catch(error) { if ((error as NodeJS.ErrnoException).code==="ENOENT" || (error as NodeJS.ErrnoException).code==="ESRCH") return null; throw error; }
  // comm may contain spaces and parentheses. Field 22 follows the final ')'.
  if (!value.startsWith(`${pid} (`)) fail("blocked","Unrecognized process identity.");
  const end=value.lastIndexOf(")");
  const startTicks=value.slice(end+1).trim().split(/\s+/)[19];
  if(end<0 || !startTicks || !/^\d+$/.test(startTicks)) fail("blocked","Unrecognized process start evidence.");
  return startTicks;
}
let ownIdentity:Promise<ProcessIdentity>|undefined;
async function currentProcessIdentity():Promise<ProcessIdentity>{
  if(process.platform!=="linux") fail("blocked","Owner recovery requires Linux procfs.");
  return ownIdentity??=(async()=>{
    const [boot,pidNamespace,startTicks,procSelf]=await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id","utf8"),readlink("/proc/self/ns/pid"),processStartTicks(process.pid),readlink("/proc/self"),
    ]);
    const bootId=boot.trim();
    if(procSelf!==String(process.pid)||!validText(bootId)||!/^pid:\[\d+\]$/.test(pidNamespace)||!startTicks) fail("blocked","Cannot prove local process identity.");
    return {pid:process.pid,bootId,pidNamespace,startTicks:startTicks!};
  })();
}
async function assertOwnerDead(owner:LockOwner){
  const self=await currentProcessIdentity();
  if(owner.bootId!==self.bootId || owner.pidNamespace!==self.pidNamespace) fail("blocked","Owner belongs to another boot or PID namespace.");
  const current=await processStartTicks(owner.pid);
  if(current===owner.startTicks) fail("blocked","Lock owner still exists; no recovery.");
  // ENOENT or a different start time in the same boot/namespace proves
  // the specific process exited, not simply that a PID looks old.
}
async function readOwner(lock:string):Promise<LockOwner>{
  const path=join(lock,OWNER), info=await fileInfo(path);
  if(!info?.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>4096) fail("blocked","Missing or unsafe lock owner evidence.");
  let value:unknown;
  try{value=JSON.parse(await readFile(path,"utf8"))}catch{fail("blocked","Unreadable lock owner evidence.");}
  if(!validOwner(value)) fail("blocked","Invalid lock owner evidence.");
  return value as LockOwner;
}
async function readJournal(target:string):Promise<SnapshotRead|null>{
  const info=await fileInfo(target);
  if(!info)return null;
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>MAX_BYTES)fail("invalid","Unsafe admission journal.");
  let state:unknown,body:string;
  try{body=await readFile(target,"utf8");state=JSON.parse(body);}
  catch{fail("invalid","Unreadable admission journal.");}
  if(!isAdmissionSnapshot(state)||JSON.stringify(state)!==body!)fail("invalid","Corrupt or unsupported admission journal.");
  return {state:state as AdmissionSnapshot,digest:digest(body!)};
}
async function writeJournal(dir:string,target:string,state:AdmissionSnapshot,guard:()=>Promise<void>){
  if(!isAdmissionSnapshot(state))fail("invalid","Invalid next admission state.");
  const body=JSON.stringify(state);
  if(Buffer.byteLength(body)>MAX_BYTES)fail("blocked","Admission history limit reached.");
  const temp=target+"."+randomUUID()+".tmp";
  try{
    await guard();
    const handle=await open(temp,"wx",0o600);
    try{await handle.writeFile(body);await handle.sync();}finally{await handle.close();}
    await guard();await rename(temp,target);await syncDirectory(dir);
  }catch{
    await unlink(temp).catch(()=>{});
    fail("uncertain","Admission commit uncertain; lock retained for manual reconciliation.");
  }
}

/** Exclusivity comes from atomic mkdir, not PID or age. An abandoned lock
 * intentionally blocks rather than guessing whether a delayed writer is dead.
 * Never hold this lock across an external effect or model/host await. */
async function transaction<T>(
  directory: string, timeoutMs: number,
  run: (read:()=>Promise<AdmissionSnapshot|null>, commit:(state:AdmissionSnapshot)=>Promise<void>)=>Promise<T>,
  hooks?:AdmissionFixtureHooks,
): Promise<T> {
  if (process.platform === "win32") fail("invalid","Prototype requires POSIX directory fsync; Windows not validated.");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 5000) fail("invalid","Invalid lock timeout.");
  const dir = resolve(directory), target = join(dir,FILE), lock = target+".lock";
  const dirInfo = await fileInfo(dir);
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) fail("invalid","Expected an existing fixture directory.");
  const owner:LockOwner|null=process.platform==="linux"?{schemaVersion:1,nonce:randomUUID(),...await currentProcessIdentity()}:null;
  const deadline = performance.now()+timeoutMs;
  while (true) {
    try { await mkdir(lock,{mode:0o700}); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= deadline) fail("busy","Admission lock unavailable; do not steal or retry effects.");
      await sleep(Math.min(10,Math.max(1,deadline-performance.now())));
    }
  }
  const lockInfo = await fileInfo(lock);
  const sameLocation = async () => {
    const [currentDir,currentLock]=await Promise.all([fileInfo(dir),fileInfo(lock)]);
    if (!currentDir?.isDirectory() || !currentLock?.isDirectory() ||
        currentDir.dev!==dirInfo!.dev || currentDir.ino!==dirInfo!.ino ||
        currentLock.dev!==lockInfo?.dev || currentLock.ino!==lockInfo?.ino) fail("uncertain","Admission directory/lock replaced.");
  };
  let poisoned = false;
  const read = async (): Promise<AdmissionSnapshot|null> => {
    await sameLocation();
    return (await readJournal(target))?.state??null;
  };
  const commit = async (state: AdmissionSnapshot) => {
    try {
      await writeJournal(dir,target,state,sameLocation);
      await hooks?.afterJournalCommit?.();
    } catch(error) {
      if(error instanceof DurableAdmissionError && error.code!=="uncertain")throw error;
      poisoned=true;
      throw error;
    }
  };
  try {
    if(owner){
      try{
        const handle=await open(join(lock,OWNER),"wx",0o600);
        try{await handle.writeFile(JSON.stringify(owner));await handle.sync();}finally{await handle.close();}
        await syncDirectory(lock);
        await syncDirectory(dir);
      }catch{
        poisoned=true;
        fail("uncertain","Lock ownership commit uncertain; lock retained.");
      }
    }
    await hooks?.afterOwnerCommit?.();
    return await run(read,commit);
  } finally {
    if (!poisoned) {
      await sameLocation();
      if(owner)await unlink(join(lock,OWNER));
      await rmdir(lock);
      // If lock is resurrected after crash, availability fails closed.
    }
  }
}

function requireIdentity(state: AdmissionSnapshot|null, expected: AdmissionIdentity): AdmissionSnapshot {
  if (!state || !sameIdentity(state,expected)) fail("blocked","Missing or foreign admission identity.");
  return state!;
}
function nextRevision(state: AdmissionSnapshot) {
  if (!counter(state.revision+1)) fail("blocked","Admission revision exhausted.");
  state.revision++;
}
function nextEpoch(state: AdmissionSnapshot) {
  if (!counter(state.epoch+1)) fail("blocked","Admission epoch exhausted.");
  state.epoch++;
}
function checkEpoch(state: AdmissionSnapshot, epoch: number) {
  if (state.epoch!==epoch) fail("blocked","Stale admission epoch.");
}
function intentFor(state: AdmissionSnapshot, token: AdmissionToken): Intent {
  if (!validToken(token) || !sameIdentity(state,token)) fail("blocked","Untrusted admission token.");
  const i=state.intents.find(i=>i.operationId===token.operationId && i.reservationId===token.reservationId && i.epoch===token.epoch && sameAdmissionWorkerTarget(i.workerTarget,token.workerTarget));
  if (!i) fail("blocked","No exact matching admission intent.");
  return i!;
}
function counts(state: AdmissionSnapshot) {
  return {
    pending:state.intents.filter(i=>i.status==="reserved" || i.status==="started").length,
    uncertain:state.intents.filter(i=>i.status==="uncertain").length,
  };
}

/** Caller must deliberately initialize an empty synthetic directory. Missing
 * journal is never silently treated as running by other methods. */
export class DurableAdmissionPrototype {
  private readonly directory: string;
  private readonly identity: AdmissionIdentity;
  constructor(directory: string, identity: AdmissionIdentity, private readonly lockTimeoutMs=1000, private readonly fixtureHooks?:AdmissionFixtureHooks) {
    if (!directory || !validIdentity(identity)) fail("invalid","Missing fixture identity.");
    this.directory=resolve(directory);
    this.identity={teamId:identity.teamId,incarnationId:identity.incarnationId};
  }
  private run<T>(fn:(state:AdmissionSnapshot,commit:(value:AdmissionSnapshot)=>Promise<void>)=>Promise<T>, timeoutMs=this.lockTimeoutMs) {
    return transaction(this.directory,timeoutMs,async (read,commit)=>fn(requireIdentity(await read(),this.identity),commit),this.fixtureHooks);
  }
  initialize(): Promise<AdmissionSnapshot> {
    return transaction(this.directory,this.lockTimeoutMs,async(read,commit)=>{
      if (await read()) fail("blocked","Admission journal already exists.");
      const state:AdmissionSnapshot={schemaVersion:1,...this.identity,epoch:1,revision:1,state:"open",intents:[]};
      await commit(state); return state;
    },this.fixtureHooks);
  }
  inspect(): Promise<AdmissionSnapshot> { return this.run(async state=>state); }
  /** Read-only review. Cannot inspect an active owner or an ownerless lock.
   * No process is signalled and no lock/sidecar is changed. */
  private async observeAbandoned(allowClaim=false):Promise<{review:AbandonedLockReview;state:AdmissionSnapshot}> {
    const dir=this.directory,target=join(dir,FILE),lock=target+".lock";
    const [dirInfo,lockInfo]=await Promise.all([fileInfo(dir),fileInfo(lock)]);
    if(!dirInfo?.isDirectory()||dirInfo.isSymbolicLink()||!lockInfo?.isDirectory()||lockInfo.isSymbolicLink())
      fail("blocked","No verifiable abandoned lock.");
    if(!allowClaim && await fileInfo(join(lock,RECOVERY)))fail("busy","Another recovery owns the abandoned lock.");
    const owner=await readOwner(lock);
    await assertOwnerDead(owner);
    const journal=await readJournal(target);
    const state=requireIdentity(journal?.state??null,this.identity);
    const [dirAfter,lockAfter]=await Promise.all([fileInfo(dir),fileInfo(lock)]);
    if(!dirAfter||!lockAfter||!equalLocation(dirAfter,dirInfo!)||!equalLocation(lockAfter,lockInfo!)||
       JSON.stringify(await readOwner(lock))!==JSON.stringify(owner)||
       (!allowClaim && await fileInfo(join(lock,RECOVERY))))fail("blocked","Abandoned lock evidence changed.");
    return {review:{schemaVersion:1,...this.identity,owner,directory:locationStamp(dirInfo!),lock:locationStamp(lockInfo!),
      journalDigest:journal!.digest,revision:state.revision,epoch:state.epoch},state};
  }
  async reviewAbandonedLock():Promise<AbandonedLockReview> {return (await this.observeAbandoned()).review;}
  /** Explicit review-CAS, never automatic stale-lock recovery. Preserve the
   * old lock as evidence; re-establish a closed/closing epoch before allowing
   * other transactions. Started/unknown operations remain unresolved. */
  async recoverAbandonedLock(review:AbandonedLockReview):Promise<{reviewedRevision:number;state:AdmissionSnapshot;archive:string}> {
    const dir=this.directory,target=join(dir,FILE),lock=target+".lock",claim=join(lock,RECOVERY);
    const compare=(current:AbandonedLockReview)=>{
      if(!review||JSON.stringify(current)!==JSON.stringify(review))fail("blocked","Abandoned lock review is stale or not exact.");
    };
    compare((await this.observeAbandoned()).review);
    try{await mkdir(claim,{mode:0o700});}
    catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      if(code==="EEXIST")fail("busy","Recovery already claimed.");
      if(code==="ENOENT")fail("blocked","Abandoned lock changed before claim.");
      throw error;
    }
    const claimInfo=await fileInfo(claim);
    let mutationStarted=false, archived=false;
    const guard=async()=>{
      const [currentDir,currentLock,currentClaim]=await Promise.all([fileInfo(dir),fileInfo(lock),fileInfo(claim)]);
      if(!currentDir||!currentLock||!currentClaim||!claimInfo||
          !equalLocation(currentDir,review.directory)||!equalLocation(currentLock,review.lock)||
          !equalLocation(currentClaim,claimInfo)||JSON.stringify(await readOwner(lock))!==JSON.stringify(review.owner))
        fail("blocked","Abandoned lock/recovery claim changed.");
      await assertOwnerDead(review.owner);
    };
    try{
      await guard();
      const current=await this.observeAbandoned(true);
      compare(current.review);
      // Keep one extra fence across recovery, even for an already closing
      // or closed journal. Neither an old begin nor stale reopen may pass.
      const state=current.state;
      nextEpoch(state);nextRevision(state);
      if(state.state==="open"){
        state.state="closing";
        for(const i of state.intents)if(i.status==="reserved")i.status="never-started";
      }
      const commitGuard=async()=>{
        await guard();
        const latest=await readJournal(target);
        if(latest?.digest!==review.journalDigest||latest.state.revision!==review.revision||latest.state.epoch!==review.epoch)
          fail("blocked","Reviewed journal changed before recovery commit.");
      };
      await commitGuard();
      mutationStarted=true;
      await writeJournal(dir,target,state,commitGuard);
      await guard();
      const persisted=await readJournal(target);
      if(persisted?.digest!==digest(JSON.stringify(state)))fail("uncertain","Recovery journal result unconfirmed.");
      // Atomic release of this exact old directory, retaining its evidence.
      // No unlink/rmdir of the reusable normal lock path after the rename.
      const archive=FILE+".recovered."+randomUUID();
      await rename(lock,join(dir,archive));
      archived=true;
      await syncDirectory(dir);
      return {reviewedRevision:review.revision,state,archive};
    }catch(error){
      if(mutationStarted)fail("uncertain","Abandoned lock recovery outcome uncertain; inspect before further actions.");
      throw error;
    }finally{
      // A failed preflight can release only its own claim. If a mutation may
      // have committed, retain the claim/archived lock for review, never retry.
      if(!mutationStarted&&!archived){
        const existing=await fileInfo(claim).catch(()=>null);
        if(existing&&claimInfo&&equalLocation(existing,claimInfo))await rmdir(claim).catch(()=>{});
      }
    }
  }
  reserve(operationId: string, epoch: number, workerTarget?:AdmissionWorkerTarget): Promise<AdmissionToken> {
    if (!validText(operationId)) fail("invalid","Invalid operation ID.");
    if(workerTarget!==undefined&&!isAdmissionWorkerTarget(workerTarget))fail("invalid","Invalid worker target.");
    const target=workerTarget===undefined?{}:{workerTarget:{...workerTarget}};
    return this.run(async(state,commit)=>{
      checkEpoch(state,epoch);
      if (state.state!=="open") fail("blocked","Admission is closed.");
      if (state.intents.some(i=>i.operationId===operationId)) fail("duplicate","Operation already recorded; no reissue.");
      if (state.intents.length>=MAX_INTENTS) fail("blocked","Admission history limit reached.");
      const {pending,uncertain}=counts(state);
      if(pending+uncertain>=ADMISSION_MAX_UNRESOLVED)fail("blocked","Admission unresolved capacity reached.");
      const reservationId=randomUUID();
      state.intents.push({operationId,reservationId,epoch,status:"reserved",receiptId:null,...target});
      nextRevision(state); await commit(state);
      return {...this.identity,epoch,operationId,reservationId,...target};
    });
  }
  /** Only a successful durable transition authorizes exactly one invocation
   * by the caller. Crash after commit is unknown, even if invocation never ran. */
  begin(token: AdmissionToken): Promise<void> {
    return this.run(async(state,commit)=>{
      const i=intentFor(state,token);
      checkEpoch(state,token.epoch);
      if (state.state!=="open" || i.status!=="reserved") fail("blocked","Intent cannot start.");
      i.status="started"; nextRevision(state); await commit(state);
    });
  }
  /** A late receipt may settle exactly its own started intent even after
   * closing. Uncertainty is terminal here; manual reconciliation is separate. */
  finish(token: AdmissionToken, result: {status:"confirmed";receiptId:string}|{status:"uncertain"}): Promise<void> {
    if (!object(result) || (result.status==="confirmed" ? !exact(result,["status","receiptId"])||!validText(result.receiptId) :
        result.status!=="uncertain"||!exact(result,["status"]))) fail("invalid","Invalid receipt.");
    return this.run(async(state,commit)=>{
      const i=intentFor(state,token);
      // Exact duplicate settled receipt is read-only acknowledgement, not
      // a new completion or revision. Different receipts remain conflicts.
      if(i.status==="confirmed"&&result.status==="confirmed"&&i.receiptId===result.receiptId)return;
      if (i.status!=="started") fail("blocked","Intent is not awaiting a receipt.");
      i.status=result.status; i.receiptId=result.status==="confirmed"?result.receiptId:null;
      nextRevision(state); await commit(state);
    });
  }
  close(epoch: number): Promise<AdmissionSnapshot> {
    return this.run(async(state,commit)=>{
      checkEpoch(state,epoch);
      if (state.state!=="open") fail("blocked","Admission is not open.");
      nextEpoch(state); nextRevision(state); state.state="closing";
      // Reserved entries cannot ever begin after the epoch has changed; this
      // negative evidence is atomic with the closure, not a timeout guess.
      for (const i of state.intents) if (i.status==="reserved") i.status="never-started";
      await commit(state); return state;
    });
  }
  async drain(epoch: number, timeoutMs: number): Promise<{drained:boolean;pending:number|null;uncertain:number|null}> {
    if (!Number.isFinite(timeoutMs)||timeoutMs<0||timeoutMs>60_000) fail("invalid","Invalid drain timeout.");
    const deadline=performance.now()+timeoutMs;
    do {
      try {
        const result=await this.run(async(state,commit)=>{
          checkEpoch(state,epoch);
          if (state.state==="open") fail("blocked","Close admission before drain.");
          const {pending,uncertain}=counts(state);
          if (pending===0 && uncertain===0) {
            if (state.state==="closing") {state.state="closed";nextRevision(state);await commit(state);}
            return {drained:true,pending,uncertain};
          }
          return {drained:false,pending,uncertain};
        },Math.min(this.lockTimeoutMs,Math.max(0,deadline-performance.now())));
        if (result.drained || result.uncertain>0 || performance.now()>=deadline) return result;
      } catch(error) {
        if (!(error instanceof DurableAdmissionError)||error.code!=="busy") throw error;
        if(performance.now()>=deadline)return {drained:false,pending:null,uncertain:null};
      }
      await sleep(Math.min(10,Math.max(1,deadline-performance.now())));
    } while (true);
  }
  reopen(epoch: number): Promise<AdmissionSnapshot> {
    return this.run(async(state,commit)=>{
      checkEpoch(state,epoch);
      if (state.state!=="closed" || counts(state).pending || counts(state).uncertain) fail("blocked","Drain not confirmed.");
      nextEpoch(state);nextRevision(state);state.state="open";await commit(state);return state;
    });
  }
}
