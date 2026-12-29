// Opt-in actual Rust OS process parity. No SDK reader, HOME/session paths,
// user data, network, or executable selection from untrusted request fields.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {readFile} from "node:fs/promises";
import {resolve,join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {createJiti} from "jiti";

const {asSessionHistoryEntries,buildSessionContext,sliceActiveBranch,getSessionSettings}=await createJiti(import.meta.url).import("./session-history-projection.ts");
const fixture=JSON.parse(await readFile(new URL("../tests/fixtures/session-history-rust-v1.json",import.meta.url),"utf8"));
const target=process.env.CARGO_TARGET_DIR
  ? resolve(process.env.CARGO_TARGET_DIR)
  : fileURLToPath(new URL("../src-tauri/crates/session-history/target",import.meta.url));
const binary=join(target,"debug",process.platform==="win32"?"session-history.exe":"session-history");
const active=process.env.PI_RUST_SESSION_HISTORY_TEST==="1";
const real={skip:!active&&"explicit compiled Rust history ABI test required"};
function request(selection={kind:"leaf",leafId:"main-leaf"},extra={}){
  return {schemaVersion:1,kind:"session-history-page",requestId:"synthetic-parity",sessionId:fixture.sessionId,
    entries:fixture.entries,selection,tail:2,excludeLeaf:false,wholeTurns:false,expectedSnapshotSha256:null,...extra};
}
function ask(req){
  const input=typeof req==="string"||Buffer.isBuffer(req)?req:JSON.stringify(req);
  const child=spawnSync(binary,["--history-page-v1"],{input,encoding:"utf8",timeout:10000,killSignal:"SIGKILL",maxBuffer:3*1024*1024,windowsHide:true});
  assert.equal(child.error,undefined,child.error?.message);assert.equal(child.status,0);assert.equal(child.signal,null);
  assert.equal(child.stderr,"");
  return JSON.parse(child.stdout);
}
function equalReference(req){
  const result=ask(req);
  assert.equal(result.status,"reply",JSON.stringify(result));assert.equal(result.requestId,req.requestId);
  const {page}=result,history=asSessionHistoryEntries(req.entries);
  const selected=req.selection.kind==="empty"?null:req.selection.kind==="latest"?history.at(-1)?.id??null:req.selection.leafId;
  const raw=selected===null?[]:sliceActiveBranch(history,selected,req.tail,req.excludeLeaf,req.wholeTurns);
  const reference=buildSessionContext(history,selected,{tail:req.tail,excludeLeaf:req.excludeLeaf,wholeTurns:req.wholeTurns});
  assert.deepEqual(page.rawEntries,raw);
  assert.deepEqual(page.displayEntryIds,reference.entryIds);
  assert.deepEqual({thinkingLevel:page.thinkingLevel,model:page.model},getSessionSettings(history,selected===null?null:selected));
  assert.equal(page.oldestEntryId,reference.oldestEntryId);
  assert.equal(page.selectedLeafId,selected);
  assert.equal(page.hasMore,reference.hasMore);
  assert.equal(page.nextBefore,reference.hasMore?reference.oldestEntryId:null);
  assert.equal(page.executionAuthorized,false);
  assert.match(page.snapshotSha256,/^[0-9a-f]{64}$/);
  return page;
}
test("actual Rust history ABI matches real TS branch projection, settings and opaque entries",real,()=>{
  for(const selection of [{kind:"empty"},{kind:"latest"},...["main-leaf","fork-leaf","answer2","tool","notify","gap","root"].map(leafId=>({kind:"leaf",leafId}))]){
    for(const tail of [1,2,20])for(const wholeTurns of [false,true])equalReference(request(selection,{tail,wholeTurns}));
  }
  const raw=equalReference(request({kind:"leaf",leafId:"answer2"},{tail:30}));
  assert.deepEqual(raw.rawEntries.find(e=>e.id==="extension").payload,fixture.entries.find(e=>e.id==="extension").payload);
  assert.ok(raw.rawEntries.some(e=>e.type==="context_edit"));
  assert.ok(raw.rawEntries.some(e=>e.id==="system"));
  assert.ok(!raw.displayEntryIds.includes("system"));
  assert.ok(!raw.displayEntryIds.includes("extension"));
});
test("actual pinned older pages preserve exact ancestry and refuse changed snapshot or wrong cursor",real,()=>{
  const initial=equalReference(request({kind:"leaf",leafId:"main-leaf"},{tail:1}));
  let page=initial,pages=[page];
  while(page.hasMore){
    page=equalReference(request({kind:"leaf",leafId:page.nextBefore},{tail:1,excludeLeaf:true,expectedSnapshotSha256:initial.snapshotSha256}));
    pages.unshift(page);assert.ok(pages.length<=fixture.entries.length);
  }
  const all=equalReference(request({kind:"leaf",leafId:"main-leaf"},{tail:100}));
  assert.deepEqual(pages.flatMap(p=>p.rawEntries),all.rawEntries);
  const changed=structuredClone(fixture.entries);changed.at(-1).content="synthetic changed inactive branch";
  assert.equal(ask(request({kind:"leaf",leafId:initial.nextBefore},{entries:changed,excludeLeaf:true,expectedSnapshotSha256:initial.snapshotSha256})).code,"snapshot_changed");
  assert.equal(ask(request({kind:"leaf",leafId:initial.nextBefore},{excludeLeaf:true})).code,"invalid_selection");
  assert.equal(ask(request({kind:"leaf",leafId:"unknown"})).code,"leaf_not_found");
});
test("actual Rust raw-window cap and optional whole-turn extension match TS on tool-heavy history",real,()=>{
  const entries=[fixture.entries[0]];
  for(let i=0;i<235;i++)entries.push({type:"future_extension",id:"opaque-"+i,parentId:entries.at(-1).id,timestamp:"synthetic",payload:{idx:i}});
  entries.push({type:"message",id:"end",parentId:entries.at(-1).id,timestamp:"synthetic",message:{role:"assistant",content:"synthetic legacy assistant"}});
  const capped=equalReference(request({kind:"leaf",leafId:"end"},{entries,tail:2}));
  assert.equal(capped.rawEntries.length,200);assert.equal(capped.hasMore,true);
  const whole=equalReference(request({kind:"leaf",leafId:"end"},{entries,tail:2,wholeTurns:true}));
  assert.equal(whole.rawEntries.length,entries.length);assert.equal(whole.hasMore,false);
});
test("actual Rust parser rejects malformed JSON, duplicate/escaped names and inactive branch corruption without output history",real,()=>{
  const invalids=[
    [request({kind:"latest"},{entries:[...fixture.entries,{...fixture.entries[0]}]}),"duplicate_entry"],
    [request({kind:"latest"},{entries:[...fixture.entries,{type:"future",id:"loop",parentId:"loop",timestamp:"synthetic"}]}),"cyclic_history"],
    [request({kind:"latest"},{path:"/not-a-fixture"}),"invalid_wire"],
    [JSON.stringify(request()).replace('"opaque":[','"opaque":null,"\\u006fpaque":['),"invalid_wire"],
    [Buffer.from([255]),"invalid_wire"],
  ];
  for(const [input,code] of invalids){
    const result=ask(input);assert.equal(result.status,"rejected");assert.equal(result.code,code);assert.equal("page"in result,false);
  }
});
