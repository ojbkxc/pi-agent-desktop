/** Read-only synthetic execution preview. The supplied actor preparation is
 * a copyable pre-commit receipt, not evidence of a durable writer or a token
 * that can reserve a destination, apply commands or authenticate a person. */
import { createHash } from "node:crypto";
import { assessSyntheticMigrationReviewHandoff, type MigrationReviewHandoffInput } from "./migration-review-handoff";
import { decodeSyntheticPlanV2 } from "./baseline-v2";
import type { VerifiedInventoryPreviewV2 } from "./migration-inventory-preview";
import type { CandidateV2 } from "./baseline-v2-ingress";

const KIND = "synthetic-v2-reviewed-execution-preview";
const ACTOR_KIND = "synthetic-v2-reviewed-writer-preparation";
const sha = (value:string) => createHash("sha256").update(value).digest("hex");

type DeepReadonly<T> = T extends ReadonlyArray<infer E> ? ReadonlyArray<DeepReadonly<E>> :
  T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
interface NoAuthority {
  humanIdentityAuthenticated:false; productionApprovalAuthorized:false;
  importAuthorized:false; executionAuthorized:false; durableActorEstablished:false;
  requiresUserConfirmation:true;
}
export interface ExpectedActorPreparationV2 {
  profileId:string; profileScopeSha256:string; queueCapacity:number; receiptSha256:string;
}
export interface MigrationExecutionPreviewInput {
  handoffInput:MigrationReviewHandoffInput;
  handoffJson:string;
  expectedHandoffSha256:string;
  actorPreparationJson:string|null;
  expectedActorPreparation:ExpectedActorPreparationV2|null;
}
interface TaskPreview {
  taskId:string; ownerId:string; dependencyIds:string[];
  mappedSourceTaskId:string;
  state:"pending";
  dependencyGate:"await-accepted-dependencies"|"no-dependencies";
  awaitingAcceptedTaskIds:string[];
  admission:{actorId:string; state:"not-admitted"};
  reporting:{actorId:string; state:"no-result"};
  acceptance:{eligibleReviewerIds:string[]; state:"await-result-and-independent-review"};
  executionAuthorized:false;
}
interface PreviewBody extends NoAuthority {
  schemaVersion:2; kind:typeof KIND; status:"reviewed-preview-only";
  fixtureId:string; handoffSha256:string;
  sourceSnapshotSha256:string; mappingReviewSha256:string;
  candidateSha256:string; reviewedSnapshotSha256:string; planReviewDecisionSha256:string;
  destination:{teamId:string; incarnationId:string; planSha256:string; revision:0; headSha256:string; receiptSha256:string};
  actorPreparation:{kind:typeof ACTOR_KIND; evidence:"matched-supplied-precommit-receipt"; profileId:string;
    profileScopeSha256:string; queueCapacity:number; receiptSha256:string};
  members:{memberId:string; role:"lead"|"worker"|"reviewer"; mappedSourceMemberId:string}[];
  capacity:{maxConcurrentTasks:number; occupiedSlots:0; scope:"supplied-empty-destination-not-live"};
  tasks:TaskPreview[];
  sourceInventoryBlockers:DeepReadonly<VerifiedInventoryPreviewV2["blockers"]>;
  candidateBlockers:string[];
  blockers:string[];
}
export type MigrationExecutionPreview = DeepReadonly<
  (PreviewBody & {previewSha256:string}) |
  (NoAuthority & {schemaVersion:2;kind:typeof KIND;status:"blocked";blockers:string[]})
