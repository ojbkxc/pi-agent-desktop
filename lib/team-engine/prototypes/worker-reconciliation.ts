/**
 * Read-only operator reconciliation for the isolated durable admission prototype.
 * No host/worker command, scheduler, persistence mutation or replay mechanism.
 * The caller must independently acquire the receipt bytes and pin their digest
 * through its trusted evidence channel. Digest comparison is integrity/
 * correlation, not cryptographic proof of source authenticity.
 */
import {createHash} from "node:crypto";
import {classifyWorkerAdmission,canonicalAdmissionJson,type WorkerAdmissionQuery,type WorkerAdmissionView} from "./worker-admission-view";
import {isAdmissionWorkerTarget,sameAdmissionWorkerTarget,type AdmissionWorkerTarget} from "./durable-admission";

export type IndependentReceiptEvidence = WorkerAdmissionQuery & {
  source:"transport-readback";
  evidenceId:string;
} & ({receiptState:"confirmed";receiptId:string}|{receiptState:"uncertain";receiptId:null});

type JournalView=Exclude<WorkerAdmissionView,{status:"rejected"}>;
type Subject={
  teamId:string;incarnationId:string;observedEpoch:number;observedRevision:number;
  intentEpoch:number;operationId:string;workerTarget:AdmissionWorkerTarget;
};
type ReportBasis={
  schemaVersion:1;subject:Subject;journalStatus:JournalView["status"];
};
export type WorkerReconciliationReport =
  | {schemaVersion:1;status:"rejected";reason:Extract<WorkerAdmissionView,{status:"rejected"}>["reason"]}
  | (ReportBasis & {status:"ambiguous";reason:
      "proof_missing"|"proof_invalid"|"proof_digest_mismatch"|"proof_observation_stale"|"proof_scope_mismatch"|
      "proof_uncertain"|"receipt_conflict"|"proof_contradicts_not_begun";proofDigest:null|string;nextAction:"inspect-evidence"})
  | (ReportBasis & {status:"reconcile-only";reason:"external_confirmed_journal_unresolved";proofDigest:string;nextAction:"inspect-evidence"})
  | (ReportBasis & {status:"correlated";reason:"exact_recorded_receipt";proofDigest:string;nextAction:"read-recorded-receipt"});

function exact(value:unknown,keys:readonly string[]):value is Record<string,unknown>{
  return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&
    keys.every(key=>Object.hasOwn(value,key));
}
const id=(value:unknown):value is string=>typeof value==="string"&&value.length>0&&value.length<=128&&!!value.trim();
const counter=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=1;
const hexDigest=(value:unknown):value is string=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
function parseProof(value:unknown):IndependentReceiptEvidence|null{
  if(!exact(value,["schemaVersion","teamId","incarnationId","observedEpoch","observedRevision","intentEpoch",
    "operationId","reservationId","workerTarget","source","evidenceId","receiptState","receiptId"])||
    value.schemaVersion!==1||value.source!=="transport-readback"||!id(value.evidenceId)||
    !id(value.teamId)||!id(value.incarnationId)||!counter(value.observedEpoch)||!counter(value.observedRevision)||
    !counter(value.intentEpoch)||value.intentEpoch>value.observedEpoch||!id(value.operationId)||!id(value.reservationId)||
    !isAdmissionWorkerTarget(value.workerTarget)||
    (value.receiptState==="confirmed"?!id(value.receiptId):value.receiptState!=="uncertain"||value.receiptId!==null))return null;
  return value as unknown as IndependentReceiptEvidence;
}

/** Compare original intent scope and current observation scope independently.
 * Never accept a digest embedded in the candidate itself. A matching external
 * receipt against unknown journal state is evidence for an operator only; it
 * must not promote the journal, release capacity, or authorize retry.
 */
export function reconcileWorkerAdmission(
  snapshotJson:unknown,
  queryJson:unknown,
  independentReceiptJson:unknown=null,
  independentlyPinnedDigest:unknown=null,
):WorkerReconciliationReport{
  const view=classifyWorkerAdmission(snapshotJson,queryJson);
  if(view.status==="rejected")return {schemaVersion:1,status:"rejected",reason:view.reason};
  const subject:Subject={
    teamId:view.teamId,incarnationId:view.incarnationId,observedEpoch:view.observedEpoch,observedRevision:view.observedRevision,
    intentEpoch:view.intentEpoch,operationId:view.operationId,workerTarget:{...view.workerTarget},
  };
  // Do not echo raw proof, source IDs, receipt IDs, or the reservation token
  // in the UI-oriented report. Only the pinned evidence digest is returned.
  const basis:ReportBasis={schemaVersion:1,subject,journalStatus:view.status};
  const ambiguous=(reason:Extract<WorkerReconciliationReport,{status:"ambiguous"}>["reason"],proofDigest:string|null=null):
    WorkerReconciliationReport=>({...basis,status:"ambiguous",reason,proofDigest,nextAction:"inspect-evidence"});
  if(independentReceiptJson===null&&independentlyPinnedDigest===null)return ambiguous("proof_missing");
  if(!hexDigest(independentlyPinnedDigest))return ambiguous("proof_invalid");
  let proof:IndependentReceiptEvidence|null;
  try{proof=parseProof(canonicalAdmissionJson(independentReceiptJson,4096));}
  catch{return ambiguous("proof_invalid");}
  if(!proof||typeof independentReceiptJson!=="string")return ambiguous("proof_invalid");
  const actualDigest=createHash("sha256").update(independentReceiptJson).digest("hex");
  if(actualDigest!==independentlyPinnedDigest)return ambiguous("proof_digest_mismatch");
  if(proof.teamId!==view.teamId||proof.incarnationId!==view.incarnationId||proof.intentEpoch!==view.intentEpoch||
    proof.operationId!==view.operationId||proof.reservationId!==view.reservationId||
    !sameAdmissionWorkerTarget(proof.workerTarget,view.workerTarget))return ambiguous("proof_scope_mismatch",actualDigest);
  if(proof.observedEpoch!==view.observedEpoch||proof.observedRevision!==view.observedRevision)
    return ambiguous("proof_observation_stale",actualDigest);
  if(proof.receiptState==="uncertain")return ambiguous("proof_uncertain",actualDigest);
  if(view.status==="reconcile-only")return ambiguous("proof_contradicts_not_begun",actualDigest);
  if(view.status==="settled"){
    if(proof.receiptId!==view.receiptId)return ambiguous("receipt_conflict",actualDigest);
    return {...basis,status:"correlated",reason:"exact_recorded_receipt",proofDigest:actualDigest,nextAction:"read-recorded-receipt"};
  }
  return {...basis,status:"reconcile-only",reason:"external_confirmed_journal_unresolved",proofDigest:actualDigest,nextAction:"inspect-evidence"};
}
