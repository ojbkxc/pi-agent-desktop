/**
 * EXPERIMENT ONLY: cross-process effect admission for a local POSIX filesystem.
 * No production caller, no team/runtime-control integration, no host access.
 * The caller must execute an effect at most once, only after begin succeeds.
 * A confirmed transport receipt is not evidence that a worker has stopped.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const FILE = "durable-admission.prototype.v1.json";
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_INTENTS = 4096;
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
export interface AdmissionToken extends AdmissionIdentity { epoch: number; operationId: string; reservationId: string }
type IntentStatus = "reserved" | "started" | "never-started" | "confirmed" | "uncertain";
interface Intent { operationId: string; reservationId: string; epoch: number; status: IntentStatus; receiptId: string | null }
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
function validSnapshot(value: unknown): value is AdmissionSnapshot {
  if (!object(value) || !exact(value,["schemaVersion","teamId","incarnationId","epoch","revision","state","intents"]) ||
      !validIdentity(value) || value.schemaVersion !== 1 || !counter(value.epoch) || !counter(value.revision) ||
      !["open","closing","closed"].includes(String(value.state)) || !Array.isArray(value.intents) ||
      value.intents.length > MAX_INTENTS) return false;
  const operations = new Set<string>(), reservations = new Set<string>();
  for (const i of value.intents) {
    if (!object(i) || !exact(i,["operationId","reservationId","epoch","status","receiptId"]) ||
        !validText(i.operationId) || !validText(i.reservationId) || !counter(i.epoch) || i.epoch > value.epoch ||
        !["reserved","started","never-started","confirmed","uncertain"].includes(String(i.status)) ||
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
  return object(token) && exact(token,["teamId","incarnationId","epoch","operationId","reservationId"]) &&
    validIdentity(token) && counter(token.epoch) && validText(token.operationId) && validText(token.reservationId);
}

async function fileInfo(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
async function syncDirectory(directory: string) {
  const handle = await open(directory,"r");
  try { await handle.sync(); } finally { await handle.close(); }
}

/** Exclusivity comes from atomic mkdir, not PID or age. An abandoned lock
 * intentionally blocks rather than guessing whether a delayed writer is dead.
 * Never hold this lock across an external effect or model/host await. */
async function transaction<T>(
  directory: string, timeoutMs: number,
  run: (read:()=>Promise<AdmissionSnapshot|null>, commit:(state:AdmissionSnapshot)=>Promise<void>)=>Promise<T>,
): Promise<T> {
  if (process.platform === "win32") fail("invalid","Prototype requires POSIX directory fsync; Windows not validated.");
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 5000) fail("invalid","Invalid lock timeout.");
  const dir = resolve(directory), target = join(dir,FILE), lock = target+".lock";
  const dirInfo = await fileInfo(dir);
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) fail("invalid","Expected an existing fixture directory.");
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
    const info=await fileInfo(target);
    if (!info) return null;
    if (!info.isFile() || info.isSymbolicLink() || info.nlink!==1 || info.size>MAX_BYTES) fail("invalid","Unsafe admission journal.");
    let state:unknown;
    try { state=JSON.parse(await readFile(target,"utf8")); }
    catch { fail("invalid","Unreadable admission journal."); }
    if (!validSnapshot(state)) fail("invalid","Corrupt or unsupported admission journal.");
    return state as AdmissionSnapshot;
  };
  const commit = async (state: AdmissionSnapshot) => {
    if (!validSnapshot(state)) fail("invalid","Invalid next admission state.");
    const body=JSON.stringify(state);
    if (Buffer.byteLength(body)>MAX_BYTES) fail("blocked","Admission history limit reached.");
    const temp=target+"."+randomUUID()+".tmp";
    try {
      await sameLocation();
      const handle=await open(temp,"wx",0o600);
      try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
      await sameLocation();
      await rename(temp,target);
      await syncDirectory(dir);
    } catch {
      // A write may have become visible without proven durability. Retain
      // lock as a quarantine; never report success or reissue an effect.
      poisoned=true;
      await unlink(temp).catch(()=>{});
      fail("uncertain","Admission commit uncertain; lock retained for manual reconciliation.");
    }
  };
  try { return await run(read,commit); }
  finally {
    if (!poisoned) {
      await sameLocation();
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
  const i=state.intents.find(i=>i.operationId===token.operationId && i.reservationId===token.reservationId && i.epoch===token.epoch);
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
  constructor(directory: string, identity: AdmissionIdentity, private readonly lockTimeoutMs=1000) {
    if (!directory || !validIdentity(identity)) fail("invalid","Missing fixture identity.");
    this.directory=resolve(directory);
    this.identity={teamId:identity.teamId,incarnationId:identity.incarnationId};
  }
  private run<T>(fn:(state:AdmissionSnapshot,commit:(value:AdmissionSnapshot)=>Promise<void>)=>Promise<T>, timeoutMs=this.lockTimeoutMs) {
    return transaction(this.directory,timeoutMs,async (read,commit)=>fn(requireIdentity(await read(),this.identity),commit));
  }
  initialize(): Promise<AdmissionSnapshot> {
    return transaction(this.directory,this.lockTimeoutMs,async(read,commit)=>{
      if (await read()) fail("blocked","Admission journal already exists.");
      const state:AdmissionSnapshot={schemaVersion:1,...this.identity,epoch:1,revision:1,state:"open",intents:[]};
      await commit(state); return state;
    });
  }
  inspect(): Promise<AdmissionSnapshot> { return this.run(async state=>state); }
  reserve(operationId: string, epoch: number): Promise<AdmissionToken> {
    if (!validText(operationId)) fail("invalid","Invalid operation ID.");
    return this.run(async(state,commit)=>{
      checkEpoch(state,epoch);
      if (state.state!=="open") fail("blocked","Admission is closed.");
      if (state.intents.some(i=>i.operationId===operationId)) fail("duplicate","Operation already recorded; no reissue.");
      if (state.intents.length>=MAX_INTENTS) fail("blocked","Admission history limit reached.");
      const reservationId=randomUUID();
      state.intents.push({operationId,reservationId,epoch,status:"reserved",receiptId:null});
      nextRevision(state); await commit(state);
      return {...this.identity,epoch,operationId,reservationId};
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
    if (!object(result) || (result.status==="confirmed" ? !validText(result.receiptId) :
        result.status!=="uncertain")) fail("invalid","Invalid receipt.");
    return this.run(async(state,commit)=>{
      const i=intentFor(state,token);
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
