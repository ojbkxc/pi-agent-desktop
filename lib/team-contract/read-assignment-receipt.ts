/** A narrow, read-only, bounded observation of one original dispatch record
 * and its ticket assignment. No host/inbox calls, no locks, no write/retry. */
import {join} from "node:path";
import {isValidTicketId,parseDispatchSidecar} from "../agent-teams-assignments";
import {safeParseTicket} from "../team-engine/teamTickets";
import {openScopedTeamObservation,ScopedTeamObservationChanged} from "./scoped-team-observation";
import {validReceiptObservationRequest,type ReceiptObservationRequest,type AssignmentReceiptObservation,type UnconfirmedObservationReason,type ObservedAssignmentOutcome} from "./assignment-receipt-observation";

export async function readAssignmentReceiptObservation(request:ReceiptObservationRequest):Promise<AssignmentReceiptObservation>{
  if(!validReceiptObservationRequest(request)||!isValidTicketId(request.ticketId))throw new ScopedTeamObservationChanged();
  const {reader,dir,rawName,plan}=await openScopedTeamObservation(request.team,request.identity);
  const tickets=join(dir,"tickets");
  const done=async(result:AssignmentReceiptObservation)=>{await reader.verify();return result;};
  const unconfirmed=(reason:UnconfirmedObservationReason)=>done({...request,state:"unconfirmed",reason});
  if(!await reader.directory(tickets))return unconfirmed("missing");
  const marker=await reader.json(join(tickets,".lifecycle.json"));
  if(marker!==null){
    if(typeof marker!=="object"||Array.isArray(marker)||!("generation" in marker)||!("deleted" in marker)
      ||!Number.isSafeInteger(marker.generation)||Number(marker.generation)<1||marker.deleted!==false)throw Error("Ticket lineage unavailable");
  }
  const raw=await reader.json(join(tickets,request.ticketId+".json"));
  const sidecar=await reader.json(join(tickets,request.ticketId+".dispatch.json"));
  if(raw===null||sidecar===null)return unconfirmed("missing");
  const parsed=safeParseTicket(raw);
  if(!parsed.success||parsed.data.id!==request.ticketId||parsed.data.teamName!==rawName)throw Error("Invalid ticket evidence");
  const records=parseDispatchSidecar(sidecar,request.ticketId).records;
  const record=records.find(row=>row.clientRequestId===request.clientRequestId);
  if(!record)return unconfirmed("missing");
  // Browser rowKey is deterministic and contains old assignment id+revision
  // for reassign. Compare against recorded intent rather than interpreting
  // user-provided separators. The dispatch panel sends no note.
  const rowKey=`${record.action}:${record.ticketId}:${record.replacedAssignmentId}:${record.expectedUpdatedAt??""}`;
  if(record.action!==request.action||record.recoverCustody!==request.recoverCustody||record.toMember!==request.target.name||rowKey!==request.rowKey||record.note!==""
    ||!record.scope||record.scope.incarnationId!==request.identity.incarnationId||record.scope.leadSessionId!==request.identity.leadSessionId
    ||record.scope.planId!==plan.planId||record.scope.memberId!==request.target.memberId
    ||record.scope.expectedSessionId!==request.target.expectedSessionId)return unconfirmed("operation-mismatch");
  if(record.outcome==="prepared"||record.outcome==="pending-send"||record.outcome==="failed")return unconfirmed(record.outcome);
  if(!["buffered","woken","injected","revived"].includes(record.outcome))throw Error("Invalid delivery outcome");
  const assignments=parsed.data.assignments;
  if(new Set(assignments.map(a=>a.id)).size!==assignments.length)throw Error("Non-unique assignment evidence");
  const assignment=assignments.find(a=>a.id===record.assignmentId);
  if(!assignment||assignment.assignee!==record.toMember ||
    (record.custody!==undefined && JSON.stringify(record.custody)!==JSON.stringify(assignment.custody)))return unconfirmed("assignment-unbound");
  if(record.recoverCustody && !assignments.some(old=>old.id===record.replacedAssignmentId&&old.status==="ended"&&old.outcome==="cancelled"))
    return unconfirmed("assignment-unbound");
  // This is an original recorded outcome and the current ticket assignment
  // metadata. It is not current host/session state or independent acceptance.
  return done({...request,state:"confirmed",outcome:record.outcome as ObservedAssignmentOutcome,receipt:{
    assignmentId:assignment.id,status:assignment.status,updatedAt:assignment.updatedAt}});
}
