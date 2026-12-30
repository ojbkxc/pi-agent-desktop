// Actual pinned Rust process transport; fixed synthetic scope, no provider,
// user record, production route, or fake execution evidence.
import assert from "node:assert/strict";
import test from "node:test";
import {spawn,spawnSync} from "node:child_process";
import {readFile,writeFile,readdir,realpath,lstat,rename,copyFile,unlink,rmdir} from "node:fs/promises";
import {constants} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url);
const {openSyntheticSessionRuntime,syntheticRunScope,isSyntheticRunProjection,syntheticRunLifecycleEvidence,SyntheticRunTransportError}=await jiti.import("./session-runtime-native.ts");
const {readAgentRunActivity}=await jiti.import("./agent-run-state.ts");
const active=process.platform==="linux"&&process.env.PI_RUST_SESSION_RUNTIME_TRANSPORT_TEST==="1";
const real={skip:!active&&"explicit pinned Rust transport test required"};
const scope=syntheticRunScope();
const binary=fileURLToPath(new URL("../src-tauri/crates/session-runtime/target/debug/session-runtime",import.meta.url));
const stamp=binary+".sha256";
function env(t,key,value){
  const old=process.env[key];
  if(value===undefined)delete process.env[key];else process.env[key]=value;
  t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
}
function enable(t){env(t,"NODE_ENV","test");env(t,"PI_INDEPENDENT_SESSION_RUNTIME_BRIDGE","1");}
const denied=code=>e=>e instanceof SyntheticRunTransportError&&e.code===code&&e.outcome==="not-attempted";
const envelope=(revision,requestId,command,runId="fixture-run-one",attemptId="fixture-attempt-one")=>({
  schemaVersion:1,scope,requestId:"fixture-"+requestId,expectedRevision:revision,runId,attemptId,command,
});
const admit={kind:"admit",inputSha256:"a".repeat(64)};
test("synthetic transport explicit opt-in and production gate",async t=>{
  env(t,"NODE_ENV","production");env(t,"PI_INDEPENDENT_SESSION_RUNTIME_BRIDGE","1");
  await assert.rejects(openSyntheticSessionRuntime(),denied("disabled"));
  process.env.NODE_ENV="test";delete process.env.PI_INDEPENDENT_SESSION_RUNTIME_BRIDGE;
  await assert.rejects(openSyntheticSessionRuntime(),denied("disabled"));
});
test("actual incremental Rust journal transport, CAS, cancel versus settlement, exact reopen and duplicate",real,async t=>{
  enable(t);env(t,"PI_SESSION_RUNTIME_PATH","/not-a-fixture");env(t,"CARGO_TARGET_DIR","/not-a-fixture");
  const transport=await openSyntheticSessionRuntime();t.after(()=>transport.dispose());
  assert.equal(transport.phase,"fresh");
  const opening=transport.open();await assert.rejects(transport.open(),denied("busy"));
  const initial=await opening;assert.equal(initial.revision,0);
  assert.equal(isSyntheticRunProjection(initial),true);assert.equal(isSyntheticRunProjection(structuredClone(initial)),false);
  const first=envelope(0,"admit",admit);
  assert.deepEqual(await transport.apply(envelope(1,"stale",admit)),{status:"rejected",code:"revision_conflict"});
  const added=await transport.apply(first);
  assert.equal(added.status,"applied");assert.equal(added.revision,1);
  const admitted=syntheticRunLifecycleEvidence(added.projection);
  assert.equal(admitted.admittedRunPresent,true);assert.equal(admitted.observedHostStart,false);
  assert.equal(admitted.sdkBusy,null);assert.equal(admitted.sdkRunActive,null);assert.equal(admitted.sdkStreaming,null);
  // Existing SDK vocab distinguishes loaded wrapper from real activity.
  // Synthetic durable admission must not fabricate either real condition.
  const idleWrapper=readAgentRunActivity({running:true,state:{isRunning:false,isAgentRunActive:false}});
  const streamingWrapper=readAgentRunActivity({running:true,state:{isRunning:true,isAgentRunActive:true,isStreaming:true}});
  assert.equal(idleWrapper.busy,false);assert.equal(streamingWrapper.runActive,true);assert.equal(streamingWrapper.streaming,true);
  assert.equal(admitted.sdkWrapperLoaded,null);
  assert.equal(await transport.apply(first).then(r=>r.status),"duplicate");
  assert.deepEqual(await transport.apply({...first,expectedRevision:1}),{status:"rejected",code:"request_conflict"});
  await assert.rejects(transport.apply({...first,path:"/not-a-fixture"}),denied("invalid_command"));
  const cancel=await transport.apply(envelope(1,"cancel",{kind:"request_cancel"}));
  assert.equal(cancel.projection.active.phase,"cancel_requested");
  assert.equal(cancel.projection.active.settlement,null);
  const late=await transport.apply(envelope(2,"late-start",{kind:"observe_host_started",evidenceId:"fixture-start"}));
  assert.equal(late.projection.active.hostStarted,true);assert.equal(late.projection.active.phase,"cancel_requested");
  assert.equal(syntheticRunLifecycleEvidence(late.projection).sdkStreaming,null);
  const uncertain=await transport.apply(envelope(3,"unknown",{kind:"observe_unknown",evidenceId:"fixture-unknown"}));
  assert.equal(syntheticRunLifecycleEvidence(uncertain.projection).outcomeUncertain,true);
  assert.deepEqual(await transport.apply(envelope(4,"early",admit,"fixture-run-two","fixture-attempt-two")),{status:"rejected",code:"active_run"});
  const stopped=await transport.stop();assert.deepEqual(stopped,uncertain.projection);
  assert.equal(transport.phase,"stopped");assert.deepEqual(await transport.inspect(),stopped);
  assert.deepEqual(await transport.resume(3,stopped.headSha256),{status:"rejected",code:"revision_conflict"});
  assert.equal(transport.phase,"stopped");assert.deepEqual(await transport.resume(4,stopped.headSha256),stopped);
  assert.deepEqual(await transport.apply(envelope(4,"bad-settle",{kind:"settle",outcome:"completed",evidenceId:"fixture-terminal"})),{status:"rejected",code:"invalid_transition"});
  const terminal=envelope(4,"reconcile",{kind:"reconcile",outcome:"completed",evidenceId:"fixture-reconciled"});
  const settled=await transport.apply(terminal);assert.equal(settled.revision,5);
  assert.equal(settled.projection.active,null);assert.equal(settled.projection.lastSettled.settlement,"completed");
  assert.equal(settled.projection.lastSettled.cancelRequested,true);
  assert.equal((await transport.apply(terminal)).status,"duplicate");
  const next=await transport.apply(envelope(5,"admit-two",admit,"fixture-run-two","fixture-attempt-two"));
  assert.equal(next.revision,6);
  assert.deepEqual(await transport.apply(envelope(6,"late-old",{kind:"request_cancel"})),{status:"rejected",code:"attempt_mismatch"});
  const final=await transport.apply(envelope(6,"not-started",{kind:"settle",outcome:"not_started",evidenceId:"fixture-not-started"},"fixture-run-two","fixture-attempt-two"));
  assert.equal(final.projection.revision,7);assert.equal(final.projection.active,null);
  assert.equal(final.projection.lastSettled.settlement,"not_started");
  assert.equal(final.projection.executionAuthorized,false);
  assert.ok(Object.isFrozen(final.projection.lastSettled));
  const last=await transport.stop();await transport.resume(last.revision,last.headSha256);
  assert.deepEqual(await transport.inspect(),final.projection);
  assert.deepEqual(await transport.shutdown(),{reaped:true,temporaryStoreRemoved:true});
  assert.deepEqual(await transport.dispose(),{reaped:true,temporaryStoreRemoved:true});
});
test("fixed binary digest stamp denial before child launch",real,async t=>{
  enable(t);const original=await readFile(stamp);
  try{await writeFile(stamp,"0".repeat(64)+"\n");await assert.rejects(openSyntheticSessionRuntime(),denied("artifact_unavailable"));}
  finally{await writeFile(stamp,original);}
});
function rawProcess(t){
  // Test-only fixed compiled artifact, not production executable selection.
  const child=spawn(binary,["--synthetic-run-transport"],{stdio:["pipe","pipe","pipe"]});
  let stdout="",pending=null,done=null;
  const exit=new Promise(resolve=>{child.once("close",(code,signal)=>{done={code,signal};resolve(done);});});
  child.stdout.on("data",b=>{stdout+=b.toString("utf8");if(stdout.length>16385){pending?.reject(Error("output bound"));child.kill("SIGKILL");}
    const n=stdout.indexOf("\n");if(n>=0&&pending){const line=stdout.slice(0,n);stdout=stdout.slice(n+1);const p=pending;pending=null;clearTimeout(p.timer);p.resolve(JSON.parse(line));}});
  child.stderr.resume();child.stdin.on("error",()=>{});
  t.after(async()=>{
    if(!done)child.kill("SIGKILL");
    let timer;try{
      const reaped=await Promise.race([exit,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);
      assert.ok(reaped,"raw test child was not reaped");
    }finally{clearTimeout(timer);}
  });
  const ask=raw=>new Promise((resolve,reject)=>{
    assert.equal(pending,null);const timer=setTimeout(()=>{pending=null;child.kill("SIGKILL");reject(Error("raw frame timed out"));},10000);
    pending={resolve,reject,timer};child.stdin.write(raw+"\n");
  });
  return {ask,exit,child};
}
test("actual Rust frame parser rejects wrong scope, unknown extra command, duplicate transport ID and continues only valid request",real,async t=>{
  const {ask,exit}=rawProcess(t);
  const frame=(id,command,scopeOverride=scope)=>JSON.stringify({schemaVersion:1,requestId:"fixture-"+id,scope:scopeOverride,command});
  const wrong=await ask(frame("wrong",{kind:"open"},{...scope,sessionId:"foreign"}));
  assert.equal(wrong.code,"wrong_scope");assert.equal(wrong.phase,"fresh");
  const extra=await ask(frame("extra",{kind:"open",path:"/not-a-fixture"}));assert.equal(extra.code,"invalid_wire");
  const dupKey=await ask(frame("duplicate-key",{kind:"open"}).replace('"schemaVersion":1','"schemaVersion":1,"schemaVersion":1'));assert.equal(dupKey.code,"invalid_wire");
  assert.equal((await ask(frame("open",{kind:"open"}))).phase,"open");
  const repeat=await ask(frame("open",{kind:"apply",envelope:envelope(0,"raw",admit)}));
  assert.equal(repeat.code,"duplicate_transport_id");
  const foreign=await ask(frame("bad-envelope",{kind:"apply",envelope:{...envelope(0,"raw",admit),runId:"real-user"}}));
  assert.equal(foreign.code,"wrong_scope");
  // A normal run client may not assert native provider proof, even with
  // syntactically valid source fields. Only the private HTTP runner owns it.
  const forged=await ask(frame("forged-provider",{kind:"apply",envelope:envelope(0,"forged-provider",{kind:"observe_provider_step",evidence:{schemaVersion:1,evidenceId:"fixture-forged",requestSha256:"a".repeat(64),receiptSha256:"b".repeat(64),eventCount:1,disposition:{kind:"finished",reason:"stop"}}})}));
  assert.equal(forged.status,"rejected");assert.equal(forged.code,"wrong_scope");
  assert.equal((await ask(frame("inspect",{kind:"inspect"}))).data.projection.revision,0);
  const closed=await ask(frame("shutdown",{kind:"shutdown"}));assert.equal(closed.data.temporaryStoreRemoved,true);
  assert.deepEqual(await exit,{code:0,signal:null});
});

test("actual child EOF and oversized frame are terminal failure, not a successful shutdown",real,()=>{
  const raw=(command)=>JSON.stringify({schemaVersion:1,requestId:"fixture-open",scope,command})+"\n";
  const invoke=input=>spawnSync(binary,["--synthetic-run-transport"],{input,encoding:"utf8",timeout:10000,killSignal:"SIGKILL",maxBuffer:64*1024});
  const eof=invoke(raw({kind:"open"}));
  assert.equal(eof.status,1);assert.equal(eof.signal,null);assert.equal(eof.stderr,"");
  const frames=eof.stdout.trim().split("\n").map(line=>JSON.parse(line));
  assert.equal(frames.length,2);assert.equal(frames[0].phase,"open");assert.equal(frames[0].status,"reply");
  assert.equal(frames[1].phase,"closed");assert.equal(frames[1].status,"rejected");assert.equal(frames[1].code,"eof_before_shutdown");
  assert.equal(frames[1].data,null);
  const oversized=invoke("x".repeat(8193)+"\n");
  assert.equal(oversized.status,1);assert.equal(oversized.signal,null);
  const denied=JSON.parse(oversized.stdout);
  assert.equal(denied.status,"rejected");assert.equal(denied.code,"frame_too_large");assert.equal(denied.phase,"closed");assert.equal(denied.data,null);
});

test("actual stopped Rust child refuses exact-byte replacement inode and never deletes it",real,async t=>{
 const {ask,exit,child}=rawProcess(t);
 const frame=(id,command)=>JSON.stringify({schemaVersion:1,requestId:"fixture-"+id,scope,command});
 let root,rootIdentity,path,parked,original,replacement;
 const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
 try{
  const open=await ask(frame("pin-open",{kind:"open"}));assert.equal(open.phase,"open");
  const admitted=await ask(frame("pin-admit",{kind:"apply",envelope:envelope(0,"pin-admitted",admit)}));assert.equal(admitted.status,"reply");
  const stopped=await ask(frame("pin-stop",{kind:"stop"}));assert.equal(stopped.phase,"stopped");const projection=stopped.data.projection;
  // Identify only this live test child's generated private scratch. No
  // command/endpoint exposes client-selected paths. Verify owner/inode first.
  assert.ok(Number.isInteger(child.pid)&&child.pid>0);
  const tmp=await realpath("/tmp"),pattern=new RegExp("^pi-session-runtime-fixture-"+child.pid+"-[0-9]+-[0-9]+$");
  const names=(await readdir(tmp)).filter(n=>pattern.test(n));assert.equal(names.length,1);
  root=join(tmp,names[0]);rootIdentity=await lstat(root,{bigint:true});
  assert.equal(await realpath(root),root);assert.ok(rootIdentity.isDirectory());assert.equal(rootIdentity.uid,BigInt(process.getuid()));assert.equal(rootIdentity.mode&0o777n,0o700n);
  assert.deepEqual(await readdir(root),["runs.sqlite"]);
  path=join(root,"runs.sqlite");parked=join(root,"runs.sqlite.fixture-original");
  original=await lstat(path,{bigint:true});assert.ok(original.isFile());assert.equal(original.uid,rootIdentity.uid);assert.equal(original.nlink,1n);
  await rename(path,parked);await copyFile(parked,path,constants.COPYFILE_EXCL);
  replacement=await lstat(path,{bigint:true});assert.ok(replacement.isFile()&&!same(replacement,original));
  assert.deepEqual(await readFile(path),await readFile(parked));
  const inspect=await ask(frame("pin-inspect",{kind:"inspect"}));assert.equal(inspect.status,"unknown");assert.equal(inspect.code,"outcome_unknown");assert.equal(inspect.phase,"faulted");assert.equal(inspect.data,null);
  const resume=await ask(frame("pin-resume",{kind:"resume",revision:projection.revision,headSha256:projection.headSha256}));assert.equal(resume.status,"unknown");assert.equal(resume.code,"outcome_unknown");assert.equal(resume.data,null);
  const retry=await ask(frame("pin-retry",{kind:"apply",envelope:envelope(1,"pin-retry",{kind:"request_cancel"})}));assert.equal(retry.status,"rejected");assert.equal(retry.code,"invalid_transition");
  const shutdown=await ask(frame("pin-shutdown",{kind:"shutdown"}));assert.equal(shutdown.status,"unknown");assert.equal(shutdown.code,"cleanup_failed");assert.equal(shutdown.phase,"faulted");assert.equal(shutdown.data,null);assert.deepEqual(await exit,{code:1,signal:null});
  assert.ok(same(await lstat(path,{bigint:true}),replacement));assert.ok(same(await lstat(parked,{bigint:true}),original));
 } finally {
  // Never delete while child alive; only these test-created/verified inodes.
  if(child.exitCode===null&&child.signalCode===null)try{child.kill("SIGKILL");}catch{}
  let timer;try{assert.ok(await Promise.race([exit,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]));}finally{clearTimeout(timer);}
  if(root&&rootIdentity&&original&&replacement){
   assert.ok(same(await lstat(root,{bigint:true}),rootIdentity));
   assert.deepEqual((await readdir(root)).sort(),["runs.sqlite","runs.sqlite.fixture-original"]);
   assert.ok(same(await lstat(path,{bigint:true}),replacement));assert.ok(same(await lstat(parked,{bigint:true}),original));
   await unlink(path);await unlink(parked);await rmdir(root);
  }
 }
});
