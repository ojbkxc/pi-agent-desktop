/** Explicit human reconciliation of an already registered start only.
 * No provider call, creation, adoption of absent state, stop, wake, or retry. */
import {enqueueTeamMutation,teamDirFor,withTeamConfigLock,verifyTeamMemberOperationScope} from "../agent-teams-swimlane-store";
import {peekLifecycle,type TeamLifecycle,type MemberLifecycleEntry} from "../team-engine/teamLifecycle";
import {getInjectedHost} from "../team-engine/teamHost";
import {teamExecutionDecision} from "../team-engine/teamExecutionGate";
import {candidateMatchesStartReconciliation,validStartRecoveryReconcileRequest,type StartRecoveryReconcileRequest,type StartRecoveryReconcileReceipt} from "./member-start-recovery";
import {readStartRecoveryObservation} from "./read-member-start-recovery";
import {ScopedTeamObservationChanged} from "./scoped-team-observation";
import {lstat} from "node:fs/promises";

const obj=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export class StartRecoveryConflict extends Error {}
const conflict=()=>new StartRecoveryConflict("待核对成员的执行或记录已变化。");

export async function reconcileRegisteredMemberStart(request:StartRecoveryReconcileRequest):Promise<StartRecoveryReconcileReceipt>{
  if(!validStartRecoveryReconcileRequest(request))throw conflict();
  const {team,target,identity}=request,dir=teamDirFor(team);
  const scopeKey=`team:${dir}`;
  const dirIdentity=async()=>{
    const stat=await lstat(dir,{bigint:true});
    if(!stat.isDirectory()||stat.isSymbolicLink())throw conflict();
    return [stat.dev,stat.ino,stat.birthtimeNs].join(":");
  };
  const originalDirectory=await dirIdentity();
  const assertCandidate=async()=>{
    const observation=await readStartRecoveryObservation(request);
    const candidate=observation.candidates.find(row=>row.name===target.name);
    if(!candidate||!candidateMatchesStartReconciliation(candidate,request))throw conflict();
    if(await dirIdentity()!==originalDirectory)throw conflict();
  };
  // Admission and queue entry are both scoped, before any lock/write.
  await assertCandidate();
  return enqueueTeamMutation(scopeKey,()=>enqueueTeamMutation(`${scopeKey}#member:${target.name.toLowerCase()}`,async()=>{
    let registry:TeamLifecycle|undefined,entry:MemberLifecycleEntry|undefined,rawName:string|undefined,planId:string|undefined;
    const assertCurrent=async()=>{
      if(!rawName||!registry||!entry||peekLifecycle(rawName)!==registry)throw conflict();
      if(await dirIdentity()!==originalDirectory)throw conflict();
      await verifyTeamMemberOperationScope(team,identity,planId,undefined,{name:target.name,agentId:target.memberId},rawName);
      if(!(await teamExecutionDecision(rawName,"start")).allowed)throw conflict();
      const current=await registry.get(target.name);
      if(current!==entry||current.sessionId!==target.sessionId||current.executionId!==target.executionId||
        current.generation!==target.generation||current.status!==target.status||
        current.completionReceipt||current.completionEvidenceInvalid||current.scopedReviveIntent||current.scopedReviveIntentInvalid)throw conflict();
      await registry.verifyRegistration(target.name,{sessionId:target.sessionId,executionId:target.executionId,sessionFile:current.sessionFile});
      await assertCandidate();
      if(peekLifecycle(rawName)!==registry||await registry.get(target.name)!==entry)throw conflict();
      // Last independent in-memory proof, no hosted lookup or effect.
      const expected={teamName:rawName,agentName:target.name,sessionId:target.sessionId,executionId:target.executionId};
      const observed=getInjectedHost()?.observeActiveExecution?.(expected);
      if(!observed||observed.teamName!==expected.teamName||observed.agentName!==expected.agentName||
        observed.sessionId!==expected.sessionId||observed.executionId!==expected.executionId||
        !["queued","starting","running"].includes(observed.status))throw conflict();
    };
    try{
      return await withTeamConfigLock(dir,async config=>{
        if(typeof config.name!=="string"||!Array.isArray(config.members))throw conflict();
        rawName=config.name;
        planId=await verifyTeamMemberOperationScope(team,identity,undefined,config,{name:target.name,agentId:target.memberId},rawName);
        registry=peekLifecycle(rawName);
        if(!registry)throw conflict(); // do not create a new unbound registry
        entry=await registry.get(target.name);
        if(!entry)throw conflict(); // no adoption of missing state
        await assertCurrent();
        const found=config.members.filter(row=>obj(row)&&row.name===target.name&&row.agentId===target.memberId);
        if(found.length!==1||!obj(found[0])||!Object.hasOwn(found[0],"scopedStartIntent")||
          Object.hasOwn(found[0],"scopedStartReconciliation"))throw conflict();
        // Exact observed marker becomes a durable reconciliation provenance
        // record, not a completed task or permission to issue a new start.
        const row=found[0];
        const reconciledAt=Date.now();
        if(!Number.isSafeInteger(reconciledAt)||reconciledAt<target.observedAt)throw conflict();
        const receipt:StartRecoveryReconcileReceipt={...request,action:"reconcile-start",status:"reconciled",reconciledAt};
        row.scopedStartReconciliation={version:2,action:receipt.action,identity:{...identity},
          scope:{directoryIdentity:originalDirectory,rawTeamName:rawName,planId},
          target:{...target},originalIntent:row.scopedStartIntent,
          reconciliationKey:request.reconciliationKey,reconciledAt:receipt.reconciledAt};
        delete row.scopedStartIntent;
        return {value:receipt,next:config};
      },"config.json 在核对启动时不可读",assertCurrent);
    }catch(error){
      if(error instanceof StartRecoveryConflict||error instanceof ScopedTeamObservationChanged)throw error;
      // All failures preserve an unconfirmed result; never retry a write
      // or imply that lack of a response proves nothing was committed.
      throw conflict();
    }
  }));
}
