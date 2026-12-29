/**
 * Read-only synthetic worker admission view. No dispatcher, scheduler, host
 * call, or command/effect capability. The durable journal is authoritative;
 * a successful classification is NOT permission to invoke an effect.
 */
import {
  ADMISSION_MAX_BYTES,ADMISSION_MAX_INTENTS,ADMISSION_MAX_UNRESOLVED,
  isAdmissionSnapshot,isAdmissionWorkerTarget,sameAdmissionWorkerTarget,
  type AdmissionIdentity,type AdmissionWorkerTarget,
} from "./durable-admission";

export interface WorkerAdmissionQuery extends AdmissionIdentity {
  schemaVersion:1;
  /** Exact currently reviewed journal coordinates. */
  observedEpoch:number;
  observedRevision:number;
  /** Exact original operation coordinates, never a reusable member name. */
  intentEpoch:number;
  operationId:string;
  reservationId:string;
  workerTarget:AdmissionWorkerTarget;
}
type Pressure={
  unresolved:number;reserved:number;started:number;uncertain:number;
  maxUnresolved:number;historyCount:number;historyLimit:number;saturated:boolean;
};
type Evidence={
  teamId:string;incarnationId:string;observedEpoch:number;observedRevision:number;
  intentEpoch:number;operationId:string;reservationId:string;workerTarget:AdmissionWorkerTarget;
  pressure:Pressure;
};
export type WorkerAdmissionView =
  | {status:"rejected";reason:"invalid_input"|"scope_changed"|"operation_not_found"|"target_mismatch"}
  | (Evidence & {status:"reconcile-only";reason:"reserved_not_started"|"fenced_never_started";nextAction:"inspect";receiptId:null})
  | (Evidence & {status:"started";reason:"durable_begin_only";nextAction:"wait-or-reconcile";receiptId:null})
  | (Evidence & {status:"unknown";reason:"unconfirmed_prior_epoch"|"uncertain_receipt";nextAction:"reconcile";receiptId:null})
  | (Evidence & {status:"settled";reason:"confirmed_receipt";nextAction:"read-receipt";receiptId:string});

function exact(value:unknown,keys:readonly string[]):value is Record<string,unknown>{
  return value!==null&&typeof value==="object"&&!Array.isArray(value)&&
    Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
}
const id=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=128&&!!value.trim();
const counter=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=1;
export function canonicalAdmissionJson(input:unknown,cap:number):unknown{
  // Accept serialized bytes only, never invoke a getter/toJSON on caller
  // objects. Reject duplicate keys, alias spellings and noncanonical numbers:
  // the prototype emits exactly JSON.stringify of its validated snapshot.
  if(typeof input!=="string"||input.length>cap||Buffer.byteLength(input)>cap)throw Error();
  const decoded:unknown=JSON.parse(input);
  if(JSON.stringify(decoded)!==input)throw Error();
  return decoded;
}
function parseQuery(raw:unknown):WorkerAdmissionQuery|null{
  if(!exact(raw,["schemaVersion","teamId","incarnationId","observedEpoch","observedRevision","intentEpoch","operationId","reservationId","workerTarget"])||
      raw.schemaVersion!==1||!id(raw.teamId)||!id(raw.incarnationId)||!counter(raw.observedEpoch)||!counter(raw.observedRevision)||
      !counter(raw.intentEpoch)||raw.intentEpoch>raw.observedEpoch||!id(raw.operationId)||!id(raw.reservationId)||
      !isAdmissionWorkerTarget(raw.workerTarget))return null;
  return raw as unknown as WorkerAdmissionQuery;
}

/** Only reviewed exact current snapshot + original scoped token can produce
 * an observation. Old/unbound/missing identities never trigger fallback.
 * "started" means durable begin, not that the worker or transport ran.
 * No branch may replay work, reserve a new operation, or change the journal.
 */
export function classifyWorkerAdmission(snapshotJson:unknown,queryJson:unknown):WorkerAdmissionView{
  try{
    const snapshot=canonicalAdmissionJson(snapshotJson,ADMISSION_MAX_BYTES);
    const query=parseQuery(canonicalAdmissionJson(queryJson,4096));
    if(!isAdmissionSnapshot(snapshot)||!query)return {status:"rejected",reason:"invalid_input"};
    if(snapshot.teamId!==query.teamId||snapshot.incarnationId!==query.incarnationId||
        snapshot.epoch!==query.observedEpoch||snapshot.revision!==query.observedRevision)
      return {status:"rejected",reason:"scope_changed"};
    const intent=snapshot.intents.find(i=>i.operationId===query.operationId);
    if(!intent)return {status:"rejected",reason:"operation_not_found"};
    if(intent.epoch!==query.intentEpoch||intent.reservationId!==query.reservationId||
        !intent.workerTarget||!sameAdmissionWorkerTarget(intent.workerTarget,query.workerTarget))
      return {status:"rejected",reason:"target_mismatch"};
    let reserved=0,started=0,uncertain=0;
    for(const record of snapshot.intents){
      if(record.status==="reserved")reserved++;
      else if(record.status==="started")started++;
      else if(record.status==="uncertain")uncertain++;
    }
    const unresolved=reserved+started+uncertain;
    const evidence:Evidence={
      teamId:snapshot.teamId,incarnationId:snapshot.incarnationId,observedEpoch:snapshot.epoch,observedRevision:snapshot.revision,
      intentEpoch:intent.epoch,operationId:intent.operationId,reservationId:intent.reservationId,workerTarget:{...intent.workerTarget},
      pressure:{unresolved,reserved,started,uncertain,maxUnresolved:ADMISSION_MAX_UNRESOLVED,historyCount:snapshot.intents.length,
        historyLimit:ADMISSION_MAX_INTENTS,saturated:unresolved>=ADMISSION_MAX_UNRESOLVED||snapshot.intents.length>=ADMISSION_MAX_INTENTS},
    };
    switch(intent.status){
      case "reserved":return {...evidence,status:"reconcile-only",reason:"reserved_not_started",nextAction:"inspect",receiptId:null};
      case "never-started":return {...evidence,status:"reconcile-only",reason:"fenced_never_started",nextAction:"inspect",receiptId:null};
      case "started":
        return snapshot.state==="open"&&intent.epoch===snapshot.epoch
          ? {...evidence,status:"started",reason:"durable_begin_only",nextAction:"wait-or-reconcile",receiptId:null}
          : {...evidence,status:"unknown",reason:"unconfirmed_prior_epoch",nextAction:"reconcile",receiptId:null};
      case "uncertain":return {...evidence,status:"unknown",reason:"uncertain_receipt",nextAction:"reconcile",receiptId:null};
      case "confirmed":
        if(intent.receiptId===null)return {status:"rejected",reason:"invalid_input"};
        return {...evidence,status:"settled",reason:"confirmed_receipt",nextAction:"read-receipt",receiptId:intent.receiptId};
    }
  }catch{return {status:"rejected",reason:"invalid_input"};}
}
