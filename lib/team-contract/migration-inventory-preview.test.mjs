import assert from "node:assert/strict";
import { createHash,generateKeyPairSync,sign } from "node:crypto";
import { mkdtemp,mkdir,realpath,writeFile,readFile,rm,readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url);
const {assessStagedMigration,getVerifiedStagedSourceInventory}=await jiti.import("./staged-migration.ts");
const {projectLegacyTeamEvidence}=await jiti.import("./legacy-projection.ts");
const {MIGRATION_STAGING_ROOT_NAME}=await jiti.import("./staged-migration-reader.ts");
const {buildSyntheticMigrationInventoryPreview:build,verifySyntheticMigrationInventoryPreview:verify}=await jiti.import("./migration-inventory-preview.ts");
const legacy=JSON.parse(await readFile(new URL("../../tests/fixtures/legacy-migration-v1.json",import.meta.url),"utf8"));
const fixture=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-migration-inventory-preview.json",import.meta.url),"utf8"));
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
async function stage(t,change=()=>{},projectionOverride,forceFreshSigner=false){
  const tmp=await mkdtemp(join(tmpdir(),"synthetic-inventory-preview-"));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const stagingRoot=join(await realpath(tmp),MIGRATION_STAGING_ROOT_NAME);
  const bundle=join(stagingRoot,"fixture");
  await mkdir(bundle,{recursive:true});
  const metadata=structuredClone(legacy.metadata),source={...fixture.request.expectedSource};
  delete source.manifestSha256;
  metadata.source=source;metadata.evidence.teamId=source.teamId;metadata.evidence.plan.incarnationId=source.incarnationId;
  change(metadata);
  const freeze={schemaVersion:1,...legacy.verification,source:metadata.source};
  const payloads={
    "metadata.json":Buffer.from(JSON.stringify(metadata)),
    "projection.json":Buffer.from(JSON.stringify(projectionOverride??projectLegacyTeamEvidence(metadata.evidence))),
    "freeze.json":Buffer.from(JSON.stringify(freeze)),
  };
  const manifest=Buffer.from(JSON.stringify({schemaVersion:1,kind:"legacy-migration-staging-bundle",source:metadata.source,
    files:Object.entries(payloads).map(([name,bytes])=>({name,byteLength:bytes.length,sha256:hash(bytes)}))}));
  const manifestSha256=hash(manifest);
  let publicKeyPem,signature,expectedSignerKeySha256;
  if(!forceFreshSigner&&manifestSha256===fixture.request.expectedSource.manifestSha256){
    publicKeyPem=fixture.stagedSigner.publicKeyPem;
    signature=Buffer.from(fixture.stagedSigner.manifestSignatureHex,"hex");
    expectedSignerKeySha256=fixture.request.expectedSignerKeySha256;
  }else{
    const {publicKey,privateKey}=generateKeyPairSync("ed25519");
    publicKeyPem=publicKey.export({type:"spki",format:"pem"});
    signature=sign(null,manifest,privateKey);
    expectedSignerKeySha256=hash(publicKey.export({type:"spki",format:"der"}));
  }
  for(const [name,bytes] of Object.entries(payloads))await writeFile(join(bundle,name),bytes);
  await writeFile(join(bundle,"manifest.json"),manifest);
  await writeFile(join(bundle,"manifest.sig"),signature);
  const report=await assessStagedMigration({stagingRoot,bundleName:"fixture",expectedManifestSha256:manifestSha256,
    trustedSigner:{verifierId:freeze.verifierId,publicKeyPem},
    expectedSource:{teamId:metadata.source.teamId,incarnationId:metadata.source.incarnationId}});
  const request={...structuredClone(fixture.request),expectedSource:{...metadata.source,manifestSha256},
    expectedPayloadDigests:{metadataSha256:hash(payloads["metadata.json"]),projectionSha256:hash(payloads["projection.json"]),freezeSha256:hash(payloads["freeze.json"])},expectedSignerKeySha256};
  return {report,request,bundle,stagingRoot};
}
function assertBlocked(report,code){
  assert.equal(report.status,"blocked");
  assert.deepEqual(report.blockers,[{code,fields:[]}]);
  assert.equal(report.inventory,null);assert.equal(report.previewSha256,null);assert.equal(report.sourceSnapshotSha256,null);
  assert.equal(report.candidateReady,false);assert.equal(report.importAuthorized,false);assert.equal(report.executionAuthorized,false);
}
test("actual signed clean synthetic stage preserves original source records/field pointers and exact independent preview pins",async(t)=>{
  const {report,request,bundle,stagingRoot}=await stage(t);
  assert.equal(report.status,"baseline-review-required");
  assert.deepEqual(request,fixture.request);
  const bytes=async()=>Promise.all((await readdir(bundle)).sort().map(async name=>[name,hash(await readFile(join(bundle,name)))]));
  const before=await bytes();
  const preview=build(report,request);
  assert.equal(preview.status,"review-blocked");
  assert.equal(JSON.stringify(preview),fixture.previewJson);
  assert.equal(preview.sourceSnapshotSha256,fixture.sourceSnapshotSha256);
  assert.equal(preview.previewSha256,fixture.previewSha256);
  assert.equal(verify(report,request,fixture.previewJson,fixture.sourceSnapshotSha256,fixture.previewSha256),true);
  assert.equal(preview.candidateReady,false);assert.equal(preview.importAuthorized,false);assert.equal(preview.executionAuthorized,false);
  assert.equal(preview.inventory.roster.length,4,"do not collapse plan p-alice into worker-a by name");
  assert.deepEqual(preview.inventory.projectedWorkerIds,["worker-a","worker-b"]);
  assert.equal(preview.inventory.tasks[0].owner.value,"p-alice");
  assert.equal(preview.inventory.tasks[2].owner.value,null,"ticket creator is not owner");
  assert.ok(preview.blockers.some(i=>i.code==="plan_owner_identity_unreconciled"));
  assert.ok(preview.blockers.some(i=>i.code==="ticket_creator_not_owner"));
  assert.doesNotMatch(JSON.stringify(preview),/"name":|"subject":|not included in report|PRIVATE KEY|synthetic-inventory-preview-/);
  assert.ok(Object.isFrozen(preview.inventory.tasks[0].owner));
  const copy=getVerifiedStagedSourceInventory(report);copy.roster.length=0;
  assert.equal(getVerifiedStagedSourceInventory(report).roster.length,4,"getter clone cannot alter private evidence");
  assert.deepEqual(await bytes(),before);
  assert.deepEqual(await readdir(stagingRoot),["fixture"],"pure preview creates no target");
});
test("unverified, duplicated, foreign and changed snapshots or review revisions fail closed",async(t)=>{
  const {report,request}=await stage(t);
  const preview=build(report,request);
  assertBlocked(build(structuredClone(report),request),"verified_clean_staging_required");
  assert.equal(getVerifiedStagedSourceInventory(structuredClone(report)),null);
  const missing=structuredClone(request);delete missing.expectedPayloadDigests;
  assertBlocked(build(report,missing),"invalid_preview_request");
  assertBlocked(build(report,{...request,targetPath:"not-allowed"}),"invalid_preview_request");
  const source=structuredClone(request);source.expectedSource.planRevision++;
  assertBlocked(build(report,source),"source_snapshot_pin_mismatch");
  const foreign=structuredClone(request);foreign.fixtureId="fixture-other";foreign.expectedSource.teamId="fixture-other-source-team";
  foreign.expectedSource.incarnationId="fixture-other-source-inc-old";foreign.review.reviewId="fixture-other:inventory-review:r1";
  assertBlocked(build(report,foreign),"source_snapshot_pin_mismatch");
  const digest=structuredClone(request);digest.expectedPayloadDigests.projectionSha256="0".repeat(64);
  assertBlocked(build(report,digest),"source_snapshot_pin_mismatch");
  const changed=await stage(t,m=>m.evidence.plan.tasks.reverse());
  assert.equal(changed.report.status,"baseline-review-required");
  assertBlocked(build(changed.report,request),"source_snapshot_pin_mismatch");
  const alternateSigner=await stage(t,()=>{},undefined,true);
  assert.equal(alternateSigner.report.status,"baseline-review-required");
  assert.equal(alternateSigner.request.expectedSource.manifestSha256,request.expectedSource.manifestSha256);
  assert.notEqual(alternateSigner.request.expectedSignerKeySha256,request.expectedSignerKeySha256);
  assertBlocked(build(alternateSigner.report,request),"source_snapshot_pin_mismatch");
  const newReview={...request,review:{...request.review,revision:2}};
  const second=build(report,newReview);
  assert.equal(second.status,"review-blocked");
  assert.equal(second.sourceSnapshotSha256,preview.sourceSnapshotSha256);
  assert.notEqual(second.previewSha256,preview.previewSha256);
  assert.equal(verify(report,newReview,fixture.previewJson,fixture.sourceSnapshotSha256,fixture.previewSha256),false);
  assert.equal(verify(report,request,fixture.previewJson,"0".repeat(64),fixture.previewSha256),false);
  for(const mutate of [
    r=>r.inventory.roster.shift(),r=>r.inventory.tasks[0].owner.value="worker-a",r=>r.blockers=[],
    r=>r.review.revision++,r=>r.candidateReady=true,r=>r.importAuthorized=true,r=>r.executionAuthorized=true,
  ]){
    const forged=JSON.parse(fixture.previewJson);mutate(forged);
    assert.equal(verify(report,request,JSON.stringify(forged),fixture.sourceSnapshotSha256,fixture.previewSha256),false);
  }
});
test("clean-stage omissions and name-only lead are explicit blockers, duplicate tasks/runtime fields cannot produce a preview",async(t)=>{
  const missingOwner=await stage(t,m=>delete m.evidence.plan.tasks[0].ownerId);
  assert.equal(missingOwner.report.status,"baseline-review-required");
  const preview=build(missingOwner.report,missingOwner.request);
  assert.equal(preview.status,"review-blocked");
  assert.ok(preview.blockers.some(i=>i.code==="plan_owner_missing"&&i.fields.includes("/evidence/plan/tasks/0/ownerId")));
  const nameOnly=await stage(t,m=>m.evidence.team.leadAgentId="not-present");
  assert.equal(nameOnly.report.status,"baseline-review-required");
  const namePreview=build(nameOnly.report,nameOnly.request);
  assert.ok(namePreview.blockers.some(i=>i.code==="lead_name_without_matching_id"));
  assert.equal(namePreview.inventory.roster.find(r=>r.identity.value==="lead").roleClaim.kind,"unspecified");
  const sameId=await stage(t,m=>{
    m.evidence.plan.members[0].id="worker-a";
    m.evidence.plan.tasks[1].ownerId="worker-a";
  });
  assert.equal(sameId.report.status,"baseline-review-required");
  const samePreview=build(sameId.report,sameId.request);
  assert.equal(samePreview.inventory.roster.filter(r=>r.identity.value==="worker-a").length,2);
  assert.ok(samePreview.blockers.some(i=>i.code==="same_id_multiple_sources"));
  const duplicate=await stage(t,m=>m.evidence.plan.tasks.push(structuredClone(m.evidence.plan.tasks[0])));
  assert.equal(duplicate.report.status,"blocked");
  assertBlocked(build(duplicate.report,duplicate.request),"verified_clean_staging_required");
  const runtime=await stage(t,m=>m.evidence.plan.tasks[0].runtime={status:"completed"});
  assert.equal(runtime.report.status,"blocked");
  assertBlocked(build(runtime.report,runtime.request),"verified_clean_staging_required");
  const nonFixture=await stage(t,m=>{
    m.source.teamId="nonfixture-legacy-team";m.source.incarnationId="nonfixture-legacy-inc";
    m.evidence.teamId=m.source.teamId;m.evidence.plan.incarnationId=m.source.incarnationId;
  });
  assert.equal(nonFixture.report.status,"baseline-review-required");
  assert.equal(getVerifiedStagedSourceInventory(nonFixture.report),null,"non-synthetic stage does not retain extra inventory");
});
