/** Observe one original direct-message receipt through bounded metadata.
 * No mailbox/history scan, no host access, no locks or mutations. */
import {lstat} from "node:fs/promises";
import {join} from "node:path";
import {directMessageAdmissionName,directMessageReceiptName,directMessageAdmissionDigest} from "../agent-teams-direct-message-journal";
import {openScopedTeamObservation,ScopedTeamObservationChanged} from "./scoped-team-observation";
import {decodeDirectMessageSettlement,sameDirectMessageRequest,validDirectMessageRequest,type DirectMessageRequest,type DirectMessageObservation} from "./direct-message-receipt";
const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const finite=(v:unknown):v is number=>typeof v==="number"&&Number.isFinite(v);
type Reason=Extract<DirectMessageObservation,{state:"unconfirmed"}>["reason"];
export async function readDirectMessageReceipt(request:DirectMessageRequest):Promise<DirectMessageObservation>{
  if(!validDirectMessageRequest(request))throw new ScopedTeamObservationChanged();
  const {reader,dir,plan,config}=await openScopedTeamObservation(request.team,request.identity);
  const done=async(result:DirectMessageObservation)=>{await reader.verify();return result;};
  const unconfirmed=(reason:Reason)=>done({...request,state:"unconfirmed",reason});
  const admission=await reader.file(join(dir,directMessageAdmissionName(request)));
  if(admission===null)return unconfirmed("missing");
  let marker:unknown;
  try{marker=JSON.parse(admission);}catch{return unconfirmed("unreadable");}
  if(!obj(marker))return unconfirmed("unreadable");
  if(marker.version===1){
    // R27 intents have no immutable acknowledgement or generation stamp.
    // An exact legacy marker is still uncertain, never upgraded by inference.
    return unconfirmed(sameDirectMessageRequest({...marker,team:request.team},request)?"legacy":"operation-mismatch");
  }
  if(marker.version!==2||!obj(marker.scope)||!Number.isSafeInteger(marker.admittedAt)||Number(marker.admittedAt)<0
    ||typeof marker.directoryIdentity!=="string"||!/^\d+:\d+$/.test(marker.directoryIdentity))return unconfirmed("unreadable");
  const identity=await lstat(dir,{bigint:true});
  if(!identity.isDirectory()||identity.isSymbolicLink()||`${identity.dev}:${identity.ino}`!==marker.directoryIdentity)return unconfirmed("operation-mismatch");
  const scope=marker.scope;
  if(!sameDirectMessageRequest(marker,request)||scope.planId!==plan.planId||scope.incarnationId!==request.identity.incarnationId
    ||scope.leadSessionId!==request.identity.leadSessionId||scope.memberId!==request.target.memberId
    ||scope.expectedSessionId!==request.target.expectedSessionId||!(scope.origin==="config"||scope.origin==="plan")
    ||!finite(scope.joinedAt)||!(scope.generation===null||(Number.isSafeInteger(scope.generation)&&Number(scope.generation)>=0)))return unconfirmed("operation-mismatch");
  // The observation may reconcile only the exact current incarnation/member.
  // Do not mistake a same-name replacement (even reused IDs) for its original
  // operation. Later activity generations are intentionally not completion.
  if(!Array.isArray(config.members)||!config.members.every(obj))return unconfirmed("unreadable");
  const roster=config.members.filter(row=>row.agentId===request.target.memberId||row.name===request.target.name);
  const planRows=plan.members.filter(row=>row.id===request.target.memberId||row.name===request.target.name);
  const life=await reader.json(join(dir,"lifecycle.json"));
  if(life!==null&&(!obj(life)||!obj(life.members)))return unconfirmed("unreadable");
  const table=life===null?{}:(life as {members:Record<string,unknown>}).members;
  for(const [name,entry] of Object.entries(table)){
    if(!obj(entry)||entry.name!==name||!["idle","running","parked","aborted"].includes(String(entry.status))
      ||(entry.generation!==undefined&&(!Number.isSafeInteger(entry.generation)||Number(entry.generation)<0))
      ||(entry.sessionId!==undefined&&typeof entry.sessionId!=="string"))return unconfirmed("unreadable");
  }
  const entry=table[request.target.name];
  const row=roster.length===1?roster[0]:null;
  const lifeSession=obj(entry)?entry.sessionId||null:null;
  if(scope.origin==="config"){
    if(!row||row.agentId!==request.target.memberId||row.name!==request.target.name||row.joinedAt!==scope.joinedAt
      ||config.leadAgentId===request.target.memberId
      ||(obj(entry)?lifeSession:(row.sessionId||null))!==request.target.expectedSessionId)return unconfirmed("operation-mismatch");
  }else{
    const proposed=planRows.length===1?planRows[0]:null;
    if(roster.length!==0||!proposed||proposed.id!==request.target.memberId||proposed.name!==request.target.name
      ||plan.createdAt!==scope.joinedAt||lifeSession!==request.target.expectedSessionId)return unconfirmed("operation-mismatch");
  }
  const raw=await reader.file(join(dir,directMessageReceiptName(request)));
  if(raw===null)return unconfirmed("pending");
  let saved:unknown;
  try{saved=JSON.parse(raw);}catch{return unconfirmed("unreadable");}
  if(!obj(saved)||saved.version!==1)return unconfirmed("unreadable");
  if(saved.admissionDigest!==directMessageAdmissionDigest(admission)||!sameDirectMessageRequest(saved,request))return unconfirmed("operation-mismatch");
  const receipt=decodeDirectMessageSettlement(saved.receipt,request.mode);
  if(!receipt||receipt.recordedAt<Number(marker.admittedAt))return unconfirmed("unreadable");
  // Recorded buffered/woken/steered is historical acknowledgement, not current
  // host activity, worker completion or acceptance.
  return done({...request,state:"confirmed",receipt});
}
