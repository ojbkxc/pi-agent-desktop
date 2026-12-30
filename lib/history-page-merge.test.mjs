import assert from "node:assert/strict";
import test from "node:test";
import { uniqueHistoryPrefix } from "./history-page-merge.ts";
const page=(entryIds)=>({entryIds,messages:entryIds.map(id=>`body:${id}`)});

test("overlapping history keeps the existing newer rows and pairs only the new prefix",()=>{
 assert.deepEqual(uniqueHistoryPrefix(["100","101","102"],page(["98","99","100","101"])),page(["98","99"]));
 assert.deepEqual(uniqueHistoryPrefix(["98","99","100","101"],page(["98","99","100"])),page([]));
});
test("same text with distinct persisted ids remains distinct",()=>{
 assert.deepEqual(uniqueHistoryPrefix(["c"],{entryIds:["a","b"],messages:["same","same"]}),{entryIds:["a","b"],messages:["same","same"]});
});
test("malformed or interleaved pages cannot corrupt the current view",()=>{
 assert.throws(()=>uniqueHistoryPrefix(["b"],page(["a","b","c"])),/overlap order/);
 assert.throws(()=>uniqueHistoryPrefix([],page(["a","a"])),/identity/);
 assert.throws(()=>uniqueHistoryPrefix([],{entryIds:["a"],messages:[]}),/alignment/);
});
