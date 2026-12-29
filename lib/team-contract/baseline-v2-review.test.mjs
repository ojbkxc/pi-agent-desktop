import assert from "node:assert/strict";
import { createHash,generateKeyPairSync,sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
const {assessSyntheticReviewedPlan,verifyReviewedSnapshotJson}=await createJiti(import.meta.url).import("./baseline-v2-review.ts");
const ingress=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-plan-ingress.json",import.meta.url),"utf8"));
const fixture=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-reviewed-plan.json",import.meta.url),"utf8"));
const [approved,rejected,changes]=fixture.cases;
const hash=raw=>createHash("sha256").update(raw).digest("hex");
const assess=(evidence,expected=approved.expectedReview,candidate=ingress.candidateJson)=>assessSyntheticReviewedPlan(
  ingress.inputJson,ingress.expected,candidate,evidence,expected);
const verify=(evidence,expected,snapshot)=>verifyReviewedSnapshotJson(ingress.inputJson,ingress.expected,ingress.candidateJson,evidence,expected,snapshot);
async function blocked(evidence,expected,code,candidate=ingress.candidateJson){
  const result=await assess(evidence,expected,candidate);
  assert.equal(result.status,"blocked");assert.deepEqual(result.blockers,[code]);assert.equal(result.review,null);
  assert.equal("candidate" in result,false); assert.equal(result.humanIdentityAuthenticated,false);
  assert.equal(result.productionApprovalAuthorized,false);assert.equal(result.importAuthorized,false);assert.equal(result.executionAuthorized,false);
}
test("real Ed25519 shared fixed reviewed-draft and signed negative reports are byte-exact",async()=>{
  assert.equal(hash(ingress.candidateJson),fixture.candidateSha256);
  for(const c of fixture.cases){
    const report=await assess(c.evidence,c.expectedReview);
    assert.equal(JSON.stringify(report),c.reportJson);
    assert.equal(report.review.verification,"matched-supplied-synthetic-key");
    assert.equal(report.humanIdentityAuthenticated,false);
    assert.equal(report.productionApprovalAuthorized,false);
    assert.equal(report.importAuthorized,false);assert.equal(report.executionAuthorized,false);
  }
  const result=await assess(approved.evidence);
  assert.equal(result.status,"reviewed-draft");
  assert.ok(result.candidate.taskMappings.every(t=>t.draftState==="pending"));
  assert.equal(result.candidate.target.initialRevision,0);
  assert.equal(result.candidate.differences.length,1);
  assert.ok(Object.isFrozen(result.candidate.plan.tasks[0].dependencyIds));
  assert.ok(Object.isFrozen(result.review.decision));
  assert.throws(()=>{result.productionApprovalAuthorized=true;},TypeError);
  assert.ok(result.blockers.includes("reviewed-synthetic-draft-is-not-production-approval"));
  assert.equal(await verify(approved.evidence,approved.expectedReview,approved.reportJson),true);
  assert.equal(await verify(rejected.evidence,rejected.expectedReview,rejected.reportJson),false);
  assert.equal(await verify(changes.evidence,changes.expectedReview,changes.reportJson),false);
});
test("missing/malformed evidence, stale or contradictory signed decisions and wrong key cannot approve",async()=>{
  await blocked(null,approved.expectedReview,"review_evidence_required");
  await blocked({...approved.evidence,approved:true},approved.expectedReview,"invalid_review_wire");
  await blocked(rejected.evidence,approved.expectedReview,"review_scope_mismatch"); // same reviewer/request/revision, distinct signed bytes
  await blocked(approved.evidence,changes.expectedReview,"review_scope_mismatch"); // old generation
  await blocked(approved.evidence,{...approved.expectedReview,reviewRevision:0},"invalid_review_trust");
  await blocked(approved.evidence,{...approved.expectedReview,reviewerId:ingress.expected.fixtureId+":member:self"},"invalid_review_trust");
  await blocked(approved.evidence,{...approved.expectedReview,publicKeyHex:"0".repeat(64)},"invalid_review_signature");
  const signature=approved.evidence.signatureHex;
  await blocked({...approved.evidence,signatureHex:(signature[0]==="0"?"1":"0")+signature.slice(1)},approved.expectedReview,"invalid_review_signature");
  await blocked(approved.evidence,{...approved.expectedReview,decisionSha256:"0".repeat(64)},"review_scope_mismatch");
  await blocked({...approved.evidence,decisionJson:"x".repeat(8193)},approved.expectedReview,"limit_exceeded");
});
test("signed statement scope/plan/digest and exact schema enforced even if attacker repins modified raw bytes",async()=>{
  for(const [mutate,code] of [
    [d=>d.source.incarnationId="fixture-ingress-dag:legacy-inc:other","review_scope_mismatch"],
    [d=>d.target.incarnationId="fixture-ingress-dag:v2-inc:other","review_scope_mismatch"],
    [d=>d.source.revision++,"review_scope_mismatch"],
    [d=>d.target.initialRevision=1,"review_scope_mismatch"],
    [d=>d.candidateSha256="1".repeat(64),"review_scope_mismatch"],
    [d=>d.inputSha256="2".repeat(64),"review_scope_mismatch"],
    [d=>d.planSha256="3".repeat(64),"review_scope_mismatch"],
    [d=>d.reviewRevision++,"review_scope_mismatch"],
    [d=>d.requestId="fixture-ingress-dag:review-request:other","review_scope_mismatch"],
    [d=>d.evidenceId="fixture-ingress-dag:review-evidence:other","review_scope_mismatch"],
    [d=>d.reviewerId="fixture-ingress-dag:plan-reviewer:other","review_scope_mismatch"],
    [d=>d.kind="production-plan-approval","invalid_review_wire"],
    [d=>d.evidenceKind="human-authenticated","invalid_review_wire"],
    [d=>d.decision="approved","invalid_review_wire"],
    [d=>d.executionAuthorized=true,"invalid_review_wire"],
    [d=>d.decision="reject_draft","invalid_review_signature"],
  ]){
    const value=JSON.parse(approved.evidence.decisionJson);mutate(value);
    const decisionJson=JSON.stringify(value);
    await blocked({...approved.evidence,decisionJson},{...approved.expectedReview,decisionSha256:hash(decisionJson)},code);
  }
  const duplicate=approved.evidence.decisionJson.replace('"schemaVersion":2','"schemaVersion":2,"schemaVersion":2');
  await blocked({...approved.evidence,decisionJson:duplicate},{...approved.expectedReview,decisionSha256:hash(duplicate)},"invalid_review_wire");
});
test("self-signed alternate key is not the supplied authority and snapshot edits cannot become approval",async()=>{
  // This test-only ephemeral attacker key never leaves memory.
  const {publicKey,privateKey}=generateKeyPairSync("ed25519");
  const decisionJson=approved.evidence.decisionJson;
  const signatureHex=sign(null,Buffer.from("pi-team-v2-reviewed-plan-decision\0"+decisionJson),privateKey).toString("hex");
  await blocked({decisionJson,signatureHex},approved.expectedReview,"invalid_review_signature");
  // Even a caller-supplied alternate synthetic key proves no human identity or execution permission.
  const publicKeyHex=publicKey.export({type:"spki",format:"der"}).subarray(12).toString("hex");
  const self=await assess({decisionJson,signatureHex},{...approved.expectedReview,publicKeyHex});
  assert.equal(self.status,"reviewed-draft");assert.equal(self.productionApprovalAuthorized,false);assert.equal(self.humanIdentityAuthenticated,false);
  const candidate=JSON.parse(ingress.candidateJson);candidate.taskMappings[0].draftState="accepted";
  await blocked(approved.evidence,approved.expectedReview,"candidate_invalid",JSON.stringify(candidate));
  for(const mutate of [
    r=>r.status="approved",r=>r.productionApprovalAuthorized=true,r=>r.humanIdentityAuthenticated=true,
    r=>r.importAuthorized=true,r=>r.executionAuthorized=true,r=>r.candidate.plan.tasks[0].dependencyIds.push("other"),
    r=>r.review.decision.decision="reject_draft",r=>r.review.signatureHex="0".repeat(128),r=>r.blockers=[],
  ]){
    const snapshot=JSON.parse(approved.reportJson);mutate(snapshot);
    assert.equal(await verify(approved.evidence,approved.expectedReview,JSON.stringify(snapshot)),false);
  }
});
