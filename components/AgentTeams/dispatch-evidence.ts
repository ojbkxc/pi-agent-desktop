/** Durable local evidence for UI assignment admission. It is not a scheduler:
 * no replay, network calls, or manufactured acceptance. Pending records
 * survive panel navigation/reload and conservatively lock the entire ticket.
 * Only IDs and receipt classifications are retained, never prompt/output. */
import {decodeAssignmentReceiptObservation,type ReceiptObservationRequest} from "@/lib/team-contract/assignment-receipt-observation";

export type AssignmentIdentity = { incarnationId: string; leadSessionId: string };
export type AssignmentTarget = { name: string; memberId: string; expectedSessionId: string | null };
export type AssignmentOutcome = "buffered" | "woken" | "injected" | "revived";
export interface AssignmentReceiptEvidence {
  assignmentId: string;
  status: "pending" | "running" | "ended";
  updatedAt: number;
}
export type AssignmentPhase = "pending" | "uncertain" | "delivered" | "skipped" | "conflict" | "reviewed";
export interface AssignmentEvidence {
  team: string;
  identity: AssignmentIdentity;
  ticketId: string;
  rowKey: string;
  clientRequestId: string;
  action: "assign" | "reassign";
  recoverCustody?: true;
  previousAssignmentId?: string;
  target: AssignmentTarget;
  phase: AssignmentPhase;
  outcome?: AssignmentOutcome;
  receipt?: AssignmentReceiptEvidence;
  /** Explicit read-only server receipt review, not an execution or acceptance. */
  readback?: true;
}
type EvidenceStorage = Pick<Storage,"getItem"|"setItem">;
export const ASSIGNMENT_EVIDENCE_KEY = "pi-web:scoped-assignment-evidence:v1";

const nonempty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
export function validAssignmentIdentity(value: unknown): value is AssignmentIdentity {
  const item=value as AssignmentIdentity|null|undefined;
  return !!item && nonempty(item.incarnationId) && nonempty(item.leadSessionId) && item.leadSessionId !== "unknown-session";
}
export function validAssignmentTarget(value: unknown): value is AssignmentTarget {
  const item=value as AssignmentTarget|null|undefined;
  return !!item && nonempty(item.name) && nonempty(item.memberId) &&
    (item.expectedSessionId===null || nonempty(item.expectedSessionId));
}
export function evidenceScope(team: string|null, identity: unknown): string|null {
  return nonempty(team)&&validAssignmentIdentity(identity)?JSON.stringify([team,identity.incarnationId,identity.leadSessionId]):null;
}
export const evidenceRequestKey = (record: AssignmentEvidence) =>
  JSON.stringify([evidenceScope(record.team,record.identity),record.ticketId,record.clientRequestId]);
const sameOperation = (a: AssignmentEvidence,b: AssignmentEvidence) =>
  evidenceRequestKey(a)===evidenceRequestKey(b) && a.rowKey===b.rowKey && a.action===b.action && a.recoverCustody===b.recoverCustody && a.previousAssignmentId===b.previousAssignmentId &&
  a.target.name===b.target.name && a.target.memberId===b.target.memberId && a.target.expectedSessionId===b.target.expectedSessionId;
