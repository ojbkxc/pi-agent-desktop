import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const { readMemberStartEvidence, holdMemberStarts, confirmMemberStarts } = await createJiti(import.meta.url).import("./member-start-evidence.ts");
test("scoped pending starts survive readback, case variants and other team incarnations",()=>{
  const storage=new Map();
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{getItem:key=>storage.get(key)??null,setItem:(key,v)=>storage.set(key,v)}});
  try{
    assert.deepEqual(readMemberStartEvidence("old"),[]);
    assert.equal(holdMemberStarts("old",["Alice","bob"]),true);
    assert.equal(holdMemberStarts("old",["ALICE"]),false);
    assert.deepEqual(readMemberStartEvidence("old"),["alice","bob"]);
    assert.equal(holdMemberStarts("replacement",["Alice"]),true);
    confirmMemberStarts("old",["Bob"]);
    assert.deepEqual(readMemberStartEvidence("old"),["alice"]);
    assert.deepEqual(readMemberStartEvidence("replacement"),["alice"]);
    storage.set("pi-team-member-start-v1:old","{corrupt");
    assert.equal(readMemberStartEvidence("old"),null);
    assert.equal(holdMemberStarts("old",["new"]),false);
  }finally{delete globalThis.localStorage;}
});
