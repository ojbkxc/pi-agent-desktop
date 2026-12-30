// Opt-in actual Rust SQLite-backed process. Independent wire digest parity
// only, not a second TS scheduler/worker, and no user data or provider calls.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {resolve,join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
const fixture=JSON.parse(await readFile(new URL("../tests/fixtures/session-runtime-lifecycle-v1.json",import.meta.url),"utf8"));
const target=process.env.CARGO_TARGET_DIR?resolve(process.env.CARGO_TARGET_DIR):fileURLToPath(new URL("../src-tauri/crates/session-runtime/target",import.meta.url));
const binary=join(target,"debug",process.platform==="win32"?"session-runtime.exe":"session-runtime");
const real={skip:process.env.PI_RUST_SESSION_RUNTIME_TEST!=="1"&&"explicit actual synthetic persisted run binary required"};
function run(args){
  const result=spawnSync(binary,args,{encoding:"utf8",timeout:10000,killSignal:"SIGKILL",maxBuffer:64*1024,windowsHide:true});
  assert.equal(result.error,undefined,result.error?.message);
  assert.equal(result.signal,null);
  assert.equal(result.stderr,"");
  return result;
}
test("actual Rust run journal rehearsal matches independent event chain and frozen scope",real,()=>{
  const result=run(["--synthetic-run-lifecycle"]);
  const actual=JSON.parse(result.stdout);
  if(process.platform==="win32"){
    assert.equal(result.status,1);assert.deepEqual(actual,{status:"rejected",code:"store_unavailable"});return;
  }
  assert.equal(result.status,0);
  let head=createHash("sha256").update("pi-independent-run-genesis-v1\0").update(JSON.stringify(fixture.projection.scope)).digest("hex");
  for(const [i,event] of fixture.events.entries()){
    assert.equal(event.revision,i+1);assert.equal(event.envelope.expectedRevision,i);
    assert.deepEqual(event.envelope.scope,fixture.projection.scope);
    head=createHash("sha256").update("pi-independent-run-event-v1\0").update(head).update(JSON.stringify(event)).digest("hex");
  }
  assert.equal(head,fixture.projection.headSha256);
  assert.deepEqual(actual,{status:"verified",projection:fixture.projection,temporaryStoreRemoved:true,executionAuthorized:false});
});
test("actual fixed rehearsal rejects arbitrary path or command flags",real,()=>{
  for(const args of [[],["--synthetic-run-lifecycle","/not-a-fixture"],["--session","foreign"]]){
    const result=run(args);assert.equal(result.status,2);assert.equal(result.stdout,"");
  }
});