function validReceipt(raw: unknown): raw is AssignmentReceiptEvidence {
  const receipt=raw as AssignmentReceiptEvidence|null|undefined;
  return !!receipt && nonempty(receipt.assignmentId) && ["pending","running","ended"].includes(receipt.status) &&
    typeof receipt.updatedAt==="number" && Number.isFinite(receipt.updatedAt);
}
function validRecoveryRecord(item:AssignmentEvidence):boolean {
  if(item.action!=="reassign"||!nonempty(item.previousAssignmentId)||!nonempty(item.target.expectedSessionId))return false;
  const prefix=`reassign:${item.ticketId}:${item.previousAssignmentId}:`;
  if(!item.rowKey.startsWith(prefix))return false;
  const revision=item.rowKey.slice(prefix.length);
  return revision.length>0&&Number.isFinite(Number(revision))&&String(Number(revision))===revision&&
    item.receipt?.assignmentId!==item.previousAssignmentId;
}
function validRecord(raw: unknown): raw is AssignmentEvidence {
  const item=raw as AssignmentEvidence|null|undefined;
  return !!item && evidenceScope(item.team,item.identity)!==null && validAssignmentTarget(item.target) &&
    nonempty(item.ticketId) && nonempty(item.rowKey) && nonempty(item.clientRequestId) &&
    (item.action==="assign"||item.action==="reassign") &&
    (item.recoverCustody===true
      ? validRecoveryRecord(item)
      : item.recoverCustody===undefined&&item.previousAssignmentId===undefined) &&
    ["pending","uncertain","delivered","skipped","conflict","reviewed"].includes(item.phase) &&
    (item.phase==="delivered"
      ? ["buffered","woken","injected","revived"].includes(item.outcome??"")
      : item.outcome===undefined) &&
    (item.phase==="delivered"||item.phase==="skipped" ? validReceipt(item.receipt) : item.receipt===undefined) &&
    (item.readback===undefined || (item.readback===true && item.phase==="delivered"));
}
// In-flight/unknown evidence cannot disappear in this realm even if browser
// storage is externally changed between admission and response.
const volatileLocks=new Map<string,AssignmentEvidence>();
const browserStorage = (): EvidenceStorage|null => {
  try { return typeof window==="undefined"?null:window.localStorage; } catch { return null; }
};
export function readAssignmentEvidence(storage=browserStorage()): AssignmentEvidence[]|null {
  if (!storage) return null;
  try {
    const raw=storage.getItem(ASSIGNMENT_EVIDENCE_KEY);
    const decoded:unknown=raw===null?[]:JSON.parse(raw);
    if (!Array.isArray(decoded)||!decoded.every(validRecord)) return null;
    const keys=new Set(decoded.map(evidenceRequestKey));
    if(keys.size!==decoded.length)return null;
    for(const [key,lock] of volatileLocks){
      const existing=decoded.find(item=>evidenceRequestKey(item)===key);
      if(existing&&!sameOperation(existing,lock))return null;
      if(!existing)decoded.push({...lock,phase:"uncertain",outcome:undefined});
    }
    return decoded;
  } catch { return null; }
}
function write(records: AssignmentEvidence[],storage: EvidenceStorage): boolean {
  try {storage.setItem(ASSIGNMENT_EVIDENCE_KEY,JSON.stringify(records));return true;}catch{return false;}
}

// Subscriber notifications are synchronous for this JS realm; storage events
// also refresh other tabs. Cross-tab exact-once is still the backend's job.
const listeners=new Set<()=>void>();
const running=new Set<string>();
export function isEvidenceRunning(record: AssignmentEvidence): boolean {
  return running.has(evidenceRequestKey(record));
}
export function subscribeAssignmentEvidence(listener:()=>void):()=>void {
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}
function changed(){for(const callback of listeners)callback();}
/** Unknown admission locks the whole ticket, not only its old suggestion key.
 * A known, completed delivery locks the exact proposal, not its future
 * explicitly reviewed reassign operation. Conflict needs an explicit reread. */
