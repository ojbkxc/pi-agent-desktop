import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import test from "node:test";
import { createJiti } from "jiti";
const {verifySyntheticReplayReceiptV2}=await createJiti(import.meta.url).import("./baseline-v2-receipt.ts");
const fixture=JSON.parse(await readFile(new URL("../../tests/fixtures/synthetic-v2-replay-receipts.json",import.meta.url),"utf8"));
const expected=c=>({plan:fixture.plan,planSha256:fixture.planSha256,revision:c.revision,headSha256:c.headSha256});
const sha=text=>createHash("sha256").update(text).digest("hex");

test("shared exact SQLite receipt bytes and externally pinned heads verify across JS and Rust",async()=>{
  for(const c of fixture.cases){
    const verified=await verifySyntheticReplayReceiptV2(c.receiptJson,expected(c));
    assert.equal(JSON.stringify(verified),c.receiptJson);
    assert.equal(verified.revision,c.revision);
    assert.equal(verified.importAuthorized,false);
    assert.equal(verified.executionAuthorized,false);
  }
  const pending=await verifySyntheticReplayReceiptV2(fixture.cases[1].receiptJson,expected(fixture.cases[1]));
  assert.equal(pending.taskStates[0].state.state,"reported");
  assert.equal(pending.taskStates[1].state.state,"pending");
  assert.equal(pending.occupiedSlots,2);
  const final=await verifySyntheticReplayReceiptV2(fixture.cases[2].receiptJson,expected(fixture.cases[2]));
  assert.equal(final.taskStates[1].state.state,"rejected");
  assert.equal(final.taskStates[2].state.state,"pending");
});
test("wrong scope, unknown version, fabricated acceptance, and ambiguous raw JSON fail closed",async()=>{
  const c=fixture.cases[1];
  for(const [mutate,error] of [
    [r=>r.schemaVersion=3,"invalid_wire"],
    [r=>r.scope.incarnationId="fixture-v2-dag:v2-inc:wrong","scope_mismatch"],
    [r=>r.plan.tasks[1].dependencyIds=[],"scope_mismatch"],
    [r=>r.revision++,"head_mismatch"],
    [r=>r.headSha256="a".repeat(64),"head_mismatch"],
    [r=>r.events.pop(),"invalid_replay"],
    [r=>r.taskStates[0].state={state:"accepted",resultId:r.taskStates[0].state.resultId,reviewerId:"fixture-v2-dag:member:reviewer"},"derived_state_mismatch"],
    [r=>r.occupiedSlots=0,"derived_state_mismatch"],
    [r=>r.executionAuthorized=true,"invalid_wire"],
    [r=>r.events[0].envelope.incarnationId="fixture-v2-dag:v2-inc:wrong","invalid_envelope"],
  ]){
    const r=JSON.parse(c.receiptJson);mutate(r);
    await assert.rejects(verifySyntheticReplayReceiptV2(JSON.stringify(r),expected(c)),new RegExp(error));
  }
  await assert.rejects(verifySyntheticReplayReceiptV2(c.receiptJson.replace('"schemaVersion":2','"schemaVersion":2,"schemaVersion":2'),expected(c)),/invalid_wire/);
  await assert.rejects(verifySyntheticReplayReceiptV2(c.receiptJson,expected(fixture.cases[0])),/head_mismatch/);
});
test("a rehashed, well-formed dependency bypass is invalid even against an explicitly forged test pin",async()=>{
  const receipt=JSON.parse(fixture.cases[1].receiptJson);
  receipt.events[0].envelope.command.taskId="fixture-v2-dag:task:b";
  let head=fixture.planSha256;
  for(const event of receipt.events)head=sha("pi-team-v2-event-chain\0"+head+JSON.stringify(event));
  receipt.headSha256=head;
  await assert.rejects(verifySyntheticReplayReceiptV2(JSON.stringify(receipt),{...expected(fixture.cases[1]),headSha256:head}),/invalid_replay/);
});
