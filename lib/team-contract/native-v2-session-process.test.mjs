import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile, rename, symlink, unlink } from "node:fs/promises";
import { createJiti } from "jiti";

const { openSyntheticNativeV2Session, NativeV2SessionError, isNativeV2SessionProjection } =
  await createJiti(import.meta.url).import("./native-v2-session-process.ts");
const active = process.platform === "linux" && process.env.PI_INDEPENDENT_V2_SESSION_BRIDGE_TEST === "1";
const real = { skip: !active && "explicit real Rust development artifact test required" };
const binary = new URL("../../src-tauri/crates/team-store/target/debug/owned-team-v2-session-rehearsal", import.meta.url);
const stamp = new URL(binary.href + ".sha256");
function env(t, key, value) {
  const old = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}
function enable(t) {
  env(t, "NODE_ENV", "test");
  env(t, "PI_INDEPENDENT_V2_SESSION_BRIDGE", "1");
}
function denied(code) {
  return error => error instanceof NativeV2SessionError && error.code === code && error.outcome === "not-attempted";
}
test("explicit dev/test opt-in and production/native platform gate are fail closed", async t => {
  env(t, "NODE_ENV", "production");
  env(t, "PI_INDEPENDENT_V2_SESSION_BRIDGE", "1");
  await assert.rejects(openSyntheticNativeV2Session(), denied("disabled"));
  process.env.NODE_ENV = "test";
  delete process.env.PI_INDEPENDENT_V2_SESSION_BRIDGE;
  await assert.rejects(openSyntheticNativeV2Session(), denied("disabled"));
});

test("actual Node→pinned Rust artifact lifecycle, independent event head, CAS/restart", real, async t => {
  enable(t);
  // These ambient overrides must never select the executable, profile or child environment.
  env(t, "CARGO_TARGET_DIR", "/does-not-exist");
  env(t, "PI_INDEPENDENT_V2_SESSION_BINARY", "/does-not-exist");
  const actor = await openSyntheticNativeV2Session();
  t.after(() => actor.dispose());
  assert.match(actor.binarySha256, /^[0-9a-f]{64}$/u);
  assert.equal(actor.phase, "fresh");
  const pending = actor.prepare();
  await assert.rejects(actor.prepare(), denied("busy"));
  const prepared = await pending;
  assert.equal(actor.phase, "prepared");
  assert.equal(prepared.executionAuthorized, false);
  assert.equal(prepared.productionApprovalAuthorized, false);
  assert.equal(prepared.importAuthorized, false);

  const initial = await actor.commit(prepared.preparationSha256);
  assert.equal(actor.phase, "running");
  assert.equal(initial.provenance, "native-rust-synthetic-session");
  assert.equal(initial.receipt.revision, 0);
  assert.equal(initial.receipt.events.length, 0);
  assert.equal(initial.receipt.executionAuthorized, false);
  assert.ok(isNativeV2SessionProjection(initial));
  assert.equal(isNativeV2SessionProjection(structuredClone(initial)), false);
  assert.ok(Object.isFrozen(initial.receipt.taskStates[0]));
  await assert.rejects(actor.apply("arbitrary", 0), denied("invalid_command"));
  await assert.rejects(actor.apply("admit_t1", -1), denied("invalid_command"));

  const stale = await actor.apply("admit_t1", 1);
  assert.equal(stale.status, "rejected");
  assert.equal(stale.error, "revision_conflict");
  assert.equal(stale.projection.receipt.revision, 0);
  const admitted = await actor.apply("admit_t1", 0);
  assert.equal(admitted.status, "applied");
  assert.equal(admitted.revision, 1);
  assert.equal(admitted.projection.receipt.occupiedSlots, 1);
  assert.equal(admitted.projection.receipt.taskStates[0].state.state, "admitted");
  const duplicate = await actor.apply("admit_t1", 0);
  assert.equal(duplicate.status, "duplicate");
  assert.equal(duplicate.projection.receipt.headSha256, admitted.projection.receipt.headSha256);
  const conflict = await actor.apply("admit_t1", 1);
  assert.equal(conflict.status, "rejected");
  assert.equal(conflict.error, "command_conflict");
  const reported = await actor.apply("report_t1", 1);
  assert.equal(reported.projection.receipt.taskStates[0].state.state, "reported");
  const accepted = await actor.apply("accept_t1", 2);
  assert.equal(accepted.projection.receipt.taskStates[0].state.state, "accepted");
  assert.equal(accepted.projection.receipt.occupiedSlots, 0);
  const dependency = await actor.apply("admit_t4", 3);
  assert.equal(dependency.status, "rejected");
  assert.equal(dependency.error, "dependency_unaccepted");
  const before = await actor.inspect();
  assert.equal(before.receipt.revision, 3);
  assert.equal(before.receipt.events.length, 3);
  assert.equal(before.receipt.headSha256, accepted.projection.receipt.headSha256);
  const stopped = await actor.stop();
  assert.equal(actor.phase, "stopped");
  assert.deepEqual(stopped.receipt, before.receipt);
  await assert.rejects(actor.apply("admit_t4", 3), denied("wrong_state"));
  assert.deepEqual(await actor.resume(2, stopped.receipt.headSha256), { status: "rejected", code: "checkpoint_mismatch" });
  assert.equal(actor.phase, "stopped");
  const restored = await actor.resume(3, stopped.receipt.headSha256);
  assert.deepEqual(restored.receipt, before.receipt);
  assert.equal((await actor.apply("accept_t1", 2)).status, "duplicate");
  const closure = await actor.shutdown();
  assert.deepEqual(closure, { reaped: true, temporaryRootRemoved: true });
  assert.equal(actor.phase, "closed");
  assert.deepEqual(await actor.dispose(), closure);
  assert.equal(actor.phase, "closed");
});