export function blockingEvidence(records: readonly AssignmentEvidence[],scope: string,ticketId: string,rowKey: string):AssignmentEvidence|undefined {
  const related=records.filter(r=>evidenceScope(r.team,r.identity)===scope&&r.ticketId===ticketId);
  return related.find(r=>r.phase==="pending"||r.phase==="uncertain"||r.phase==="conflict") ??
    related.find(r=>r.rowKey===rowKey&&(r.phase==="delivered"||r.phase==="skipped"));
}
export function beginAssignmentEvidence(record: AssignmentEvidence,storage=browserStorage()):boolean {
  if(!storage || record.phase!=="pending" || !validRecord(record))return false;
  const scope=evidenceScope(record.team,record.identity)!;
  const records=readAssignmentEvidence(storage);
  if (!records || blockingEvidence(records,scope,record.ticketId,record.rowKey) ||
      records.some(r=>evidenceRequestKey(r)===evidenceRequestKey(record)))return false;
  // Persist before network effect; if storage is denied or quota exhausted,
  // fail closed rather than falling through to an unscoped/volatile request.
  if (!write([...records,record],storage))return false;
  const verified=readAssignmentEvidence(storage)?.find(r=>sameOperation(r,record)&&r.phase==="pending");
  if(!verified)return false;
  running.add(evidenceRequestKey(record));
  volatileLocks.set(evidenceRequestKey(record),record);
  changed();
  return true;
}
export function finishAssignmentEvidence(
  record: AssignmentEvidence,
  phase: "uncertain"|"delivered"|"skipped"|"conflict",
  outcome?: AssignmentOutcome,
  storage=browserStorage(),
  receipt?: AssignmentReceiptEvidence,
):boolean {
  const key=evidenceRequestKey(record);
  running.delete(key);
  if(volatileLocks.has(key))volatileLocks.set(key,{...record,phase:"uncertain",outcome:undefined});
  try {
    if(!storage)return false;
    const records=readAssignmentEvidence(storage);
    if(!records)return false;
    const index=records.findIndex(r=>sameOperation(r,record)&&r.phase==="pending");
    if(index<0){
      // A missing/cleared journal cannot prove success. Restore an unknown
      // lock if possible without replacing any unrelated entry.
      if(records.some(r=>sameOperation(r,record)&&r.phase==="uncertain"))write(records,storage);
      else if(!records.some(r=>evidenceRequestKey(r)===key))write([...records,{...record,phase:"uncertain",outcome:undefined}],storage);
      return false;
    }
    const next={...records[index],phase,...(outcome?{outcome}:{}),...(receipt?{receipt}:{})};
    if(!validRecord(next))return false;
    records[index]=next;
    const saved=write(records,storage);
    if(saved)volatileLocks.delete(key);
    return saved;
  }finally{changed();}
}
/** User-authorized, successful refresh releases only this exact definite
 * scope-conflict receipt; unknown/pending cannot be cleared by refreshing. */
export function reviewAssignmentConflict(record:AssignmentEvidence,storage=browserStorage()):boolean {
  if(!storage)return false;
  const records=readAssignmentEvidence(storage);
  if(!records)return false;
  const i=records.findIndex(r=>sameOperation(r,record)&&r.phase==="conflict");
  if(i<0)return false;
  records[i]={...records[i],phase:"reviewed"};
  const saved=write(records,storage);
  if(saved)changed();
  return saved;
}


export function observationRequest(record:AssignmentEvidence):ReceiptObservationRequest {
  return {team:record.team,ticketId:record.ticketId,clientRequestId:record.clientRequestId,action:record.action,rowKey:record.rowKey,
    ...(record.recoverCustody?{recoverCustody:true as const}:{}),identity:{...record.identity},target:{...record.target}};
}
/** Reconciliation is a local journal CAS based only on an exact server
 * readback. Unknown/failed/missing, a live pending POST or mismatched
 * receipt never clears the whole-ticket hold. */
export function reconcileAssignmentEvidence(record:AssignmentEvidence,payload:unknown,storage=browserStorage()):boolean {
  if(!storage||isEvidenceRunning(record))return false;
  const observed=decodeAssignmentReceiptObservation(payload,observationRequest(record));
  if(!observed||observed.state!=="confirmed"||(record.recoverCustody&&observed.receipt.assignmentId===record.previousAssignmentId))return false;
  const records=readAssignmentEvidence(storage);
  if(!records)return false;
  const i=records.findIndex(r=>sameOperation(r,record)&&(r.phase==="uncertain"||r.phase==="pending"));
  if(i<0)return false;
  const next:AssignmentEvidence={...records[i],phase:"delivered",outcome:observed.outcome,receipt:observed.receipt,readback:true};
  if(!validRecord(next))return false;
  records[i]=next;
  if(!write(records,storage))return false;
  const verified=readAssignmentEvidence(storage)?.find(r=>sameOperation(r,next)&&r.readback===true&&
    r.phase==="delivered"&&r.outcome===next.outcome&&r.receipt?.assignmentId===next.receipt?.assignmentId&&
    r.receipt?.status===next.receipt?.status&&r.receipt?.updatedAt===next.receipt?.updatedAt);
  if(!verified)return false;
  volatileLocks.delete(evidenceRequestKey(record));
  changed();
  return true;
}
