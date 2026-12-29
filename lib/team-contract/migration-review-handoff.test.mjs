import assert from "node:assert/strict";
import {createHash,generateKeyPairSync,sign} from "node:crypto";
import {mkdtemp,mkdir,realpath,writeFile,readFile,readdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url);
const {assessSyntheticMigrationReviewHandoff:assess,verifySyntheticMigrationReviewHandoff:verify}=await jiti.import("./migration-review-handoff.ts");
const {assessStagedMigration}=await jiti.import("./staged-migration.ts");
const {projectLegacyTeamEvidence}=await jiti.import("./legacy-projection.ts");
const {MIGRATION_STAGING_ROOT_NAME}=await jiti.import("./staged-migration-reader.ts");
const {assessSyntheticV2Ingress}=await jiti.import("./baseline-v2-ingress.ts");
const {assessSyntheticReviewedPlan}=await jiti.import("./baseline-v2-review.ts");
const legacy=JSON.parse(await readFile(new URL("../../tests/fixtures/legacy-migration-v1.json",import.meta.url),"utf8"));
const preview=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-migration-inventory-preview.json",import.meta.url),"utf8"));
const fixture=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-migration-review-handoff.json",import.meta.url),"utf8"));
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");

async function stage(t,change=()=>{},fixed=true){
  const tmp=await mkdtemp(join(tmpdir(),"synthetic-review-handoff-"));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const stagingRoot=join(await realpath(tmp),MIGRATION_STAGING_ROOT_NAME),bundle=join(stagingRoot,"fixture");
  await mkdir(bundle,{recursive:true});
  const metadata=structuredClone(legacy.metadata),source={...preview.request.expectedSource};delete source.manifestSha256;
  metadata.source=source;metadata.evidence.teamId=source.teamId;metadata.evidence.plan.incarnationId=source.incarnationId;
  change(metadata);
  const payloads={
    "metadata.json":Buffer.from(JSON.stringify(metadata)),
    "projection.json":Buffer.from(JSON.stringify(projectLegacyTeamEvidence(metadata.evidence))),
    "freeze.json":Buffer.from(JSON.stringify({schemaVersion:1,...legacy.verification,source})),
  };
  const manifest=Buffer.from(JSON.stringify({schemaVersion:1,kind:"legacy-migration-staging-bundle",source,
    files:Object.entries(payloads).map(([name,bytes])=>({name,byteLength:bytes.length,sha256:sha(bytes)}))}));
  let publicKeyPem,signature;
  if(fixed){
    assert.equal(sha(manifest),preview.request.expectedSource.manifestSha256);
    publicKeyPem=preview.stagedSigner.publicKeyPem;signature=Buffer.from(preview.stagedSigner.manifestSignatureHex,"hex");
  }else{
    const {publicKey,privateKey}=generateKeyPairSync("ed25519");
    publicKeyPem=publicKey.export({type:"spki",format:"pem"});signature=sign(null,manifest,privateKey);
  }
  for(const [name,bytes] of Object.entries(payloads))await writeFile(join(bundle,name),bytes);
  await writeFile(join(bundle,"manifest.json"),manifest);await writeFile(join(bundle,"manifest.sig"),signature);
  const report=await assessStagedMigration({stagingRoot,bundleName:"fixture",expectedManifestSha256:sha(manifest),
    trustedSigner:{verifierId:legacy.verification.verifierId,publicKeyPem},expectedSource:{teamId:source.teamId,incarnationId:source.incarnationId}});
  return {report,bundle,stagingRoot};
}
function input(report){
  const {handoffJson:ignored,...rest}=structuredClone(fixture);
  assert.ok(ignored);
  return {stageReport:report,previewRequest:structuredClone(preview.request),previewJson:preview.previewJson,
    expectedSourceSnapshotSha256:preview.sourceSnapshotSha256,expectedPreviewSha256:preview.previewSha256,...rest};
}
async function blocked(args,code){
  const result=await assess(args);
  assert.equal(result.status,"blocked",JSON.stringify(result));
  assert.deepEqual(result.blockers,[code]);
  assert.equal(result.syntheticDraftReviewEligible,false);assert.equal(result.productionApprovalAuthorized,false);
  assert.equal(result.humanIdentityAuthenticated,false);assert.equal(result.importAuthorized,false);assert.equal(result.executionAuthorized,false);
  assert.equal("candidate" in result,false);assert.equal("mappingReview" in result,false);
}
function signMapping(args,mutate){
  const body=JSON.parse(args.mappingEvidence.statementJson);mutate(body);
  const statementJson=JSON.stringify(body),{publicKey,privateKey}=generateKeyPairSync("ed25519");
  const publicKeyHex=publicKey.export({type:"spki",format:"der"}).subarray(12).toString("hex");
  args.mappingEvidence={statementJson,signatureHex:sign(null,Buffer.from("pi-team-v2-migration-review-handoff\0"+statementJson),privateKey).toString("hex")};
  args.expectedMappingReview={...args.expectedMappingReview,publicKeyHex,statementSha256:sha(statementJson)};
  return args;
}
test("actual verified source fixture + independent signed mapping/review + exact supplied empty destination receipt form reviewed-draft-only handoff",async(t)=>{
  const {report,bundle,stagingRoot}=await stage(t);
  assert.equal(report.status,"baseline-review-required");
  const bytes=async()=>Promise.all((await readdir(bundle)).sort().map(async name=>[name,sha(await readFile(join(bundle,name)))]));
  const before=await bytes();
  const result=await assess(input(report));
  assert.equal(result.status,"reviewed-handoff-only",JSON.stringify(result));
  assert.equal(JSON.stringify(result),fixture.handoffJson);
  const pinned=JSON.parse(fixture.handoffJson).handoffSha256;
  assert.equal(await verify(input(report),fixture.handoffJson,pinned),true);
  const forged=JSON.parse(fixture.handoffJson);forged.productionApprovalAuthorized=true;
  assert.equal(await verify(input(report),JSON.stringify(forged),pinned),false);
  assert.equal(await verify(input(report),fixture.handoffJson,"0".repeat(64)),false);
  assert.equal(result.syntheticDraftReviewEligible,true);
  assert.equal(result.humanIdentityAuthenticated,false);assert.equal(result.productionApprovalAuthorized,false);
  assert.equal(result.importAuthorized,false);assert.equal(result.executionAuthorized,false);
  assert.ok(result.blockers.includes("legacy-execution-history-not-importable"));
  assert.ok(result.blockers.includes("destination-snapshot-not-live-or-reserved"));
  assert.ok(result.sourceBlockers.some(i=>i.code==="display_name_collision_distinct_ids"));
  assert.ok(result.mappingReview.statement.memberMappings.some(m=>m.sourceRecords.some(r=>r.sourceId==="p-alice")));
  assert.ok(result.mappingReview.statement.memberMappings.some(m=>m.sourceRecords.some(r=>r.sourceId==="worker-a")));
  assert.ok(Object.isFrozen(result.mappingReview.statement.memberMappings[0].sourceRecords));
  assert.deepEqual(await bytes(),before);
  assert.deepEqual(await readdir(stagingRoot),["fixture"]);
});
test("missing/foreign preview, signer, revision, source and destination pins fail closed",async(t)=>{
  const {report}=await stage(t);
  await blocked(input(structuredClone(report)),"inventory_preview_unverified");
  let args=input(report);args.expectedPreviewSha256="0".repeat(64);await blocked(args,"inventory_preview_unverified");
  args=input(report);args.previewRequest.review.revision++;await blocked(args,"inventory_preview_unverified");
  args=input(report);args.expectedMappingReview.reviewRevision++;await blocked(args,"handoff_review_scope_mismatch");
  args=input(report);args.expectedPlanReview.reviewRevision++;await blocked(args,"handoff_review_scope_mismatch");
  args=input(report);args.expectedMappingReview.publicKeyHex="0".repeat(64);await blocked(args,"mapping_review_signature_invalid");
  args=input(report);args.mappingEvidence=null;await blocked(args,"mapping_review_required");
  await blocked(signMapping(input(report),s=>s.sourceSignerKeySha256="0".repeat(64)),"handoff_source_scope_mismatch");
  await blocked(signMapping(input(report),s=>s.sourceSnapshotSha256="0".repeat(64)),"handoff_source_scope_mismatch");
  args=input(report);args.expectedDestination.incarnationId="fixture-migration-v1:v2-inc:other";await blocked(args,"handoff_destination_scope_mismatch");
  // A digest-correlated, signed statement still cannot advertise a nonfresh destination.
  args=input(report);args.expectedDestination.revision=1;await blocked(args,"destination_not_fresh");
  const other=await stage(t,()=>{},false);
  assert.equal(other.report.status,"baseline-review-required");
  await blocked(input(other.report),"inventory_preview_unverified","different supplied signer can't reuse old pins");
  const foreign=await stage(t,m=>m.evidence.plan.tasks.reverse(),false);
  assert.equal(foreign.report.status,"baseline-review-required");
  await blocked(input(foreign.report),"inventory_preview_unverified");
  const history=await stage(t,m=>m.lifecycleRecordCount=1,false);
  assert.equal(history.report.status,"blocked");
  await blocked(input(history.report),"inventory_preview_unverified");
  let getters=0;
  const accessor=input(report);Object.defineProperty(accessor,"candidateJson",{enumerable:true,get(){getters++;return fixture.candidateJson;}});
  await blocked(accessor,"invalid_handoff_wire");assert.equal(getters,0);
});
test("separately signed but invalid mappings cannot resolve identities by name, omit rows, duplicate IDs or replace an established owner",async(t)=>{
  const {report}=await stage(t);
  for(const [mutate,code] of [
    [s=>s.memberMappings.pop(),"unresolved_member_mapping"],
    [s=>s.memberMappings.push(s.memberMappings[0]),"duplicate_or_invalid_member_mapping"],
    [s=>s.memberMappings[1].sourceRecords.push(s.memberMappings[0].sourceRecords[0]),"unresolved_member_mapping"],
    [s=>{s.memberMappings[1].resolution="explicit-reviewed-link";s.memberMappings[1].sourceRecords.push(s.memberMappings[0].sourceRecords[0]);},"duplicate_source_member_mapping"],
    [s=>s.memberMappings[1].sourceRecords[0].sourceId="alice","foreign_source_member"],
    [s=>s.memberMappings[0].role="worker","unresolved_source_role"],
    [s=>s.memberMappings[2].role="worker","unresolved_member_mapping"],
    [s=>s.taskMappings.pop(),"unresolved_task_mapping"],
    [s=>s.taskMappings.push(s.taskMappings[0]),"duplicate_or_invalid_task_mapping"],
    [s=>{s.taskMappings.push({...s.taskMappings[0],taskKey:"fixture-migration-v1:mapped-task:duplicate"});},"duplicate_source_task_mapping"],
    [s=>s.taskMappings[0].sourceRecord.sourceId="task-other","foreign_source_task"],
    [s=>s.taskMappings[0].ownerMemberKey=s.memberMappings[3].memberKey,"unresolved_owner_mapping"],
    [s=>s.taskMappings[2].ownerResolution="preserve-plan-owner","unresolved_owner_mapping"],
    [s=>s.taskMappings[2].ownerMemberKey=s.memberMappings[0].memberKey,"unresolved_owner_mapping"],
    [s=>s.taskMappings[2].ownerMemberKey=s.memberMappings[4].memberKey,"candidate_mapping_mismatch"],
    [s=>s.historyDisposition="import-history","invalid_handoff_wire"],
  ]) await blocked(signMapping(input(report),mutate),code);
});
test("candidate, plan decision and destination bytes must match the independently signed review context",async(t)=>{
  const {report}=await stage(t);
  let args=input(report);
  const candidate=JSON.parse(args.candidateJson);candidate.importAuthorized=true;args.candidateJson=JSON.stringify(candidate);
  await blocked(args,"handoff_candidate_pin_mismatch");
  args=input(report);
  const destination=JSON.parse(args.destinationReceiptJson);destination.taskStates[0].state={state:"accepted",resultId:"fake",reviewerId:"fake"};
  args.destinationReceiptJson=JSON.stringify(destination);
  await blocked(args,"destination_pin_mismatch");
  args.expectedDestination.receiptSha256=sha(args.destinationReceiptJson);
  await blocked(signMapping(args,s=>s.destination=args.expectedDestination),"destination_unverified");
  args=input(report);const signature=args.planReviewEvidence.signatureHex;
  args.planReviewEvidence.signatureHex=(signature[0]==="0"?"1":"0")+signature.slice(1);
  await blocked(args,"plan_review_unverified");
  args=input(report);const reviewed=JSON.parse(args.reviewedSnapshotJson);reviewed.productionApprovalAuthorized=true;
  args.reviewedSnapshotJson=JSON.stringify(reviewed);
  await blocked(signMapping(args,s=>s.candidate.reviewedSnapshotSha256=sha(args.reviewedSnapshotJson)),"plan_review_unverified");
  args=input(report);const altered=JSON.parse(args.mappingEvidence.statementJson);altered.executionAuthorized=true;
  args.mappingEvidence.statementJson=JSON.stringify(altered);args.expectedMappingReview.statementSha256=sha(args.mappingEvidence.statementJson);
  await blocked(args,"invalid_handoff_wire");
});

