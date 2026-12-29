import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
const {assessSyntheticV2Ingress,verifySyntheticV2CandidateJson}=await createJiti(import.meta.url).import("./baseline-v2-ingress.ts");
const fixture=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-plan-ingress.json",import.meta.url),"utf8"));
const hash=raw=>createHash("sha256").update(raw).digest("hex");
function changed(mutate){
  const input=JSON.parse(fixture.inputJson);mutate(input);
  const raw=JSON.stringify(input);
  return {raw,expected:{...fixture.expected,inputSha256:hash(raw)}};
}
async function blocked(raw,expected,code){
  const report=await assessSyntheticV2Ingress(raw,expected);
  assert.deepEqual(report,{schemaVersion:2,kind:"synthetic-v2-plan-candidate",status:"blocked",blockers:[code],
    requiresUserConfirmation:true,importAuthorized:false,executionAuthorized:false});
  assert.equal("plan" in report,false);
}
test("strict synthetic ingress exact shared candidate bytes, opaque Unicode ID mapping, complete dependencies and pending-only provenance",async()=>{
  const report=await assessSyntheticV2Ingress(fixture.inputJson,fixture.expected);
  assert.equal(report.status,"draft-for-review");
  assert.equal(JSON.stringify(report),fixture.candidateJson);
  assert.equal(hash(JSON.stringify(report.plan)),report.planSha256);
  assert.equal(report.target.initialRevision,0);
  assert.equal(report.taskMappings.length,4);
  assert.equal(report.taskMappings.filter(t=>t.legacyStatus==="completed").length,1);
  assert.equal(report.differences.length,1);
  assert.ok(report.taskMappings.every(t=>t.draftState==="pending"));
  assert.equal(report.importAuthorized,false);assert.equal(report.executionAuthorized,false);
  assert.ok(report.memberMappings.findIndex(m=>m.sourceMemberId==="legacy member 🧪")<report.memberMappings.findIndex(m=>m.sourceMemberId==="legacy member \uE000"));
  assert.equal(await verifySyntheticV2CandidateJson(fixture.inputJson,fixture.expected,fixture.candidateJson),true);
  for(const mutate of [
    r=>r.plan.tasks[0].dependencyIds.push(r.plan.tasks[1].taskId),
    r=>r.planSha256="0".repeat(64),r=>r.taskMappings[0].draftState="accepted",
    r=>r.importAuthorized=true,r=>r.executionAuthorized=true,r=>r.blockers=[],
  ]){
    const candidate=JSON.parse(fixture.candidateJson);mutate(candidate);
    assert.equal(await verifySyntheticV2CandidateJson(fixture.inputJson,fixture.expected,JSON.stringify(candidate)),false);
  }
});
test("source input and target scope must match independent pins, reordered source metadata has deterministic plan digest",async()=>{
  const swapped=changed(i=>{i.roster.reverse();i.tasks.reverse();for(const task of i.tasks)task.dependencySourceTaskIds.reverse();});
  const first=await assessSyntheticV2Ingress(fixture.inputJson,fixture.expected);
  const other=await assessSyntheticV2Ingress(swapped.raw,swapped.expected);
  assert.equal(other.status,"draft-for-review");
  assert.equal(other.planSha256,first.planSha256);
  assert.deepEqual(other.plan,first.plan);
  assert.notEqual(other.inputSha256,first.inputSha256);
  await blocked(swapped.raw,fixture.expected,"scope_mismatch");
  const changedSource=changed(i=>i.source.incarnationId="fixture-ingress-dag:legacy-inc:other");
  await blocked(changedSource.raw,changedSource.expected,"scope_mismatch");
  const changedTarget=changed(i=>i.target.incarnationId="fixture-ingress-dag:v2-inc:other");
  await blocked(changedTarget.raw,changedTarget.expected,"scope_mismatch");
  await blocked(fixture.inputJson,{...fixture.expected,inputSha256:"0".repeat(64)},"scope_mismatch");
  const wrong=changed(i=>i.target.incarnationId="real-team-incarnation");
  wrong.expected.target=JSON.parse(wrong.raw).target;
  await blocked(wrong.raw,wrong.expected,"scope_mismatch");
});
test("reject duplicates, missing owner/dependencies, cycle, invalid roles, extra runtime evidence and legacy status guesses",async()=>{
  for(const [mutate,code] of [
    [i=>i.roster.push(i.roster[0]),"duplicate_member"],
    [i=>i.tasks.push(i.tasks[0]),"duplicate_task"],
    [i=>i.tasks[0].ownerSourceMemberId="missing-owner","unknown_owner"],
    [i=>i.tasks[0].ownerSourceMemberId="lead legacy","unknown_owner"],
    [i=>i.tasks[0].dependencySourceTaskIds.push("unknown-dependency"),"unknown_dependency"],
    [i=>i.tasks[0].dependencySourceTaskIds.push(i.tasks[0].dependencySourceTaskIds[0]),"duplicate_dependency"],
    [i=>i.tasks[2].dependencySourceTaskIds=["ticket:C"],"dependency_cycle"],
    [i=>i.roster[1].proposedRole="worker","invalid_role_roster"],
    [i=>i.tasks[0].legacyStatus="running","invalid_wire"],
    [i=>i.tasks[0].legacyStatus="unknown","invalid_wire"],
    [i=>i.tasks[0].acceptance="accepted","invalid_wire"],
    [i=>i.runtime={status:"idle"},"invalid_wire"],
    [i=>i.tasks[0].sourceTaskId=" bad","invalid_identity"],
    [i=>i.tasks[0].sourceTaskId="\ud800","invalid_wire"],
    [i=>i.roster=Array.from({length:257},(_,n)=>({sourceMemberId:"member-"+n,proposedRole:"worker"})),"limit_exceeded"],
    [i=>i.tasks=Array.from({length:1025},(_,n)=>({sourceTaskId:"task-"+n,ownerSourceMemberId:"legacy member 🧪",dependencySourceTaskIds:[],legacyStatus:"pending"})),"limit_exceeded"],
    [i=>i.tasks[0].dependencySourceTaskIds=Array(8193).fill("task:A"),"limit_exceeded"],
  ]){
    const {raw,expected}=changed(mutate);await blocked(raw,expected,code);
  }
  const duplicate=fixture.inputJson.replace('"schemaVersion":2','"schemaVersion":2,"schemaVersion":2');
  await blocked(duplicate,{...fixture.expected,inputSha256:hash(duplicate)},"invalid_wire");
  await blocked("x".repeat(2*1024*1024+1),fixture.expected,"limit_exceeded");
  assert.equal(await verifySyntheticV2CandidateJson(fixture.inputJson,{...fixture.expected,inputSha256:"x"},fixture.candidateJson),false);
});
