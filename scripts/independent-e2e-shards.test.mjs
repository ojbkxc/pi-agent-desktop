import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { assertShardEnvironment,executeShard,loadE2ePlan,parseSerialChain,verifyE2ePartition } from "./independent-e2e-shards.mjs";

const serial=JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8")).scripts["test:e2e"];
const manifest=JSON.parse(readFileSync(new URL("./independent-e2e-shards.json",import.meta.url),"utf8"));
const production=["e2e/chat-scroll-tail.mjs","e2e/title-feedback.mjs","e2e/pdf-page-fragment.mjs","e2e/run.mjs"];
const isolated={PI_AGENT_INDEPENDENT_DEV:"1",NEXT_TELEMETRY_DISABLED:"1",PI_WEB_TELEMETRY:"0",PI_WEB_DISABLE_TUNNEL:"1"};

test("all serial browser scripts are partitioned exactly once; only real production server consumers build Next",()=>{
  const plan=loadE2ePlan(),original=parseSerialChain(serial);
  assert.equal(plan.total,original.length);
  assert.ok(plan.total>=50,"all original R21 browser scripts remain covered");
  assert.deepEqual(plan.shards.map(x=>x.id),["production","fixture-a","fixture-b"]);
  assert.deepEqual(plan.shards[0].scripts,production);
  assert.equal(plan.shards.filter(x=>x.requiresNextBuild).length,1);
  const actual=plan.shards.flatMap(x=>x.scripts);
  assert.deepEqual([...actual].sort(),[...original].sort());
  assert.equal(new Set(actual).size,original.length);
});
test("manifest rejects omitted, duplicate, misplaced, reordered or arbitrary commands and new fixture server use",()=>{
  const verify=(m=manifest,s=serial,readSpec)=>verifyE2ePartition({manifest:m,serial:s,...(readSpec?{readSpec}:{})});
  for(const patch of [
    m=>m.shards[1].scripts.pop(),
    m=>m.shards[1].scripts.push(m.shards[2].scripts.at(-1)),
    m=>m.shards[1].scripts.reverse(),
    m=>m.shards[2].requiresNextBuild=true,
    m=>m.shards[0].scripts=["e2e/../package.mjs"],
    m=>m.shards[2].scripts.unshift("e2e/run.mjs"),
  ]){const m=structuredClone(manifest);patch(m);assert.throws(()=>verify(m));}
  for(const s of [serial+" && node e2e/new-fixture.mjs",serial+" && node e2e/run.mjs",serial+" && echo ok",serial.replace("node e2e/run.mjs","node --inspect e2e/run.mjs")])assert.throws(()=>verify(manifest,s));
  const moved=structuredClone(manifest);
  const first=moved.shards[1].scripts.shift();
  moved.shards[0].scripts.unshift(first);
  assert.throws(()=>verify(moved),/production E2E needs explicit Next server startup|reordered/);
  const fixture=manifest.shards[1].scripts[0];
  assert.throws(()=>verify(manifest,serial,path=>readFileSync(new URL(`../${path}`,import.meta.url),"utf8")+(path===fixture?"\nconst requirements = process.env.E2E_SERVER_MODE;":"")),/server\/build marker/);
});
test("production refuses missing build, dev mode, packaged overrides and wrong edition; fixtures need no build",()=>{
  const [prod,fixture]=loadE2ePlan().shards;
  assert.doesNotThrow(()=>assertShardEnvironment(prod,{...isolated,E2E_SERVER_MODE:"start"},()=>true));
  assert.throws(()=>assertShardEnvironment(prod,{...isolated,E2E_SERVER_MODE:"start"},()=>false));
  assert.throws(()=>assertShardEnvironment(prod,{...isolated,E2E_SERVER_MODE:"dev"},()=>true));
  assert.throws(()=>assertShardEnvironment(prod,{...isolated,E2E_SERVER_MODE:"start",E2E_SERVER_DIR:"elsewhere"},()=>true));
  assert.throws(()=>assertShardEnvironment(prod,{...isolated,E2E_SERVER_MODE:"start",TITLE_FEEDBACK_RESOURCES:"elsewhere"},()=>true));
  assert.throws(()=>assertShardEnvironment(prod,{...isolated,E2E_SERVER_MODE:"start",PI_WEB_DESKTOP_BUILD:"1"},()=>true));
  assert.throws(()=>assertShardEnvironment(prod,{...isolated,E2E_SERVER_MODE:"start",PI_AGENT_INDEPENDENT_DEV:"0"},()=>true));
  assert.doesNotThrow(()=>assertShardEnvironment(fixture,isolated,()=>{throw Error("fixture must not look for Next build");}));
  assert.throws(()=>assertShardEnvironment(fixture,{...isolated,E2E_SERVER_MODE:"start"}));
});
test("runner executes assigned original scripts in order; nonzero, signal or spawn error stop and propagate",()=>{
  const shard=loadE2ePlan().shards[1],calls=[],events=[];
  const run=executeShard({shard,execute:script=>{calls.push(script);return {status:0};},report:s=>events.push(JSON.parse(s))});
  assert.deepEqual(calls,shard.scripts);
  assert.deepEqual(run,{ok:true,passed:shard.scripts.length,total:shard.scripts.length,exitCode:0});
  assert.equal(events.filter(x=>x.status==="passed").length,shard.scripts.length);
  for(const failure of [{status:9},{status:null,signal:"SIGTERM"},{status:null,error:new Error("spawn")}]) {
    let count=0;
    const result=executeShard({shard,execute:()=>++count===2?failure:{status:0},report:()=>{}});
    assert.equal(result.ok,false);assert.equal(result.passed,1);assert.equal(count,2);
    assert.equal(result.failedScript,shard.scripts[1]);assert.equal(result.exitCode,failure.status||1);
  }
});
test("actual aggregate shell gate rejects failure, cancellation, skips and missing/unknown results",{skip:process.platform!=="linux"},()=>{
  const workflow=load(readFileSync(new URL("../.github/workflows/independent-checks.yml",import.meta.url),"utf8"));
  const gate=workflow.jobs.e2e.steps[0].run;
  for(const result of ["success","failure","cancelled","skipped","unknown",""]){
    const proof=spawnSync("bash",["-c",gate],{env:{PATH:process.env.PATH,E2E_SHARDS_RESULT:result},encoding:"utf8"});
    assert.equal(proof.status,result==="success"?0:1);
  }
});