test("actual Rust event pages bind exact snapshot and cursor across restart", real, async t => {
  enable(t);
  const actor=await openSyntheticNativeV2Session();t.after(()=>actor.dispose());
  const prepared=await actor.prepare();
  const initial=await actor.commit(prepared.preparationSha256);
  const plan=initial.receipt.headSha256;
  const cursor=(revision,head,after,afterHead,limit=1)=>({snapshotRevision:revision,snapshotHeadSha256:head,afterRevision:after,afterHeadSha256:afterHead,limit});
  const empty=await actor.readEvents(cursor(0,plan,0,plan));
  assert.equal(empty.status,"ready");
  assert.deepEqual(empty.page.events,[]);
  const admitted=await actor.apply("admit_t1",0);
  const firstHead=admitted.projection.receipt.headSha256;
  const first=await actor.readEvents(cursor(1,firstHead,0,plan));
  assert.equal(first.page.nextHeadSha256,firstHead);
  await actor.apply("report_t1",1);
  assert.deepEqual(await actor.readEvents(cursor(1,firstHead,1,firstHead)),{status:"rejected",code:"snapshot_changed"});
  const accepted=await actor.apply("accept_t1",2);
  const snapshot=accepted.projection.receipt;
  const head=snapshot.headSha256;
  const start=cursor(3,head,0,plan,2);
  const p1=await actor.readEvents(start);
  assert.equal(p1.provenance,"native-rust-synthetic-event-page");
  assert.equal(p1.page.hasMore,true);
  assert.ok(Object.isFrozen(p1.page.events[0]));
  assert.deepEqual(p1.page.events,snapshot.events.slice(0,2));
  const end=cursor(3,head,p1.page.nextRevision,p1.page.nextHeadSha256,2);
  const p2=await actor.readEvents(end);
  assert.equal(p2.page.hasMore,false);
  assert.equal(p2.page.nextHeadSha256,head);
  assert.deepEqual([...p1.page.events,...p2.page.events],snapshot.events);
  assert.deepEqual(await actor.readEvents(cursor(3,head,2,plan)),{status:"rejected",code:"cursor_mismatch"});
  await assert.rejects(actor.readEvents(cursor(3,head,4,head)),denied("invalid_cursor"));
  await assert.rejects(actor.readEvents(cursor(3,head,0,plan,9)),denied("invalid_cursor"));
  await assert.rejects(actor.readEvents(null),denied("invalid_cursor"));
  await assert.rejects(actor.readEvents({...start,path:"/not-a-fixture"}),denied("invalid_cursor"));
  await assert.rejects(actor.readEvents({...start,get limit(){throw Error("must not access getter");}}),denied("invalid_cursor"));
  await actor.stop();
  assert.deepEqual((await actor.readEvents(start)).page,p1.page);
  await actor.resume(3,head);
  assert.deepEqual((await actor.readEvents(end)).page,p2.page);
  assert.deepEqual((await actor.inspect()).receipt,snapshot);
  assert.deepEqual(await actor.shutdown(),{reaped:true,temporaryRootRemoved:true});
});

test("actual confirmation mismatch consumes draft; cancellation and dispose close/reap", real, async t => {
  enable(t);
  const first = await openSyntheticNativeV2Session();
  t.after(() => first.dispose());
  await first.prepare();
  assert.deepEqual(await first.commit("0".repeat(64)), { status: "rejected", code: "confirmation_mismatch" });
  assert.equal(first.phase, "cancelled");
  await assert.rejects(first.prepare(), denied("wrong_state"));
  assert.deepEqual(await first.shutdown(), { reaped: true, temporaryRootRemoved: true });

  const second = await openSyntheticNativeV2Session();
  t.after(() => second.dispose());
  await second.prepare();
  assert.deepEqual(await second.cancel(), { temporaryStoreRemoved: true });
  assert.deepEqual(await second.shutdown(), { reaped: true, temporaryRootRemoved: true });

  const fresh = await openSyntheticNativeV2Session();
  t.after(() => fresh.dispose());
  assert.deepEqual(await fresh.dispose(), { reaped: true, temporaryRootRemoved: true });
  await assert.rejects(fresh.prepare(), denied("wrong_state"));
});

test("fixed dev artifact digest and nofollow stamp reject untrusted replacement before spawn", real, async t => {
  enable(t);
  // Only the explicitly built test artifact stamp is changed and restored.
  // Tests in this file run sequentially; never mutate a live user's artifact.
  const original = await readFile(stamp);
  try {
    await writeFile(stamp, "0".repeat(64) + "\n");
    await assert.rejects(openSyntheticNativeV2Session(), denied("artifact_unavailable"));
  } finally { await writeFile(stamp, original); }

  const backup = new URL(stamp.href + ".test-backup");
  await rename(stamp, backup);
  try {
    await symlink(backup, stamp);
    await assert.rejects(openSyntheticNativeV2Session(), denied("artifact_unavailable"));
  } finally { await unlink(stamp); await rename(backup, stamp); }
});

test("actual child idle deadline exits and bridge reaps without auto-restart", real, async t => {
  enable(t);
  const actor = await openSyntheticNativeV2Session();
  t.after(() => actor.dispose());
  const prepared = await actor.prepare();
  await actor.commit(prepared.preparationSha256);
  const deadline = Date.now() + 12_000;
  while (actor.phase === "running" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(actor.phase, "faulted");
  await assert.rejects(actor.inspect(), denied("wrong_state"));
  const closure = await actor.dispose();
  assert.deepEqual(closure, { reaped: true, temporaryRootRemoved: true });
});
