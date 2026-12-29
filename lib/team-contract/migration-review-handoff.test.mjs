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
