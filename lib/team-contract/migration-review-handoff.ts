/** Explicitly signed synthetic migration review handoff. No source/destination
 * IO, authentication, import, native mutation or live worker authority.
 */
import { createHash } from "node:crypto";
import { buildSyntheticMigrationInventoryPreview, verifySyntheticMigrationInventoryPreview, type VerifiedInventoryPreviewV2 } from "./migration-inventory-preview";
import { assessSyntheticV2Ingress, type ExpectedIngressV2, type SourceScope, type TargetScope } from "./baseline-v2-ingress";
import { assessSyntheticReviewedPlan, type ExpectedReviewV2 } from "./baseline-v2-review";
import { verifySyntheticReplayReceiptV2 } from "./baseline-v2-receipt";

const KIND = "synthetic-v2-migration-review-handoff";
const DOMAIN = "pi-team-v2-migration-review-handoff\0";
const MAX_PROOF = 8 * 1024 * 1024;
const MAX_STATEMENT = 2 * 1024 * 1024;
const encoder = new TextEncoder();
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const cmp = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export interface ExpectedDestinationV2 {
  teamId: string; incarnationId: string; planSha256: string; revision: 0; headSha256: string; receiptSha256: string;
}
export interface ExpectedMappingReviewV2 {
  reviewerId: string; requestId: string; evidenceId: string; reviewRevision: number; publicKeyHex: string; statementSha256: string;
}
type Role = "lead" | "worker" | "reviewer";
interface SourceRef {
  origin: "team-config" | "plan" | "ticket";
  field: string;
  sourceId: string;
}
interface MemberMapping {
  memberKey: string;
  role: Role;
  resolution: "preserve-record" | "explicit-reviewed-link" | "new-reviewer";
  sourceRecords: SourceRef[];
}
interface TaskMapping {
  taskKey: string;
  sourceRecord: SourceRef;
  ownerMemberKey: string;
  ownerResolution: "preserve-plan-owner" | "assign-new-owner";
}
interface CandidatePins {
  inputSha256: string; candidateSha256: string; planSha256: string;
  reviewedSnapshotSha256: string; reviewDecisionSha256: string; reviewerKeySha256: string;
}
interface Statement {
  schemaVersion: 2; kind: typeof KIND; fixtureId: string;
  sourceSnapshotSha256: string; previewSha256: string; sourceSignerKeySha256: string;
  inventoryReview: { reviewId: string; revision: number };
  destination: ExpectedDestinationV2; candidate: CandidatePins;
  memberMappings: MemberMapping[]; taskMappings: TaskMapping[];
  historyDisposition: "exclude-legacy-history"; decision: "review-mapping-for-draft-only";
  reviewRevision: number; reviewerId: string; requestId: string; evidenceId: string;
}
export interface MigrationReviewHandoffInput {
  stageReport: unknown; previewRequest: unknown; previewJson: string;
  expectedSourceSnapshotSha256: string; expectedPreviewSha256: string;
  ingressJson: string; expectedIngress: unknown; candidateJson: string;
  planReviewEvidence: unknown; expectedPlanReview: unknown; reviewedSnapshotJson: string;
  destinationReceiptJson: string; expectedDestination: unknown;
  mappingEvidence: unknown; expectedMappingReview: unknown;
}
interface NoAuthority {
  humanIdentityAuthenticated: false; productionApprovalAuthorized: false;
  importAuthorized: false; executionAuthorized: false; requiresUserConfirmation: true;
}
export interface ReviewedMigrationHandoff extends NoAuthority {
  schemaVersion: 2; kind: typeof KIND; status: "reviewed-handoff-only"; syntheticDraftReviewEligible: true;
  sourceSnapshotSha256: string; previewSha256: string; inventoryReview: Statement["inventoryReview"];
  destination: ExpectedDestinationV2; candidate: CandidatePins;
  mappingReview: { statementSha256: string; reviewerKeySha256: string; statement: Statement; verification: "matched-supplied-synthetic-key" };
  sourceBlockers: VerifiedInventoryPreviewV2["blockers"]; blockers: string[];
  handoffSha256: string;
}
export interface BlockedMigrationHandoff extends NoAuthority {
  schemaVersion: 2; kind: typeof KIND; status: "blocked"; syntheticDraftReviewEligible: false; blockers: string[];
}
type DeepReadonly<T> = T extends ReadonlyArray<infer U> ? ReadonlyArray<DeepReadonly<U>> : T extends object ? { readonly [P in keyof T]: DeepReadonly<T[P]> } : T;
export type MigrationReviewHandoff = DeepReadonly<ReviewedMigrationHandoff | BlockedMigrationHandoff>;
class Denied extends Error { constructor(readonly code: string) {super(code);} }
const fail = (code: string): never => {throw new Denied(code);};
function authority(): NoAuthority {
  return { humanIdentityAuthenticated:false, productionApprovalAuthorized:false, importAuthorized:false, executionAuthorized:false, requiresUserConfirmation:true };
}
function freeze<T>(value:T): DeepReadonly<T> {
  if(value && typeof value==="object" && !Object.isFrozen(value)){
    for(const child of Object.values(value))freeze(child); Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}
function blocked(code:string): MigrationReviewHandoff {
  return freeze({schemaVersion:2,kind:KIND,status:"blocked",syntheticDraftReviewEligible:false,blockers:[code],...authority()} as BlockedMigrationHandoff);
}
function record(raw:unknown,keys:readonly string[]):Record<string,unknown>{
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||Reflect.ownKeys(raw).length!==keys.length)return fail("invalid_handoff_wire");
  const out:Record<string,unknown>={};
  for(const key of keys){
    const prop=Object.getOwnPropertyDescriptor(raw,key);
    if(!prop||!Object.hasOwn(prop,"value"))return fail("invalid_handoff_wire");
    out[key]=prop.value;
  }
  return out;
}
function text(raw:unknown,max=256):string {
  if(typeof raw!=="string"||!raw||raw.length>max||Buffer.byteLength(raw)>max||/[\p{Cc}]/u.test(raw)
    ||[...raw].some(ch=>{const n=ch.codePointAt(0)!;return n>=0xd800&&n<=0xdfff;}))return fail("invalid_handoff_wire");
  return raw;
}
function digest(raw:unknown):string {
  if(typeof raw!=="string"||!/^[0-9a-f]{64}$/u.test(raw))return fail("invalid_handoff_wire");
  return raw;
}
function hex(raw:unknown,bytes:number):Uint8Array<ArrayBuffer>{
  if(typeof raw!=="string"||raw.length!==bytes*2||!/^[0-9a-f]+$/u.test(raw))return fail("invalid_handoff_wire");
  const out=new Uint8Array(bytes);
  for(let i=0;i<bytes;i++)out[i]=Number.parseInt(raw.slice(i*2,i*2+2),16);
  return out;
}
function integer(raw:unknown,min=0,max=Number.MAX_SAFE_INTEGER):number {
  if(typeof raw!=="number"||!Number.isSafeInteger(raw)||raw<min||raw>max)return fail("invalid_handoff_wire");
  return raw;
}
function bounded(raw:unknown,max=MAX_PROOF):string {
  if(typeof raw!=="string"||raw.length>max||Buffer.byteLength(raw)>max)return fail("handoff_limit_exceeded");
  return raw;
}
function namespace(value:string,fixture:string,kind:string):boolean{
  const prefix=`${fixture}:${kind}:`;
  return value.startsWith(prefix)&&/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(value.slice(prefix.length));
}
function array(raw:unknown,max:number):unknown[]{
  if(!Array.isArray(raw)||raw.length>max)return fail("invalid_handoff_wire");
  return raw;
}
function source(raw:unknown):SourceScope{
  const x=record(raw,["teamId","incarnationId","revision"]);
  return {teamId:text(x.teamId),incarnationId:text(x.incarnationId),revision:integer(x.revision)};
}
function target(raw:unknown):TargetScope{
  const x=record(raw,["teamId","incarnationId","initialRevision","maxConcurrentTasks"]);
  return {teamId:text(x.teamId),incarnationId:text(x.incarnationId),initialRevision:integer(x.initialRevision,0,0),maxConcurrentTasks:integer(x.maxConcurrentTasks,1,64)};
}
function ingress(raw:unknown):ExpectedIngressV2{
  const x=record(raw,["fixtureId","source","target","inputSha256"]);
  return {fixtureId:text(x.fixtureId),source:source(x.source),target:target(x.target),inputSha256:digest(x.inputSha256)};
}
function expectedPlanReview(raw:unknown):ExpectedReviewV2{
  const x=record(raw,["reviewerId","evidenceId","requestId","reviewRevision","publicKeyHex","decisionSha256"]);
  hex(x.publicKeyHex,32);
  return {reviewerId:text(x.reviewerId),evidenceId:text(x.evidenceId),requestId:text(x.requestId),reviewRevision:integer(x.reviewRevision,1),
    publicKeyHex:x.publicKeyHex as string,decisionSha256:digest(x.decisionSha256)};
}
function expectedMapping(raw:unknown):ExpectedMappingReviewV2{
  const x=record(raw,["reviewerId","requestId","evidenceId","reviewRevision","publicKeyHex","statementSha256"]);
  hex(x.publicKeyHex,32);
  return {reviewerId:text(x.reviewerId),requestId:text(x.requestId),evidenceId:text(x.evidenceId),reviewRevision:integer(x.reviewRevision,1),
    publicKeyHex:x.publicKeyHex as string,statementSha256:digest(x.statementSha256)};
}
function destination(raw:unknown):ExpectedDestinationV2{
  const x=record(raw,["teamId","incarnationId","planSha256","revision","headSha256","receiptSha256"]);
  if(x.revision!==0)return fail("destination_not_fresh");
  return {teamId:text(x.teamId),incarnationId:text(x.incarnationId),planSha256:digest(x.planSha256),revision:0,
    headSha256:digest(x.headSha256),receiptSha256:digest(x.receiptSha256)};
}
function candidatePins(raw:unknown):CandidatePins{
  const x=record(raw,["inputSha256","candidateSha256","planSha256","reviewedSnapshotSha256","reviewDecisionSha256","reviewerKeySha256"]);
  return {inputSha256:digest(x.inputSha256),candidateSha256:digest(x.candidateSha256),planSha256:digest(x.planSha256),
    reviewedSnapshotSha256:digest(x.reviewedSnapshotSha256),reviewDecisionSha256:digest(x.reviewDecisionSha256),reviewerKeySha256:digest(x.reviewerKeySha256)};
}
function sourceRef(raw:unknown):SourceRef{
  const x=record(raw,["origin","field","sourceId"]);
  if(x.origin!=="team-config"&&x.origin!=="plan"&&x.origin!=="ticket")return fail("invalid_handoff_wire");
  return {origin:x.origin,field:text(x.field),sourceId:text(x.sourceId)};
}
function readStatement(raw:string):Statement{
  let parsed:unknown; try{parsed=JSON.parse(raw);}catch{return fail("invalid_handoff_wire");}
  if(JSON.stringify(parsed)!==raw)return fail("invalid_handoff_wire");
  const x=record(parsed,["schemaVersion","kind","fixtureId","sourceSnapshotSha256","previewSha256","sourceSignerKeySha256","inventoryReview",
    "destination","candidate","memberMappings","taskMappings","historyDisposition","decision","reviewRevision","reviewerId","requestId","evidenceId"]);
  if(x.schemaVersion!==2||x.kind!==KIND||x.historyDisposition!=="exclude-legacy-history"||x.decision!=="review-mapping-for-draft-only")
    return fail("invalid_handoff_wire");
  const review=record(x.inventoryReview,["reviewId","revision"]);
  const memberMappings=array(x.memberMappings,256).map((raw):MemberMapping=>{
    const m=record(raw,["memberKey","role","resolution","sourceRecords"]);
    if((m.role!=="lead"&&m.role!=="worker"&&m.role!=="reviewer")||(m.resolution!=="preserve-record"&&m.resolution!=="explicit-reviewed-link"&&m.resolution!=="new-reviewer"))
      return fail("invalid_handoff_wire");
    return {memberKey:text(m.memberKey),role:m.role,resolution:m.resolution,sourceRecords:array(m.sourceRecords,256).map(sourceRef)};
  });
  const taskMappings=array(x.taskMappings,1024).map((raw):TaskMapping=>{
    const t=record(raw,["taskKey","sourceRecord","ownerMemberKey","ownerResolution"]);
    if(t.ownerResolution!=="preserve-plan-owner"&&t.ownerResolution!=="assign-new-owner")return fail("invalid_handoff_wire");
    return {taskKey:text(t.taskKey),sourceRecord:sourceRef(t.sourceRecord),ownerMemberKey:text(t.ownerMemberKey),ownerResolution:t.ownerResolution};
  });
  const statement:Statement={schemaVersion:2,kind:KIND,fixtureId:text(x.fixtureId),sourceSnapshotSha256:digest(x.sourceSnapshotSha256),
    previewSha256:digest(x.previewSha256),sourceSignerKeySha256:digest(x.sourceSignerKeySha256),
    inventoryReview:{reviewId:text(review.reviewId),revision:integer(review.revision,1)},destination:destination(x.destination),candidate:candidatePins(x.candidate),
    memberMappings,taskMappings,historyDisposition:"exclude-legacy-history",decision:"review-mapping-for-draft-only",
    reviewRevision:integer(x.reviewRevision,1),reviewerId:text(x.reviewerId),requestId:text(x.requestId),evidenceId:text(x.evidenceId)};
  if(JSON.stringify(statement)!==raw)return fail("invalid_handoff_wire");
  return statement;
}
function refKey(ref:SourceRef):string {return JSON.stringify([ref.origin,ref.field,ref.sourceId]);}
function makeRef(origin:SourceRef["origin"],identity:{field:string;value:string}):SourceRef {
  return {origin,field:identity.field,sourceId:identity.value};
}

