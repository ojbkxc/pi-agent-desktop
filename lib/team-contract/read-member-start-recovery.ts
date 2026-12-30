/** Bounded scoped metadata and optional exact in-memory host observation.
 * No legacy host.get, registry creation, session-file open, effects, marker
 * deletion, or implicit permission to retry. */
import {createHash} from "node:crypto";
import {join} from "node:path";
import {UNKNOWN_LEAD_SESSION} from "../agent-teams-swimlane-store";
import {openScopedStartRecoveryEvidence} from "./start-recovery-scope";
import {ScopedTeamObservationChanged} from "./scoped-team-observation";
import {getInjectedHost} from "../team-engine/teamHost";
import {teamExecutionDecision} from "../team-engine/teamExecutionGate";
import {MAX_START_RECOVERY_CANDIDATES,validStartEvidenceId,validStartEvidenceTime,validStartExecutionId,
  validStartRecoveryCandidate,type StartRecoveryCandidate,type StartRecoveryObservation,type StartRecoveryRequest} from "./member-start-recovery";

const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const digest=(v:string)=>createHash("sha256").update(v).digest("hex");
const onlyKeys=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).every(key=>keys.includes(key));

export async function readStartRecoveryObservation(request:StartRecoveryRequest):Promise<StartRecoveryObservation>{
  const {reader,dir,config,rawName,planId,rosterRows,lead,originalDirectory,directoryIdentity}=
    await openScopedStartRecoveryEvidence(request);
  const roster:Record<string,unknown>[]=[];
  const names=new Set<string>(),ids=new Set<string>();
  for(const member of rosterRows){
    if(!obj(member)||!validStartEvidenceId(member.name)||!validStartEvidenceId(member.agentId)||
      names.has(member.name.toLowerCase())||ids.has(member.agentId))throw Error("Ambiguous roster");
    names.add(member.name.toLowerCase());ids.add(member.agentId);
    if(!Object.hasOwn(member,"scopedStartIntent"))continue;
    if(member.name.toLowerCase()==="team-lead"||member.agentId===config.leadAgentId||
      member.sessionId===lead)throw Error("Invalid pending member identity");
    roster.push(member);
  }
  if(roster.length>MAX_START_RECOVERY_CANDIDATES)throw Error("Pending start inventory bound exceeded");
  const lifecycle=roster.length?await reader.json(join(dir,"lifecycle.json")):null;
  if(lifecycle!==null&&(!obj(lifecycle)||(lifecycle.version!==undefined&&lifecycle.version!==1)||!obj(lifecycle.members)))
    throw Error("Lifecycle evidence unavailable");
  const members:Record<string,unknown>=obj(lifecycle)&&obj(lifecycle.members)?lifecycle.members:{};
  let recoveryRuntime:unknown=null,recoveryGate=false;
  // No runtime mutation. Read the same exact epoch as the admission gate;
  // unavailable/paused/closing evidence only withholds the review key.
  if(roster.length)try{
    recoveryRuntime=await reader.json(join(dir,"runtime-control.json"));
    const locked=await reader.directory(join(dir,"runtime-control.json.lock"));
    recoveryGate=!locked&&(await teamExecutionDecision(rawName,"start",{},dir)).allowed;
  }catch{/* no key if runtime proof cannot be read */}
  const candidates:StartRecoveryCandidate[]=roster.map(member=>{
    const row:StartRecoveryCandidate={name:String(member.name),memberId:String(member.agentId),
      admittedAt:null,status:"blocked",reasonCode:"marker_invalid"};
    const marker=member.scopedStartIntent;
    if(!obj(marker)||!onlyKeys(marker,["version","agentId","admittedAt","receipt"])||marker.version!==1||
       marker.agentId!==member.agentId||!validStartEvidenceTime(marker.admittedAt))return row;
    const receipt=marker.receipt;
    if(receipt===undefined)return {...row,admittedAt:marker.admittedAt,reasonCode:"start_receipt_missing"};
    if(!obj(receipt)||!onlyKeys(receipt,["sessionId","executionId","observedAt","sessionFileSha256"])||
       !validStartEvidenceId(receipt.sessionId)||receipt.sessionId===lead||receipt.sessionId===UNKNOWN_LEAD_SESSION||
       !validStartExecutionId(receipt.executionId)||!validStartEvidenceTime(receipt.observedAt)||receipt.observedAt<marker.admittedAt||
       (receipt.sessionFileSha256!==undefined&&(typeof receipt.sessionFileSha256!=="string"||!/^[a-f0-9]{64}$/.test(receipt.sessionFileSha256))))return row;
    const evidence:StartRecoveryCandidate={...row,admittedAt:marker.admittedAt,reasonCode:"registration_missing",
      receipt:{sessionId:receipt.sessionId,executionId:receipt.executionId,observedAt:receipt.observedAt}};
    const entry=members[row.name];
    if(entry===undefined)return evidence;
    if(!obj(entry)||entry.name!==row.name||entry.sessionId!==receipt.sessionId||entry.executionId!==receipt.executionId||
       Object.entries(members).some(([name,other])=>name!==row.name&&obj(other)&&
         (other.sessionId===receipt.sessionId||other.executionId===receipt.executionId))||
       !Number.isSafeInteger(entry.generation)||Number(entry.generation)<1||
       !["idle","running","parked","aborted"].includes(String(entry.status))||
       entry.completionEvidenceInvalid!==undefined||entry.scopedReviveIntent!==undefined||entry.scopedReviveIntentInvalid!==undefined||
       (receipt.sessionFileSha256!==undefined&&(typeof entry.sessionFile!=="string"||digest(entry.sessionFile)!==receipt.sessionFileSha256)))
      return {...evidence,reasonCode:"registration_mismatch"};
    // Matching persisted registration is not independent live host proof.
    // After durable metadata verification, optionally observe the exact active
    // controller execution in memory. Never open sessions or infer authority.
    return {...evidence,reasonCode:"host_proof_unavailable",registration:{
      sessionId:receipt.sessionId,executionId:receipt.executionId,generation:Number(entry.generation),
      status:entry.status as NonNullable<StartRecoveryCandidate["registration"]>["status"]}};
  });
  if(!candidates.every(validStartRecoveryCandidate))throw Error("Pending start evidence unavailable");
  await reader.verify();
  if(await directoryIdentity()!==originalDirectory)throw new ScopedTeamObservationChanged();
  // The narrow owned host proof port is synchronous and memory-only. Sample
  // it after verifying the on-disk scope; no get()/disk fallback or new host.
  const host=getInjectedHost();
  for(const row of candidates){
    if(!row.receipt||!host?.observeActiveExecution)continue;
    try{
      const target={teamName:rawName,agentName:row.name,sessionId:row.receipt.sessionId,executionId:row.receipt.executionId};
      const observed=host.observeActiveExecution(target);
      if(!observed||observed.teamName!==target.teamName||observed.agentName!==target.agentName||
        observed.sessionId!==target.sessionId||observed.executionId!==target.executionId||
        !["queued","starting","running"].includes(observed.status))continue;
      row.hostObservation={sessionId:observed.sessionId,executionId:observed.executionId,status:observed.status};
      if(row.reasonCode==="host_proof_unavailable")row.reasonCode="host_observation_confirmed";
      const registration=members[row.name],rosterEntry=roster.find(member=>member.name===row.name&&member.agentId===row.memberId);
      if(recoveryGate&&row.reasonCode==="host_observation_confirmed"&&row.registration&&
        ["idle","running"].includes(row.registration.status)&&obj(registration)&&
        registration.completionReceipt===undefined&&rosterEntry&&rosterEntry.scopedStartReconciliation===undefined){
        row.reconciliationKey=digest(JSON.stringify([originalDirectory,rawName,request.identity,planId,
          row.memberId,row.name,rosterEntry.scopedStartIntent,registration,recoveryRuntime]));
      }
    }catch{/* proof unavailable, remains blocked */}
  }
  if(!candidates.every(validStartRecoveryCandidate))throw Error("Pending start evidence unavailable");
  return {...request,candidates};
}
