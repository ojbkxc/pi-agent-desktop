/** Historical durable reconciliation evidence only. No host, lifecycle
 * registry, session files, mutation or retries. Legacy v1 records did not bind
 * physical directory/plan identity and cannot prove a lost response. */
import {openScopedStartRecoveryEvidence} from "./start-recovery-scope";
import {ScopedTeamObservationChanged} from "./scoped-team-observation";
import {decodeStartRecoveryReconcileReceipt,validStartEvidenceId,validStartRecoveryReconcileRequest,
  type StartRecoveryReconcileReceipt,type StartRecoveryReconcileRequest} from "./member-start-recovery";

const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const onlyKeys=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).every(key=>keys.includes(key));
export class StartRecoveryReceiptUnconfirmed extends Error {}

export async function readStartRecoveryReconcileReceipt(request:StartRecoveryReconcileRequest):Promise<StartRecoveryReconcileReceipt>{
  if(!validStartRecoveryReconcileRequest(request))throw new StartRecoveryReceiptUnconfirmed();
  const {reader,config,rawName,planId,rosterRows,lead,originalDirectory,directoryIdentity}=
    await openScopedStartRecoveryEvidence(request);
  const target=request.target;
  const names=new Set<string>(),ids=new Set<string>();
  let selected:Record<string,unknown>|undefined;
  for(const member of rosterRows){
    if(!obj(member)||!validStartEvidenceId(member.name)||!validStartEvidenceId(member.agentId)||
      names.has(member.name.toLowerCase())||ids.has(member.agentId))throw new StartRecoveryReceiptUnconfirmed();
    names.add(member.name.toLowerCase());ids.add(member.agentId);
    if(member.name===target.name&&member.agentId===target.memberId)selected=member;
    else if(obj(member.scopedStartReconciliation)&&member.scopedStartReconciliation.reconciliationKey===request.reconciliationKey)
      throw new StartRecoveryReceiptUnconfirmed(); // duplicate copied receipt in same roster
  }
  if(!selected||selected.name==="team-lead"||selected.agentId===config.leadAgentId||
    selected.sessionId===lead||Object.hasOwn(selected,"scopedStartIntent"))throw new StartRecoveryReceiptUnconfirmed();
  const record=selected.scopedStartReconciliation;
  if(!obj(record)||record.version!==2||record.action!=="reconcile-start"||
    !onlyKeys(record,["version","action","identity","scope","target","originalIntent","reconciliationKey","reconciledAt"])||
    !obj(record.scope)||!onlyKeys(record.scope,["directoryIdentity","rawTeamName","planId"])||
    record.scope.directoryIdentity!==originalDirectory||record.scope.rawTeamName!==rawName||record.scope.planId!==planId)
    throw new StartRecoveryReceiptUnconfirmed();
  const intent=record.originalIntent;
  if(!obj(intent)||!onlyKeys(intent,["version","agentId","admittedAt","receipt"])||intent.version!==1||
    intent.agentId!==target.memberId||intent.admittedAt!==target.admittedAt||!obj(intent.receipt)||
    !onlyKeys(intent.receipt,["sessionId","executionId","observedAt","sessionFileSha256"])||
    intent.receipt.sessionId!==target.sessionId||intent.receipt.executionId!==target.executionId||
    intent.receipt.observedAt!==target.observedAt||
    (intent.receipt.sessionFileSha256!==undefined&&(typeof intent.receipt.sessionFileSha256!=="string"||
      !/^[a-f0-9]{64}$/.test(intent.receipt.sessionFileSha256))))throw new StartRecoveryReceiptUnconfirmed();
  // Validate the exact stored acknowledgement, then project only the public
  // receipt fields. Neither absence of marker nor successful later activity
  // is a substitute for this record.
  const receipt=decodeStartRecoveryReconcileReceipt({team:request.team,identity:record.identity,target:record.target,
    reconciliationKey:record.reconciliationKey,action:record.action,status:"reconciled",reconciledAt:record.reconciledAt},request);
  if(!receipt)throw new StartRecoveryReceiptUnconfirmed();
  await reader.verify();
  if(await directoryIdentity()!==originalDirectory)throw new ScopedTeamObservationChanged();
  return receipt;
}