/** Derive the complete candidate ingress from explicit source record mapping.
 * A same-name projection is never consulted to match identity. */
function mappedIngress(preview:VerifiedInventoryPreviewV2,statement:Statement,expected:ExpectedIngressV2):string{
  const inventory=preview.inventory,fixture=preview.fixtureId;
  if(inventory.history.lifecycleRecordCount!==0||inventory.history.acceptanceRecordCount!==0||inventory.history.dispatchRecordCount!==0||inventory.history.ticketAssignmentCount!==0)
    return fail("unsupported_history_present");
  if(preview.blockers.some(x=>x.code==="v2_inventory_limits_exceeded"))return fail("source_inventory_exceeds_v2_limits");
  const leadRows=inventory.roster.filter(row=>row.roleClaim.kind==="legacy-config-lead-id"&&row.identity.value===inventory.lead.value);
  // An absent exact lead record isn't repaired by a name-based role guess.
  if(leadRows.length!==1)return fail("source_lead_unresolved");
  const rosterByRef=new Map(inventory.roster.map(row=>[refKey(makeRef(row.origin,row.identity)),row]));
  const usedRoster=new Map<string,MemberMapping>();
  const members=new Map<string,MemberMapping>();
  let leads=0,reviewers=0;
  for(const member of statement.memberMappings){
    if(!namespace(member.memberKey,fixture,"mapped-member")||members.has(member.memberKey))return fail("duplicate_or_invalid_member_mapping");
    members.set(member.memberKey,member);
    if(member.role==="lead")leads++;
    if(member.role==="reviewer")reviewers++;
    if(member.sourceRecords.length===0){
      if(member.role!=="reviewer"||member.resolution!=="new-reviewer")return fail("unresolved_member_mapping");
      continue;
    }
    if(member.resolution!==(member.sourceRecords.length===1?"preserve-record":"explicit-reviewed-link"))return fail("unresolved_member_mapping");
    let explicitLead=false;
    for(const ref of member.sourceRecords){
      const key=refKey(ref),row=rosterByRef.get(key);
      if(!row)return fail("foreign_source_member");
      if(usedRoster.has(key))return fail("duplicate_source_member_mapping");
      usedRoster.set(key,member);
      explicitLead ||= row.roleClaim.kind==="legacy-config-lead-id";
    }
    // Require the actual explicit lead's group, and only it, to propose lead.
    // A reviewer is a newly explicit role, never an inferred legacy member.
    if((member.role==="lead")!==explicitLead || member.role==="reviewer" ||
      (explicitLead&&member.sourceRecords.some(ref=>ref.sourceId!==inventory.lead.value)))return fail("unresolved_source_role");
  }
  if(usedRoster.size!==inventory.roster.length||leads!==1||reviewers<1)return fail("unresolved_member_mapping");
  const tasksByRef=new Map(inventory.tasks.map(task=>[refKey(makeRef(task.origin,task.identity)),task]));
  const usedTasks=new Map<string,TaskMapping>();
  const taskKeys=new Set<string>();
  const sourceTasks=new Map<string,TaskMapping>();
  for(const task of statement.taskMappings){
    if(!namespace(task.taskKey,fixture,"mapped-task")||taskKeys.has(task.taskKey))return fail("duplicate_or_invalid_task_mapping");
    taskKeys.add(task.taskKey);
    const key=refKey(task.sourceRecord),original=tasksByRef.get(key);
    if(!original)return fail("foreign_source_task");
    if(usedTasks.has(key))return fail("duplicate_source_task_mapping");
    usedTasks.set(key,task);
    const sourceKey=JSON.stringify([original.origin,original.identity.value]);
    if(sourceTasks.has(sourceKey))return fail("duplicate_source_task_mapping");
    sourceTasks.set(sourceKey,task);
    const owner=members.get(task.ownerMemberKey);
    if(!owner||owner.role!=="worker")return fail("unresolved_owner_mapping");
    if(original.owner.kind==="explicit-plan-owner-id"){
      const legacyOwner=inventory.roster.filter(row=>row.origin==="plan"&&row.identity.value===original.owner.value);
      if(legacyOwner.length!==1||task.ownerResolution!=="preserve-plan-owner"||
        usedRoster.get(refKey(makeRef("plan",legacyOwner[0].identity)))!==owner)return fail("unresolved_owner_mapping");
    }else if(task.ownerResolution!=="assign-new-owner")return fail("unresolved_owner_mapping");
  }
  if(usedTasks.size!==inventory.tasks.length)return fail("unresolved_task_mapping");
  const sourcePrefix=`${fixture}-source-inc-`;
  const legacyIncarnation=inventory.source.incarnationId;
  if(!legacyIncarnation?.startsWith(sourcePrefix)||inventory.source.planRevision===null||
    !eq(expected.source,{teamId:`${fixture}:legacy-team`,incarnationId:`${fixture}:legacy-inc:${legacyIncarnation.slice(sourcePrefix.length)}`,revision:inventory.source.planRevision})
    ||expected.fixtureId!==fixture)return fail("source_ingress_scope_mismatch");
  const roster=[...members.values()].sort((a,b)=>cmp(a.memberKey,b.memberKey)).map(m=>({sourceMemberId:m.memberKey,proposedRole:m.role}));
  const tasks=[...statement.taskMappings].sort((a,b)=>cmp(a.taskKey,b.taskKey)).map(task=>{
    const original=tasksByRef.get(refKey(task.sourceRecord))!;
    const dependencies=original.dependencies.map(dep=>{
      const mapped=sourceTasks.get(JSON.stringify([original.origin,dep.value]));
      if(!mapped)return fail("unresolved_dependency_mapping");
      return mapped.taskKey;
    }).sort(cmp);
    return {sourceTaskId:task.taskKey,ownerSourceMemberId:task.ownerMemberKey,dependencySourceTaskIds:dependencies,legacyStatus:"pending"};
  });
  return JSON.stringify({schemaVersion:2,kind:"synthetic-v2-plan-ingress",fixtureId:fixture,source:expected.source,target:expected.target,roster,tasks});
}