test("an explicit independently signed identity link is different from silent by-name collapse",async(t)=>{
  const {report}=await stage(t);
  const args=input(report);
  const original=JSON.parse(args.ingressJson);
  // Independently author the alternate reviewed mapping: two original
  // identity records in one explicit link, no display-name matching.
  const planAlice=original.fixtureId+":mapped-member:plan-alice",workerA=original.fixtureId+":mapped-member:worker-a";
  original.roster=original.roster.filter(m=>m.sourceMemberId!==workerA);
  original.tasks[2].ownerSourceMemberId=planAlice;
  args.ingressJson=JSON.stringify(original);
  args.expectedIngress={...args.expectedIngress,inputSha256:sha(args.ingressJson)};
  const candidate=await assessSyntheticV2Ingress(args.ingressJson,args.expectedIngress);
  assert.equal(candidate.status,"draft-for-review");
  args.candidateJson=JSON.stringify(candidate);
  const planDecision=JSON.parse(args.planReviewEvidence.decisionJson);
  planDecision.inputSha256=candidate.inputSha256;planDecision.candidateSha256=sha(args.candidateJson);planDecision.planSha256=candidate.planSha256;
  const decisionJson=JSON.stringify(planDecision),{publicKey,privateKey}=generateKeyPairSync("ed25519");
  const publicKeyHex=publicKey.export({type:"spki",format:"der"}).subarray(12).toString("hex");
  args.planReviewEvidence={decisionJson,signatureHex:sign(null,Buffer.from("pi-team-v2-reviewed-plan-decision\0"+decisionJson),privateKey).toString("hex")};
  args.expectedPlanReview={...args.expectedPlanReview,publicKeyHex,decisionSha256:sha(decisionJson)};
  const reviewed=await assessSyntheticReviewedPlan(args.ingressJson,args.expectedIngress,args.candidateJson,args.planReviewEvidence,args.expectedPlanReview);
  assert.equal(reviewed.status,"reviewed-draft");args.reviewedSnapshotJson=JSON.stringify(reviewed);
  const destination=JSON.parse(args.destinationReceiptJson);
  destination.scope.planSha256=candidate.planSha256;destination.plan=candidate.plan;destination.headSha256=candidate.planSha256;
  destination.taskStates=candidate.plan.tasks.map(task=>({taskId:task.taskId,ownerId:task.ownerId,state:{state:"pending"}}));
  args.destinationReceiptJson=JSON.stringify(destination);
  args.expectedDestination={...args.expectedDestination,planSha256:candidate.planSha256,headSha256:candidate.planSha256,receiptSha256:sha(args.destinationReceiptJson)};
  signMapping(args,statement=>{
    const alice=statement.memberMappings.find(m=>m.memberKey===planAlice);
    const config=statement.memberMappings.find(m=>m.memberKey===workerA);
    alice.resolution="explicit-reviewed-link";alice.sourceRecords.push(config.sourceRecords[0]);
    statement.memberMappings=statement.memberMappings.filter(m=>m.memberKey!==workerA);
    statement.taskMappings[2].ownerMemberKey=planAlice;
    statement.candidate={inputSha256:candidate.inputSha256,candidateSha256:sha(args.candidateJson),planSha256:candidate.planSha256,
      reviewedSnapshotSha256:sha(args.reviewedSnapshotJson),reviewDecisionSha256:args.expectedPlanReview.decisionSha256,reviewerKeySha256:sha(Buffer.from(publicKeyHex,"hex"))};
    statement.destination=args.expectedDestination;
  });
  const result=await assess(args);
  assert.equal(result.status,"reviewed-handoff-only",JSON.stringify(result));
  assert.equal(result.mappingReview.statement.memberMappings.find(m=>m.memberKey===planAlice).sourceRecords.length,2);
  assert.ok(result.sourceBlockers.some(i=>i.code==="display_name_collision_distinct_ids"),"still not actual identity proof");
  assert.equal(result.productionApprovalAuthorized,false);assert.equal(result.importAuthorized,false);assert.equal(result.executionAuthorized,false);
});

