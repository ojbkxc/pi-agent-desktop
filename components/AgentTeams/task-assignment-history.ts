import type {WorkbenchTicket} from "@/lib/agent-teams-swimlane";

/** Recorded assignment metadata is not proof of the original worker session
 * or independent acceptance. Never correlate a historical assignee name to
 * today's roster or expose planning fallback as an actual runtime result. */
export type AssignmentHistoryOrigin="runtime"|"plan"|"unverified";
export interface TaskAssignmentHistoryRow {
  id:string;
  assignee:string;
  status:"pending"|"running"|"ended";
  origin:AssignmentHistoryOrigin;
  outcome:"completed"|"failed"|"cancelled"|null;
  result:string|null;
  activityAt:string|null;
  inconsistent:boolean;
}
export function taskAssignmentHistory(ticket:WorkbenchTicket):{rows:TaskAssignmentHistoryRow[];invalid:number}{
  const counts=new Map<string,number>();
  for(const row of ticket.assignments){
    if(row&&typeof row.id==="string")counts.set(row.id,(counts.get(row.id)??0)+1);
  }
  const rows:TaskAssignmentHistoryRow[]=[];
  let invalid=0;
  // The stored order is assignment creation order, not a reconstructed
  // timeline from potentially different workers' latest activity clocks.
  for(const row of [...ticket.assignments].reverse()){
    if(!row||typeof row.id!=="string"||!row.id.trim()||counts.get(row.id)!==1
      ||typeof row.assignee!=="string"||!row.assignee.trim()||!["pending","running","ended"].includes(row.status)){
      invalid++;continue;
    }
    const origin:AssignmentHistoryOrigin=row.evidenceOrigin==="runtime"&&(ticket.source==="runtime"||ticket.source==="merged")?"runtime"
      :row.evidenceOrigin==="plan"&&(ticket.source==="plan"||ticket.source==="merged")?"plan"
      :row.evidenceOrigin===undefined&&ticket.source==="runtime"?"runtime"
      :row.evidenceOrigin===undefined&&ticket.source==="plan"?"plan":"unverified";
    const allowedOutcome=row.outcome==="completed"||row.outcome==="failed"||row.outcome==="cancelled";
    const outcome=origin==="runtime"&&allowedOutcome?row.outcome:null;
    const result=origin==="runtime"&&typeof row.result==="string"&&row.result.trim()?row.result:null;
    const activityAt=origin==="runtime"&&typeof row.lastActivityAt==="string"&&Number.isFinite(Date.parse(row.lastActivityAt))
      ?row.lastActivityAt:null;
    const inconsistent=origin==="runtime"&&(
      (row.outcome!==null&&row.outcome!==undefined&&!allowedOutcome)||
      (outcome!==null&&row.status!=="ended")||
      (row.result!==null&&row.result!==undefined&&typeof row.result!=="string")
    );
    rows.push({id:row.id,assignee:row.assignee,status:row.status,origin,outcome,result,activityAt,inconsistent});
  }
  return {rows,invalid};
}