/** Assess an exact, independently pinned mapping review + V2 reviewed-draft
 * + supplied empty destination receipt. All trust pins are caller context
 * supplied separately, never taken from the untrusted statement. */
export async function assessSyntheticMigrationReviewHandoff(raw:MigrationReviewHandoffInput):Promise<MigrationReviewHandoff>{
  try{
    const input=record(raw,["stageReport","previewRequest","previewJson","expectedSourceSnapshotSha256","expectedPreviewSha256",
      "ingressJson","expectedIngress","candidateJson","planReviewEvidence","expectedPlanReview","reviewedSnapshotJson",
      "destinationReceiptJson","expectedDestination","mappingEvidence","expectedMappingReview"]);
    // No awaits until every externally supplied pin/frame has been copied or
    // validated. Original staged report is an in-process provenance object.
    const previewJson=bounded(input.previewJson);
    const sourcePin=digest(input.expectedSourceSnapshotSha256),previewPin=digest(input.expectedPreviewSha256);
    if(!verifySyntheticMigrationInventoryPreview(input.stageReport,input.previewRequest,previewJson,sourcePin,previewPin))
      return blocked("inventory_preview_unverified");
    const preview=buildSyntheticMigrationInventoryPreview(input.stageReport,input.previewRequest);
    if(preview.status!=="review-blocked")return blocked("inventory_preview_unverified");
    const expectedIngress=ingress(input.expectedIngress),expectedReview=expectedPlanReview(input.expectedPlanReview);
    const expectedDestination=destination(input.expectedDestination),expectedHandoff=expectedMapping(input.expectedMappingReview);
    const rawIngress=bounded(input.ingressJson,2*1024*1024),candidateJson=bounded(input.candidateJson,4*1024*1024);
    const reviewedSnapshotJson=bounded(input.reviewedSnapshotJson,5*1024*1024),destinationReceipt=bounded(input.destinationReceiptJson);
    const planEvidence=record(input.planReviewEvidence,["decisionJson","signatureHex"]);
    const planReviewEvidence={decisionJson:bounded(planEvidence.decisionJson,8192),signatureHex:text(planEvidence.signatureHex,128)};
    if(input.mappingEvidence===null||input.mappingEvidence===undefined)return blocked("mapping_review_required");
    const mappingEvidence=record(input.mappingEvidence,["statementJson","signatureHex"]);
    const rawStatement=bounded(mappingEvidence.statementJson,MAX_STATEMENT),signature=hex(mappingEvidence.signatureHex,64);
    const statement=readStatement(rawStatement),fixture=preview.fixtureId;
    const key=hex(expectedHandoff.publicKeyHex,32);
    const statementSha256=sha(rawStatement);
    if(statementSha256!==expectedHandoff.statementSha256||statement.fixtureId!==fixture||
      statement.sourceSnapshotSha256!==sourcePin||statement.previewSha256!==previewPin||
      statement.sourceSignerKeySha256!==preview.inventory.signerKeySha256||!eq(statement.inventoryReview,preview.review))
      return blocked("handoff_source_scope_mismatch");
    if(statement.reviewRevision!==preview.review.revision||statement.reviewRevision!==expectedReview.reviewRevision
      ||statement.reviewRevision!==expectedHandoff.reviewRevision||statement.reviewerId!==expectedHandoff.reviewerId||
      statement.requestId!==expectedHandoff.requestId||statement.evidenceId!==expectedHandoff.evidenceId||
      !namespace(statement.reviewerId,fixture,"mapping-reviewer")||!namespace(statement.requestId,fixture,"mapping-review-request")||
      !namespace(statement.evidenceId,fixture,"mapping-review-evidence"))return blocked("handoff_review_scope_mismatch");
    if(!eq(statement.destination,expectedDestination))return blocked("handoff_destination_scope_mismatch");
    if(statement.candidate.candidateSha256!==sha(candidateJson)||statement.candidate.inputSha256!==expectedIngress.inputSha256
      ||statement.candidate.reviewedSnapshotSha256!==sha(reviewedSnapshotJson)||statement.candidate.reviewDecisionSha256!==expectedReview.decisionSha256
      ||statement.candidate.reviewerKeySha256!==sha(hex(expectedReview.publicKeyHex,32)))return blocked("handoff_candidate_pin_mismatch");
    const subtle=globalThis.crypto?.subtle;
    if(!subtle)return blocked("mapping_review_crypto_unavailable");
    try{
      const publicKey=await subtle.importKey("raw",key,{name:"Ed25519"},false,["verify"]);
      if(!await subtle.verify({name:"Ed25519"},publicKey,signature,encoder.encode(DOMAIN+rawStatement)))return blocked("mapping_review_signature_invalid");
    }catch{return blocked("mapping_review_signature_invalid");}
    // The mapping review signatory explicitly selected every identity/role/
    // owner; make sure the actual reviewed candidate represents that mapping.
    if(mappedIngress(preview,statement,expectedIngress)!==rawIngress)return blocked("candidate_mapping_mismatch");
    const candidate=await assessSyntheticV2Ingress(rawIngress,expectedIngress);
    if(candidate.status!=="draft-for-review"||JSON.stringify(candidate)!==candidateJson||candidate.planSha256!==statement.candidate.planSha256)
      return blocked("candidate_unverified");
    if(expectedDestination.teamId!==candidate.plan.teamId||expectedDestination.incarnationId!==candidate.plan.incarnationId||
      expectedDestination.planSha256!==candidate.planSha256||expectedDestination.headSha256!==candidate.planSha256||
      sha(destinationReceipt)!==expectedDestination.receiptSha256)return blocked("destination_pin_mismatch");
    try{
      const destination=await verifySyntheticReplayReceiptV2(destinationReceipt,{plan:candidate.plan,planSha256:expectedDestination.planSha256,
        revision:0,headSha256:expectedDestination.headSha256});
      if(destination.events.length!==0||destination.occupiedSlots!==0||destination.taskStates.some(t=>t.state.state!=="pending"))
        return blocked("destination_not_fresh");
    }catch{return blocked("destination_unverified");}
    const review=await assessSyntheticReviewedPlan(rawIngress,expectedIngress,candidateJson,planReviewEvidence,expectedReview);
    if(review.status!=="reviewed-draft"||JSON.stringify(review)!==reviewedSnapshotJson||review.candidateSha256!==statement.candidate.candidateSha256
      ||review.review.decisionSha256!==statement.candidate.reviewDecisionSha256||review.review.reviewerKeySha256!==statement.candidate.reviewerKeySha256)
      return blocked("plan_review_unverified");

    const body:Omit<ReviewedMigrationHandoff,"handoffSha256">={
      schemaVersion:2,kind:KIND,status:"reviewed-handoff-only",syntheticDraftReviewEligible:true,sourceSnapshotSha256:sourcePin,
      previewSha256:previewPin,inventoryReview:preview.review,destination:expectedDestination,candidate:statement.candidate,
      mappingReview:{statementSha256,reviewerKeySha256:sha(key),statement,verification:"matched-supplied-synthetic-key"},
      sourceBlockers:preview.blockers,blockers:["legacy-execution-history-not-importable","source-quiescence-is-signed-declaration-only",
        "destination-snapshot-not-live-or-reserved","synthetic-review-does-not-authenticate-human","explicit-production-authorization-required"],
      ...authority(),
    };
    return freeze({...body,handoffSha256:sha(JSON.stringify(body))});
  }catch(error){return blocked(error instanceof Denied?error.code:"invalid_handoff_wire");}
}

/** Revalidate exact reviewed-handoff bytes against an independently supplied
 * handoff digest. This is proof equality only, never eligibility for a write. */
export async function verifySyntheticMigrationReviewHandoff(
  input: MigrationReviewHandoffInput, handoffJson: string, expectedHandoffSha256: string,
): Promise<boolean> {
  try {
    const raw = bounded(handoffJson);
    const pin = digest(expectedHandoffSha256);
    const result = await assessSyntheticMigrationReviewHandoff(input);
    return result.status === "reviewed-handoff-only" && result.handoffSha256 === pin && JSON.stringify(result) === raw;
  } catch {
    return false;
  }
}