const {assessSyntheticMigrationExecutionPreview:executionPreview,verifySyntheticMigrationExecutionPreview:verifyExecution}=await jiti.import("./migration-execution-preview.ts");
// A deliberately constructed copy of the Rust PreparationReceipt wire shape,
// NOT a claim that a native actor actually prepared or committed.
function executionInput(report){
  const handoffInput=input(report),handoff=JSON.parse(fixture.handoffJson);
  const candidate=JSON.parse(fixture.candidateJson);
  const preparation={schemaVersion:2,kind:"synthetic-v2-reviewed-writer-preparation",profileId:"fixture-migration-v1",
    profileScopeSha256:sha("synthetic-profile-scope-fixture-only"),teamId:candidate.plan.teamId,incarnationId:candidate.plan.incarnationId,
    fixtureId:candidate.plan.fixtureId,planSha256:candidate.planSha256,reviewDecisionSha256:handoff.candidate.reviewDecisionSha256,
    reviewedSnapshotSha256:handoff.candidate.reviewedSnapshotSha256,initialRevision:0,queueCapacity:2,
    humanIdentityAuthenticated:false,productionApprovalAuthorized:false,importAuthorized:false,executionAuthorized:false};
  const actorPreparationJson=JSON.stringify(preparation);
  return {handoffInput,handoffJson:fixture.handoffJson,expectedHandoffSha256:handoff.handoffSha256,actorPreparationJson,
    expectedActorPreparation:{profileId:preparation.profileId,profileScopeSha256:preparation.profileScopeSha256,
      queueCapacity:preparation.queueCapacity,receiptSha256:sha(actorPreparationJson)}};
}
test("reviewed execution preview is exact pending graph, not actor commit or task execution",async(t)=>{
  const {report}=await stage(t);
  const args=executionInput(report),result=await executionPreview(args);
  assert.equal(result.status,"reviewed-preview-only",JSON.stringify(result));
  assert.equal(result.executionAuthorized,false);
  assert.equal(result.importAuthorized,false);
  assert.equal(result.productionApprovalAuthorized,false);
  assert.equal(result.humanIdentityAuthenticated,false);
  assert.equal(result.durableActorEstablished,false);
  assert.equal(result.actorPreparation.evidence,"matched-supplied-precommit-receipt");
  const plan=JSON.parse(fixture.candidateJson).plan;
  assert.equal(result.tasks.length,plan.tasks.length);
  assert.equal(result.members.length,plan.members.length);
  for(const task of result.tasks){
    const p=plan.tasks.find(x=>x.taskId===task.taskId);
    assert.equal(task.ownerId,p.ownerId);
    assert.deepEqual(task.dependencyIds,p.dependencyIds);
    assert.deepEqual(task.awaitingAcceptedTaskIds,p.dependencyIds);
    assert.equal(task.dependencyGate,p.dependencyIds.length?"await-accepted-dependencies":"no-dependencies");
    assert.equal(task.state,"pending");assert.equal(task.admission.state,"not-admitted");
    assert.equal(task.admission.actorId,plan.members.find(m=>m.role==="lead").memberId);
    assert.equal(task.reporting.actorId,p.ownerId);
    assert.equal(task.reporting.state,"no-result");
    assert.deepEqual(task.acceptance.eligibleReviewerIds,plan.members.filter(m=>m.role==="reviewer").map(m=>m.memberId));
    assert.equal(task.acceptance.state,"await-result-and-independent-review");
    assert.equal(task.executionAuthorized,false);
    assert.ok(Object.isFrozen(task.dependencyIds));
  }
  assert.equal(result.capacity.scope,"supplied-empty-destination-not-live");
  assert.equal(result.capacity.occupiedSlots,0);
  assert.ok(result.blockers.includes("supplied-preparation-is-not-durable-actor-commit"));
  assert.equal(await verifyExecution(args,JSON.stringify(result),result.previewSha256),true);
  assert.equal(await verifyExecution(args,JSON.stringify({...result,durableActorEstablished:true}),result.previewSha256),false);
  assert.equal(await verifyExecution(args,JSON.stringify(result),"0".repeat(64)),false);
  const expected={actorPreparationJson:args.actorPreparationJson,expectedActorPreparation:args.expectedActorPreparation,
    previewJson:JSON.stringify(result),previewSha256:result.previewSha256};
  assert.deepEqual(expected,JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-reviewed-execution-preview.json",import.meta.url),"utf8")));
});
test("execution preview refuses missing, stale, substituted or forged precommit evidence and handoff",async(t)=>{
  const {report}=await stage(t);
  async function reject(args,code){
    const result=await executionPreview(args);
    assert.equal(result.status,"blocked",JSON.stringify(result));
    assert.deepEqual(result.blockers,[code]);
    assert.equal(result.durableActorEstablished,false);assert.equal(result.executionAuthorized,false);
    assert.equal("tasks" in result,false);
  }
  let args=executionInput(report);args.actorPreparationJson=null;await reject(args,"actor_preparation_required");
  args=executionInput(report);args.expectedActorPreparation=null;await reject(args,"actor_preparation_required");
  for(const [key,value] of [
    ["teamId","fixture-foreign:v2-team"],["incarnationId","fixture-migration-v1:v2-inc:old"],
    ["initialRevision",1],["reviewDecisionSha256","0".repeat(64)],["reviewedSnapshotSha256","0".repeat(64)],
    ["planSha256","0".repeat(64)],["profileId","fixture-other-profile"],["profileScopeSha256","0".repeat(64)],
    ["queueCapacity",3],["executionAuthorized",true],["productionApprovalAuthorized",true],["durableActorEstablished",true],
  ]){
    args=executionInput(report);
    const actor=JSON.parse(args.actorPreparationJson);actor[key]=value;
    args.actorPreparationJson=JSON.stringify(actor);
    // Even a newly supplied receipt SHA alone can't defeat the independent scope.
    args.expectedActorPreparation.receiptSha256=sha(args.actorPreparationJson);
    await reject(args,"actor_preparation_unverified");
  }
  args=executionInput(report);args.actorPreparationJson=args.actorPreparationJson.replace('"initialRevision":0','"initialRevision":0,"initialRevision":0');
  args.expectedActorPreparation.receiptSha256=sha(args.actorPreparationJson);await reject(args,"actor_preparation_unverified");
  args=executionInput(report);args.expectedActorPreparation.queueCapacity=65;await reject(args,"invalid_execution_preview_wire");
  args=executionInput(report);args.expectedHandoffSha256="0".repeat(64);await reject(args,"handoff_unverified");
  args=executionInput(report);
  const handoff=JSON.parse(args.handoffJson);
  handoff.mappingReview.statement.memberMappings[1].role="reviewer";
  args.handoffJson=JSON.stringify(handoff);await reject(args,"handoff_unverified");
  args=executionInput(report);
  const candidate=JSON.parse(args.handoffInput.candidateJson);candidate.plan.tasks[0].ownerId=candidate.plan.members[0].memberId;
  args.handoffInput.candidateJson=JSON.stringify(candidate);await reject(args,"handoff_unverified");
  args=executionInput(report);args.handoffInput.expectedMappingReview.reviewRevision++;await reject(args,"handoff_unverified");
  args=executionInput(report);args.handoffInput.expectedDestination.revision=1;await reject(args,"handoff_unverified");
  let invoked=0;
  args=executionInput(report);Object.defineProperty(args.expectedActorPreparation,"queueCapacity",{get(){invoked++;return 2;}});
  await reject(args,"invalid_execution_preview_wire");assert.equal(invoked,0);
});

// The standalone native parity runner supplies only stdout DTOs from the
// actual synthetic Rust PreparedWriter test, not any live profile or path.
// The normal JS suite remains independent of the Rust toolchain.
if(process.env.PI_SYNTHETIC_NATIVE_PREVIEW_PAIR!==undefined){
  test("actual Rust precommit pair passes TS preview with independent physical scope pins",async(t)=>{
    const pair=JSON.parse(process.env.PI_SYNTHETIC_NATIVE_PREVIEW_PAIR);
    assert.equal(pair.length,2);
    const {report}=await stage(t);
    const previews=[];
    for(const native of pair){
      const args={...executionInput(report),...native};
      const result=await executionPreview(args);
      assert.equal(result.status,"reviewed-preview-only",JSON.stringify(result));
      assert.equal(result.actorPreparation.profileScopeSha256,native.expectedActorPreparation.profileScopeSha256);
      assert.equal(result.actorPreparation.receiptSha256,native.expectedActorPreparation.receiptSha256);
      assert.equal(result.durableActorEstablished,false);
      assert.equal(result.executionAuthorized,false);
      assert.equal(result.importAuthorized,false);
      assert.ok(result.tasks.every(task=>task.state==="pending"&&task.admission.state==="not-admitted"));
      assert.equal(await verifyExecution(args,JSON.stringify(result),result.previewSha256),true);
      previews.push(result);
    }
    assert.notEqual(previews[0].actorPreparation.profileScopeSha256,previews[1].actorPreparation.profileScopeSha256);
    assert.notEqual(previews[0].previewSha256,previews[1].previewSha256);
    assert.deepEqual(previews[0].tasks,previews[1].tasks);
    // Same label, same reviewed plan, different physical profile. Replacing
    // just the receipt, even repinning its SHA, cannot substitute its scope.
    const args={...executionInput(report),...pair[0],actorPreparationJson:pair[1].actorPreparationJson};
    args.expectedActorPreparation={...pair[0].expectedActorPreparation,receiptSha256:pair[1].expectedActorPreparation.receiptSha256};
    const foreign=await executionPreview(args);
    assert.equal(foreign.status,"blocked");assert.deepEqual(foreign.blockers,["actor_preparation_unverified"]);
    assert.equal(await verifyExecution({...executionInput(report),...pair[1]},JSON.stringify(previews[0]),previews[0].previewSha256),false);
  });
}
