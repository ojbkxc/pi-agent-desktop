import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { verifyFixtureExecution, fixtureMarker, fixtureName, fixtureArguments } from "./independent-windows-owned-fixture.mjs";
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