>;
function authority():NoAuthority {
  return {humanIdentityAuthenticated:false,productionApprovalAuthorized:false,importAuthorized:false,
    executionAuthorized:false,durableActorEstablished:false,requiresUserConfirmation:true};
}
function freeze<T>(value:T):DeepReadonly<T> {
  if(value && typeof value==="object" && !Object.isFrozen(value)){
    for(const child of Object.values(value))freeze(child);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}
function blocked(code:string):MigrationExecutionPreview {
  return freeze({schemaVersion:2,kind:KIND,status:"blocked",blockers:[code],...authority()} as const);
}
function record(raw:unknown, keys:readonly string[]):Record<string,unknown>{
  if(!raw || typeof raw!=="object" || Array.isArray(raw) || Reflect.ownKeys(raw).length!==keys.length)throw new Error("invalid_wire");
  const out:Record<string,unknown>={};
  for(const key of keys){
    const prop=Object.getOwnPropertyDescriptor(raw,key);
    if(!prop || !Object.hasOwn(prop,"value"))throw new Error("invalid_wire");
    out[key]=prop.value;
  }
  return out;
}
function bounded(raw:unknown,max:number):string {
  if(typeof raw!=="string" || raw.length>max || Buffer.byteLength(raw)>max)throw new Error("invalid_wire");
  return raw;
}
function digest(raw:unknown):string {
  if(typeof raw!=="string"||!/^[0-9a-f]{64}$/u.test(raw))throw new Error("invalid_wire");
  return raw;
}
function actorPins(raw:unknown):ExpectedActorPreparationV2 {
  const p=record(raw,["profileId","profileScopeSha256","queueCapacity","receiptSha256"]);
  // Deliberately accept only a synthetic profile identifier. Native profile
  // descriptors are never looked up or inferred from the supplied receipt.
  if(typeof p.profileId!=="string" || !/^fixture-[a-z0-9][a-z0-9_-]{0,47}$/u.test(p.profileId)
    || typeof p.queueCapacity!=="number"||!Number.isSafeInteger(p.queueCapacity)||p.queueCapacity<1||p.queueCapacity>64)
    throw new Error("invalid_actor_pins");
  return {profileId:p.profileId,profileScopeSha256:digest(p.profileScopeSha256),queueCapacity:p.queueCapacity,receiptSha256:digest(p.receiptSha256)};
}
export async function assessSyntheticMigrationExecutionPreview(raw:MigrationExecutionPreviewInput):Promise<MigrationExecutionPreview>{
  try{
    const input=record(raw,["handoffInput","handoffJson","expectedHandoffSha256","actorPreparationJson","expectedActorPreparation"]);
    const handoffJson=bounded(input.handoffJson,8*1024*1024);
    const handoffPin=digest(input.expectedHandoffSha256);
    if(input.actorPreparationJson===null||input.expectedActorPreparation===null)return blocked("actor_preparation_required");
    const actorJson=bounded(input.actorPreparationJson,8192),pins=actorPins(input.expectedActorPreparation);
    // Copy the immutable candidate bytes before awaiting crypto. The handoff
    // verifier snapshots its own input synchronously before its first await.
    const handoffInput=record(input.handoffInput,["stageReport","previewRequest","previewJson","expectedSourceSnapshotSha256","expectedPreviewSha256",
      "ingressJson","expectedIngress","candidateJson","planReviewEvidence","expectedPlanReview","reviewedSnapshotJson","destinationReceiptJson",
      "expectedDestination","mappingEvidence","expectedMappingReview"]) as unknown as MigrationReviewHandoffInput;
    const candidateJson=bounded(handoffInput.candidateJson,4*1024*1024);
    const handoff=await assessSyntheticMigrationReviewHandoff(handoffInput);
    if(handoff.status!=="reviewed-handoff-only"||handoff.handoffSha256!==handoffPin||JSON.stringify(handoff)!==handoffJson)
      return blocked("handoff_unverified");
    // These exact bytes were re-derived by the handoff verifier, not trusted
    // from a separately supplied role/task or from a mutable object.
    if(sha(candidateJson)!==handoff.candidate.candidateSha256)return blocked("candidate_pin_mismatch");
    const candidate=JSON.parse(candidateJson) as CandidateV2;
    const plan=decodeSyntheticPlanV2(candidate.plan);
    // Exact field order/shape and values of Rust PreparationReceipt's
    // camelCase Serialize output. String equality rejects duplicate names,
    // extra fields, alternate canonical encodings and forged authority.
    const expectedActor={
      schemaVersion:2,kind:ACTOR_KIND,profileId:pins.profileId,profileScopeSha256:pins.profileScopeSha256,
      teamId:plan.teamId,incarnationId:plan.incarnationId,fixtureId:plan.fixtureId,planSha256:handoff.candidate.planSha256,
      reviewDecisionSha256:handoff.candidate.reviewDecisionSha256,reviewedSnapshotSha256:handoff.candidate.reviewedSnapshotSha256,
      initialRevision:0,queueCapacity:pins.queueCapacity,humanIdentityAuthenticated:false,productionApprovalAuthorized:false,
      importAuthorized:false,executionAuthorized:false,
    };
    if(actorJson!==JSON.stringify(expectedActor)||sha(actorJson)!==pins.receiptSha256)return blocked("actor_preparation_unverified");
    const memberMappingByTarget=new Map(candidate.memberMappings.map(m=>[m.targetMemberId,m.sourceMemberId]));
    const taskMappingByTarget=new Map(candidate.taskMappings.map(t=>[t.targetTaskId,t.sourceTaskId]));
    const members=plan.members.map(member=>({
      ...member,mappedSourceMemberId:memberMappingByTarget.get(member.memberId)!,
    }));
    const leadId=plan.members.find(m=>m.role==="lead")!.memberId;
    const reviewerIds=plan.members.filter(m=>m.role==="reviewer").map(m=>m.memberId);
    const body:PreviewBody={
      schemaVersion:2,kind:KIND,status:"reviewed-preview-only",fixtureId:plan.fixtureId,
      handoffSha256:handoff.handoffSha256,sourceSnapshotSha256:handoff.sourceSnapshotSha256,
      mappingReviewSha256:handoff.mappingReview.statementSha256,candidateSha256:handoff.candidate.candidateSha256,
      reviewedSnapshotSha256:handoff.candidate.reviewedSnapshotSha256,planReviewDecisionSha256:handoff.candidate.reviewDecisionSha256,
      destination:handoff.destination,
      actorPreparation:{kind:ACTOR_KIND,evidence:"matched-supplied-precommit-receipt",...pins},
      members,capacity:{maxConcurrentTasks:plan.maxConcurrentTasks,occupiedSlots:0,scope:"supplied-empty-destination-not-live"},
      tasks:plan.tasks.map(task=>({
        taskId:task.taskId,ownerId:task.ownerId,mappedSourceTaskId:taskMappingByTarget.get(task.taskId)!,
        dependencyIds:task.dependencyIds,state:"pending",dependencyGate:task.dependencyIds.length?"await-accepted-dependencies":"no-dependencies",
        awaitingAcceptedTaskIds:task.dependencyIds,admission:{actorId:leadId,state:"not-admitted"},
        reporting:{actorId:task.ownerId,state:"no-result"},
        acceptance:{eligibleReviewerIds:reviewerIds,state:"await-result-and-independent-review"},executionAuthorized:false,
      })),
      sourceInventoryBlockers:handoff.sourceBlockers,candidateBlockers:candidate.blockers,
      blockers:[...handoff.blockers,"supplied-preparation-is-not-durable-actor-commit","live-destination-capacity-not-verified",
        "task-admission-and-independent-result-acceptance-required"],
      ...authority(),
    };
    return freeze({...body,previewSha256:sha(JSON.stringify(body))});
  }catch{return blocked("invalid_execution_preview_wire");}
}

export async function verifySyntheticMigrationExecutionPreview(input:MigrationExecutionPreviewInput,previewJson:string,expectedPreviewSha256:string):Promise<boolean>{
  try{
    const raw=bounded(previewJson,8*1024*1024),pin=digest(expectedPreviewSha256);
    const result=await assessSyntheticMigrationExecutionPreview(input);
    return result.status==="reviewed-preview-only"&&result.previewSha256===pin&&JSON.stringify(result)===raw;
  }catch{return false;}
}
