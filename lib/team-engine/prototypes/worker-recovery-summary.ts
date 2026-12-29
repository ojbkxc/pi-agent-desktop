/** Bounded, deterministic, read-only aggregate of durable intent evidence.
 * Per-worker rows are exact worker/session/generation groups, not display
 * names. Receipt progress is NOT task/plan completion. No content/token echo.
 */
import {canonicalAdmissionJson} from "./worker-admission-view";
import {
  ADMISSION_MAX_BYTES,ADMISSION_MAX_INTENTS,ADMISSION_MAX_UNRESOLVED,isAdmissionSnapshot,
  type AdmissionIdentity,type AdmissionSnapshot,type AdmissionWorkerTarget,
} from "./durable-admission";

export interface WorkerRecoverySummaryQuery extends AdmissionIdentity {
  schemaVersion:1;observedEpoch:number;observedRevision:number;offset:number;limit:number;
}
export interface WorkerRecoveryCounts {
  total:number;reserved:number;durableBegin:number;priorEpochUnknown:number;uncertain:number;
  confirmedReceipts:number;neverStarted:number;
}
export interface WorkerRecoveryRow {
  workerTarget:AdmissionWorkerTarget;counts:WorkerRecoveryCounts;
  status:"needs-reconciliation"|"admission-pending"|"receipt-only"|"fenced-only"|"terminal-mixed";
}
export type WorkerRecoverySummary =
 | {schemaVersion:1;status:"rejected";reason:"invalid_input"|"scope_changed"|"invalid_page"}
 | (AdmissionIdentity & {
   schemaVersion:1;status:"ready";observedEpoch:number;observedRevision:number;admissionState:AdmissionSnapshot["state"];
   counts:WorkerRecoveryCounts;unbound:WorkerRecoveryCounts;
   capacity:{unresolved:number;maxUnresolved:number;history:number;historyLimit:number;saturated:boolean};
   receiptProgress:{confirmedReceipts:number;totalIntents:number;percentage:number|null};
   workerTargets:number;offset:number;limit:number;nextOffset:number|null;rows:WorkerRecoveryRow[];
 });
const count=():WorkerRecoveryCounts=>({total:0,reserved:0,durableBegin:0,priorEpochUnknown:0,uncertain:0,confirmedReceipts:0,neverStarted:0});
function tally(out:WorkerRecoveryCounts,intent:AdmissionSnapshot["intents"][number],snapshot:AdmissionSnapshot){
  out.total++;
  switch(intent.status){
    case "reserved":out.reserved++;break;
    case "started":
      if(snapshot.state==="open"&&snapshot.epoch===intent.epoch)out.durableBegin++;
      else out.priorEpochUnknown++;
      break;
    case "uncertain":out.uncertain++;break;
    case "confirmed":out.confirmedReceipts++;break;
    case "never-started":out.neverStarted++;break;
  }
}
function rowStatus(counts:WorkerRecoveryCounts):WorkerRecoveryRow["status"]{
  if(counts.priorEpochUnknown||counts.uncertain)return "needs-reconciliation";
  if(counts.reserved||counts.durableBegin)return "admission-pending";
  return counts.confirmedReceipts&&counts.neverStarted?"terminal-mixed":counts.confirmedReceipts?"receipt-only":"fenced-only";
}
const id=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=128&&!!value.trim();
const int=(value:unknown,min:number,max:number)=>Number.isSafeInteger(value)&&Number(value)>=min&&Number(value)<=max;
function queryFor(raw:unknown):WorkerRecoverySummaryQuery|null{
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return null;
  const q=raw as Record<string,unknown>;
  const keys=["schemaVersion","teamId","incarnationId","observedEpoch","observedRevision","offset","limit"];
  if(Object.keys(q).length!==keys.length||!keys.every(key=>Object.hasOwn(q,key))||q.schemaVersion!==1||
    !id(q.teamId)||!id(q.incarnationId)||!int(q.observedEpoch,1,Number.MAX_SAFE_INTEGER)||!int(q.observedRevision,1,Number.MAX_SAFE_INTEGER)||
    !int(q.offset,0,ADMISSION_MAX_INTENTS)||!int(q.limit,1,64))return null;
  return q as unknown as WorkerRecoverySummaryQuery;
}
const lexical=(a:string,b:string)=>a<b?-1:a>b?1:0;

/** Pagination never hides overall unresolved/unbound totals. A page token is
 * just exact snapshot epoch/revision + offset; a later mutation invalidates
 * it instead of combining different generations. */
export function summarizeWorkerRecovery(snapshotJson:unknown,queryJson:unknown):WorkerRecoverySummary {
  try{
    const snapshot=canonicalAdmissionJson(snapshotJson,ADMISSION_MAX_BYTES),query=queryFor(canonicalAdmissionJson(queryJson,4096));
    if(!isAdmissionSnapshot(snapshot)||!query)return {schemaVersion:1,status:"rejected",reason:"invalid_input"};
    if(snapshot.teamId!==query.teamId||snapshot.incarnationId!==query.incarnationId||
      snapshot.epoch!==query.observedEpoch||snapshot.revision!==query.observedRevision)
      return {schemaVersion:1,status:"rejected",reason:"scope_changed"};
    const counts=count(),unbound=count(),groups=new Map<string,{workerTarget:AdmissionWorkerTarget;counts:WorkerRecoveryCounts}>();
    for(const intent of snapshot.intents){
      tally(counts,intent,snapshot);
      if(!intent.workerTarget){tally(unbound,intent,snapshot);continue;}
      const {workerId,sessionId,generation}=intent.workerTarget;
      const key=JSON.stringify([workerId,sessionId,generation]);
      let group=groups.get(key);
      if(!group){group={workerTarget:{workerId,sessionId,generation},counts:count()};groups.set(key,group);}
      tally(group.counts,intent,snapshot);
    }
    const targets=[...groups.values()].sort((a,b)=>
      lexical(a.workerTarget.workerId,b.workerTarget.workerId)||lexical(a.workerTarget.sessionId,b.workerTarget.sessionId)||
      a.workerTarget.generation-b.workerTarget.generation);
    if(query.offset>targets.length||(query.offset===targets.length&&targets.length>0))
      return {schemaVersion:1,status:"rejected",reason:"invalid_page"};
    const unresolved=counts.reserved+counts.durableBegin+counts.priorEpochUnknown+counts.uncertain;
    const rows=targets.slice(query.offset,query.offset+query.limit).map(row=>({...row,status:rowStatus(row.counts)}));
    return {schemaVersion:1,status:"ready",teamId:snapshot.teamId,incarnationId:snapshot.incarnationId,
      observedEpoch:snapshot.epoch,observedRevision:snapshot.revision,admissionState:snapshot.state,counts,unbound,
      capacity:{unresolved,maxUnresolved:ADMISSION_MAX_UNRESOLVED,history:counts.total,historyLimit:ADMISSION_MAX_INTENTS,
        saturated:unresolved>=ADMISSION_MAX_UNRESOLVED||counts.total>=ADMISSION_MAX_INTENTS},
      receiptProgress:{confirmedReceipts:counts.confirmedReceipts,totalIntents:counts.total,
        percentage:counts.total===0?null:Math.floor(counts.confirmedReceipts*100/counts.total)},
      workerTargets:targets.length,offset:query.offset,limit:query.limit,
      nextOffset:query.offset+rows.length<targets.length?query.offset+rows.length:null,rows};
  }catch{return {schemaVersion:1,status:"rejected",reason:"invalid_input"};}
}
