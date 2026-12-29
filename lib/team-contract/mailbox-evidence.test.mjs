import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";
const { decodeMailboxEvidence } = await createJiti(import.meta.url).import("./mailbox-evidence.ts");
const incarnation = "a".repeat(64);
const row = {reference:"b".repeat(64),recipient:"alice",messageAt:null,state:"wake-unconfirmed",origin:"unbound-mailbox"};
const snapshot = {schemaVersion:1,teamId:"alpha",incarnationId:incarnation,revision:"c".repeat(64),total:1,rows:[row]};
const decode = value => decodeMailboxEvidence(value,"alpha",incarnation);
test("scoped evidence decoder rejects false confirmations, mismatched identity and malformed counts",()=>{
  assert.deepEqual(decode(snapshot),snapshot);
  for(const wrong of [
    {...snapshot,teamId:"beta"}, {...snapshot,incarnationId:"f".repeat(64)},
    {...snapshot,revision:null}, {...snapshot,total:0}, {...snapshot,total:101},
    {...snapshot,total:2,rows:[row,row]}, {...snapshot,rows:[{...row,state:"woken"}]},
    {...snapshot,rows:[{...row,origin:"current-worker"}]}, {...snapshot,rows:[{...row,recipient:"../other"}]},
    {...snapshot,rows:[{...row,messageAt:"not-a-time"}]},
  ]) assert.throws(()=>decode(wrong));
});
test("projection never passes through unrecognized confidential fields",()=>{
  assert.deepEqual(decode({...snapshot,leadSessionId:"secret",rows:[{...row,text:"secret",wakeAttemptId:"secret"}]}),snapshot);
});
