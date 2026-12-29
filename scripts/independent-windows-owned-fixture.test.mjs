import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { verifyFixtureExecution, summarizeFixtureFailure, fixtureMarker, fixtureName, fixtureArguments } from "./independent-windows-owned-fixture.mjs";
const summary="test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.11s";
const input={platform:"win32",architecture:"x64",exitCode:0,stdout:`running 1 test\r\n${fixtureMarker}\r\ntest ${fixtureName} ... ok\r\n${summary}\r\n`};
test("Windows real fixture accepts both exact libtest marker placements; rejects skip/empty/failed/unsupported cases",()=>{
  assert.equal(verifyFixtureExecution(input),true);
  assert.equal(verifyFixtureExecution({...input,stdout:`running 1 test\ntest ${fixtureName} ... ${fixtureMarker}\nok\n${summary}\n`}),true);
  for(const patch of [{platform:"linux"},{architecture:"arm64"},{exitCode:1},{stdout:"running 0 tests"},{stdout:input.stdout.replace(fixtureMarker,"skipped")},{stdout:input.stdout+fixtureMarker},{stdout:input.stdout.replace("1 passed","0 passed")}]){
    assert.equal(verifyFixtureExecution({...input,...patch}),false);
  }
});
test("actual Windows fixture CI is separate from refusal and requires real isolated opt-in",()=>{
  const workflow=load(readFileSync(new URL("../.github/workflows/independent-domain.yml",import.meta.url),"utf8"));
  const job=workflow.jobs["windows-owned-fixture"];
  assert.equal(job["runs-on"],"windows-latest");
  assert.equal(job["continue-on-error"],undefined);
  assert.equal(job.steps.find(s=>s.run==="node scripts/independent-windows-owned-fixture.mjs").env.PI_WINDOWS_OWNED_FIXTURE_TEST,"1");
  assert.deepEqual(fixtureArguments,["test","--manifest-path","src-tauri/crates/team-store/Cargo.toml","--locked","--offline","--test","windows_owned_fixture","--","--ignored","--exact",fixtureName,"--nocapture"]);
  assert.ok(workflow.jobs["windows-v2-refusal"]&&workflow.jobs["windows-v2-refusal-readback"]);
  assert.equal(job.steps.find(s=>s.uses?.startsWith("actions/upload-artifact@")).with["if-no-files-found"],"error");
});

test("Windows failure diagnostics classify exact compile/test stage without exposing output or private paths",()=>{
  const compiled=summarizeFixtureFailure({status:101,stderr:"error[E0601]: C:\\private\\token-DO-NOT-PRINT\\owned-team-v2-session-rehearsal.rs:17:4 could not compile"});
  assert.deepEqual(compiled,{failureKind:"compile-failed",testStarted:false,testFailed:false,rustErrorCodes:["E0601"],knownSourcePositions:[{file:"owned-team-v2-session-rehearsal.rs",line:17,column:4}]});
  const failed=summarizeFixtureFailure({status:101,stdout:"running 1 test\r\nthread 'fixture' panicked at tests\\windows_owned_fixture.rs:350:5: sensitive fake-token-DO-NOT-PRINT\r\ntest result: FAILED. 0 passed; 1 failed"});
  assert.deepEqual(failed,{failureKind:"fixture-failed",testStarted:true,testFailed:true,rustErrorCodes:[],knownSourcePositions:[{file:"windows_owned_fixture.rs",line:350,column:5}]});
  for(const result of [compiled,failed])assert.doesNotMatch(JSON.stringify(result),/private|DO-NOT-PRINT|panicked/);
  assert.equal(summarizeFixtureFailure({status:101}).failureKind,"unclassified");
});
