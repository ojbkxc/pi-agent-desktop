import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
const { decodeSyntheticPlanV2,decodeSyntheticEnvelopeV2 }=await createJiti(import.meta.url).import("./baseline-v2.ts");
const fixture=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-team-plan-v2.json",import.meta.url),"utf8"));

test("shared explicit synthetic v2 plan and envelopes retain exact roster, edges and actor identities",()=>{
  const plan=decodeSyntheticPlanV2(fixture.plan);
  assert.deepEqual(plan,fixture.plan);
  // The explicit Rust SQLite genesis fixture pins these exact bytes (not a signature).
  assert.equal(createHash("sha256").update(JSON.stringify(plan)).digest("hex"),"e07e8362d4e2f6b1b58d3351c0d03131ad9c6b6a614535a12c9c503e48f3d97e");
  for(const step of fixture.steps) assert.deepEqual(decodeSyntheticEnvelopeV2(plan,step.envelope),step.envelope);
});
test("reject unlisted owner, cross namespace, duplicates, invalid DAG, version and shape",()=>{
  const alter=(fn)=>{const p=structuredClone(fixture.plan);fn(p);return p;};
  for(const [mutate,error] of [
    [p=>p.members.push(p.members[0]),"duplicate_member"],
    [p=>p.tasks[0].ownerId=p.members[0].memberId,"unknown_owner"],
    [p=>p.tasks[0].dependencyIds=["fixture-other:task:a"],"unknown_dependency"],
    [p=>p.tasks[1].dependencyIds.push(p.tasks[1].dependencyIds[0]),"duplicate_dependency"],
    [p=>p.tasks[0].dependencyIds=[p.tasks[1].taskId],"dependency_cycle"],
    [p=>p.tasks.push(p.tasks[0]),"duplicate_task"],
    [p=>p.incarnationId="legacy-inc","invalid_plan"],
    [p=>p.members[0].role="worker","invalid_role_roster"],
    [p=>p.schemaVersion=1,"invalid_plan"],
    [p=>p.tasks[0].accepted=true,"invalid_shape"],
  ]) assert.throws(()=>decodeSyntheticPlanV2(alter(mutate)),new RegExp(error));
  const e=structuredClone(fixture.steps[0].envelope);
  e.incarnationId="fixture-v2-dag:v2-inc:new";
  assert.throws(()=>decodeSyntheticEnvelopeV2(fixture.plan,e),/invalid_envelope/);
});
