import assert from "node:assert/strict";
import test from "node:test";
import {createJiti} from "jiti";
const {taskAssignmentHistory}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("./task-assignment-history.ts");
const entry=(id,over={})=>({id,status:"ended",assignee:"original-name",memberId:"current-member",sessionId:"replacement-session",
  startedAt:null,lastActivityAt:"2024-01-01T00:00:00.000Z",outcome:"failed",result:"original result",...over});
const ticket=(source,assignments)=>({id:"t",source,assignments});
test("reviews exact runtime attempts newest first without current roster/session correlation",()=>{
  const result=taskAssignmentHistory(ticket("merged",[
    entry("first",{evidenceOrigin:"runtime",outcome:"cancelled",result:"old result"}),
    entry("second",{evidenceOrigin:"runtime",outcome:"completed",result:"new result"}),
  ]));
  assert.equal(result.invalid,0);
  assert.deepEqual(result.rows.map(r=>[r.id,r.assignee,r.outcome,r.result]),[
    ["second","original-name","completed","new result"],["first","original-name","cancelled","old result"]]);
  assert.doesNotMatch(JSON.stringify(result),/replacement-session|current-member/);
});
test("planning and ambiguous legacy merged rows never manufacture runtime outcome or result",()=>{
  for(const [source,origin,expected] of [["merged","plan","plan"],["merged",undefined,"unverified"],["plan","runtime","unverified"],["runtime","plan","unverified"]]){
    const row=taskAssignmentHistory(ticket(source,[entry("a",{evidenceOrigin:origin})])).rows[0];
    assert.equal(row.origin,expected);assert.equal(row.outcome,null);assert.equal(row.result,null);assert.equal(row.activityAt,null);
  }
  const oldRuntime=taskAssignmentHistory(ticket("runtime",[entry("a")])).rows[0];
  assert.equal(oldRuntime.origin,"runtime");assert.equal(oldRuntime.result,"original result");
});
test("duplicate or invalid identities are excluded and contradictory runtime status/outcome is labelled",()=>{
  const report=taskAssignmentHistory(ticket("runtime",[entry("same"),entry("same"),entry("bad",{status:"fiction"}),entry("ok",{status:"pending",outcome:"completed"})]));
  assert.equal(report.invalid,3);assert.equal(report.rows.length,1);assert.equal(report.rows[0].inconsistent,true);
  const row=taskAssignmentHistory(ticket("runtime",[entry("malformed",{result:{secret:"unsafe"}})])).rows[0];
  assert.equal(row.inconsistent,true);assert.equal(row.result,null);
});
