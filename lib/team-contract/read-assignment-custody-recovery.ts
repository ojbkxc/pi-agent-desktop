/** Bounded, non-mutating view of currently eligible same-name custody
 * recoveries. Only the real POST, not this observation, may authorize one. */
import {isRuntimeDependencySettled} from "./runtime-dependency-settlement";
import {readdir} from "node:fs/promises";
import {join} from "node:path";
import {openScopedTeamObservation,ScopedTeamObservationChanged} from "./scoped-team-observation";
import {canRecoverCustody,isValidTicketId,parseDispatchSidecar} from "../agent-teams-assignments";
import {createAssignmentScope} from "../agent-teams-assignment-scope";
import {safeParseTicket,type Ticket} from "../team-engine/teamTickets";
import {observeAssignmentCustody} from "../team-engine/assignmentCustodyScope";
import {isRuntimeRecord} from "../team-engine/runtimeControlRecord";
import {teamDirFor} from "../agent-teams-swimlane-store";
import {MAX_RECOVERY_CANDIDATES,recoveryRowKey,validRecoveryAvailabilityRequest,validRecoveryCandidate,type RecoveryAvailability,type RecoveryAvailabilityRequest,type RecoveryCandidate} from "./assignment-custody-recovery";

const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
const id=(v:unknown):v is string=>typeof v==="string"&&!!v.trim()&&v.length<=256;
const MAX_FILES=512;
export class RecoveryAvailabilityBlocked extends Error {}

export async function readRecoveryAvailability(request:RecoveryAvailabilityRequest):Promise<RecoveryAvailability>{
  if(!validRecoveryAvailabilityRequest(request))throw new ScopedTeamObservationChanged();
  const {reader,dir,rawName,plan,config}=await openScopedTeamObservation(request.team,request.identity);
  const candidates:RecoveryCandidate[]=[];
  const finish=async()=>{await reader.verify();return {...request,candidates};};
  const runtime=await reader.json(join(dir,"runtime-control.json"));
  if(await reader.directory(join(dir,"runtime-control.json.lock")) || (runtime!==null&&(!isRuntimeRecord(runtime)||
     runtime.status!=="running"||runtime.teamName!==rawName||runtime.incarnationId!==request.identity.incarnationId||
     runtime.leadSessionId!==request.identity.leadSessionId)))throw new RecoveryAvailabilityBlocked();
  const ticketsDir=join(dir,"tickets");
  if(!await reader.directory(ticketsDir))return finish();
  const lineage=await reader.json(join(ticketsDir,".lifecycle.json"));
  if(lineage!==null&&(!object(lineage)||!Number.isSafeInteger(lineage.generation)||Number(lineage.generation)<1||lineage.deleted!==false))throw Error("Ticket lineage unavailable");
  const names=await readdir(ticketsDir);
  if(names.length>MAX_FILES)throw Error("Ticket inventory bound exceeded");
  const tickets:Ticket[]=[];
  for(const name of names.sort()){
    if(!name.endsWith(".json")||name.startsWith(".")||name.endsWith(".dispatch.json"))continue;
    const ticketId=name.slice(0,-5);
    if(!isValidTicketId(ticketId))throw Error("Invalid ticket ID");
    const parsed=safeParseTicket(await reader.json(join(ticketsDir,name)));
    if(!parsed.success||parsed.data.id!==ticketId||parsed.data.teamName!==rawName||
      new Set(parsed.data.assignments.map(a=>a.id)).size!==parsed.data.assignments.length)throw Error("Invalid ticket evidence");
    tickets.push(parsed.data);
  }
  const byId=new Map(tickets.map(ticket=>[ticket.id,ticket]));
  // Bounded current lifecycle and exact roster IDs. Never infer from cached
  // output or session files; the same actual admission guard corroborates each.
  const lifecycle=await reader.json(join(dir,"lifecycle.json"));
  if(lifecycle===null)return finish();
  if(!object(lifecycle)||!object(lifecycle.members)||!Array.isArray(config.members))throw Error("Incomplete current roster");
  const roster=new Map<string,string>();
  const rosterIds=new Set<string>();
  for(const member of config.members){
    if(!object(member)||!id(member.name)||!id(member.agentId)||roster.has(member.name)||rosterIds.has(member.agentId))throw Error("Ambiguous roster");
    rosterIds.add(member.agentId);
    roster.set(member.name,member.agentId);
  }
  for(const member of plan.members){
    if(roster.has(member.name))continue; // config wins, exact scope guard corroborates
    if(rosterIds.has(member.id))throw Error("Ambiguous roster ID");
    rosterIds.add(member.id); roster.set(member.name,member.id);
  }
  const confirmedGuards:Array<()=>Promise<void>>=[];
  for(const ticket of tickets){
    if(ticket.status!=="open"||ticket.dependsOn.some(dep=>!isRuntimeDependencySettled(byId.get(dep))))continue;
    const active=ticket.assignments.filter(a=>a.status!=="ended");
    if(active.length!==1||active[0].status!=="pending")continue;
    const old=active[0],memberId=roster.get(old.assignee),entry=lifecycle.members[old.assignee];
    if(!memberId||old.assignee==="team-lead"||memberId===config.leadAgentId||!object(entry)||
      !id(entry.sessionId)||entry.sessionId===request.identity.leadSessionId||entry.sessionId==="unknown-session")continue;
    if(tickets.some(other=>other.id!==ticket.id&&other.status==="open"&&other.assignments.some(a=>a.assignee===old.assignee&&a.status==="running")))continue;
    const journal=await reader.json(join(ticketsDir,ticket.id+".dispatch.json"));
    if(journal!==null&&parseDispatchSidecar(journal,ticket.id).records.some(record=>record.outcome==="prepared"||record.outcome==="pending-send"))continue;
    const target={name:old.assignee,memberId,expectedSessionId:entry.sessionId};
    const row:RecoveryCandidate={ticketId:ticket.id,assignmentId:old.id,expectedUpdatedAt:old.updatedAt,
      subject:ticket.subject.slice(0,512),target,rowKey:recoveryRowKey(ticket.id,old.id,old.updatedAt)};
    if(!validRecoveryCandidate(row))continue;
    // A candidate with a stale/absent registry or ambiguous plan-only
    // projection is not eligible. The POST repeats every guard at effect time.
    try{
      const scope=await createAssignmentScope({teamDirName:request.team,teamDir:teamDirFor(request.team),rawName,toMember:target.name,client:{identity:request.identity,target}});
      await scope.assertCurrent("effect");
      const observed=await observeAssignmentCustody(rawName,target.name);
      if(!["running","idle"].includes(observed.status??"")||!canRecoverCustody(old.custody,observed.custody)||
        observed.custody?.sessionId!==target.expectedSessionId||observed.custody?.generation!==scope.record?.generation)continue;
      await observed.assertCurrent();
      await scope.assertCurrent("effect");
      confirmedGuards.push(async()=>{await scope.assertCurrent("effect");await observed.assertCurrent();});
      candidates.push(row);
      if(candidates.length>=MAX_RECOVERY_CANDIDATES)break;
    }catch{ /* ambiguous target is not a safe recovery candidate */ }
  }
  for(const guard of confirmedGuards)await guard(); // no stale mixed snapshots
  return finish();
}
