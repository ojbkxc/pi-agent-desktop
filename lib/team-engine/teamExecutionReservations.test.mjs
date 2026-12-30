import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {createJiti} from "jiti";

const jiti=createJiti(import.meta.url,{interopDefault:true});
const {withTeamExecutionReservation,drainTeamExecutionReservations,TeamExecutionReservationClosed}=await jiti.import("./teamExecutionReservations.ts");
const path=()=>join(tmpdir(),"team-reservation-"+randomUUID());
const empty={drained:true,pending:0,uncertain:0};
const gate=async()=>{};

test("same-team effects run concurrently, drain holds only the closing team",async()=>{
  const team=path(),other=path();
  const a=Promise.withResolvers(),b=Promise.withResolvers(),aEntered=Promise.withResolvers(),bEntered=Promise.withResolvers();
  let closed=false;
  const allowed=async()=>{if(closed)throw Error("paused");};
  const one=withTeamExecutionReservation(team,allowed,()=>{aEntered.resolve();return a.promise;});
  const two=withTeamExecutionReservation(team,allowed,()=>{bEntered.resolve();return b.promise;});
  try{
    await Promise.all([aEntered.promise,bEntered.promise]);
    assert.equal(await withTeamExecutionReservation(other,gate,()=>42),42);
    assert.deepEqual(await drainTeamExecutionReservations(other,0),empty);
    closed=true;
    const drain=drainTeamExecutionReservations(team,1000);
    let invoked=false;
    await assert.rejects(withTeamExecutionReservation(team,allowed,()=>{invoked=true;}),/paused/);
    assert.equal(invoked,false);
    a.resolve("a");
    await one;
    assert.deepEqual(await drainTeamExecutionReservations(team,0),{drained:false,pending:1,uncertain:0});
    b.resolve("b");
    assert.deepEqual(await drain,empty);
    assert.equal(await two,"b");
    // A later explicit resume is governed by its new persistent gate.
    closed=false;
    assert.equal(await withTeamExecutionReservation(team,allowed,()=>3),3);
  }finally{a.resolve();b.resolve();await Promise.allSettled([one,two]);}
});

test("pre-registration stale gate and registered recheck cannot invoke after drain epoch",async()=>{
  for(const holdAt of [1,2]){
    const team=path(),entered=Promise.withResolvers(),release=Promise.withResolvers();
    let checks=0, invoked=0;
    const held=withTeamExecutionReservation(team,async()=>{
      if(++checks===holdAt){entered.resolve();await release.promise;}
    },()=>{invoked++;});
    const rejection=assert.rejects(held,TeamExecutionReservationClosed);
    try{
      await entered.promise;
      assert.deepEqual(await drainTeamExecutionReservations(team,0),
        holdAt===1?empty:{drained:false,pending:1,uncertain:0});
      // Simulate a pause/resume ABA while the old async gate is held.
      assert.equal(await withTeamExecutionReservation(team,gate,()=>9),9);
      release.resolve();
      await rejection;
      assert.equal(invoked,0);
      assert.deepEqual(await drainTeamExecutionReservations(team,0),empty);
    }finally{release.resolve();await Promise.allSettled([held,rejection]);}
  }
});

test("bounded timeout retains unresolved host reservation, releases only when actual promise settles",async()=>{
  const team=path(),entered=Promise.withResolvers(),release=Promise.withResolvers();
  const pending=withTeamExecutionReservation(team,gate,()=>{entered.resolve();return release.promise;});
  try{
    await entered.promise;
    assert.deepEqual(await drainTeamExecutionReservations(team,5),{drained:false,pending:1,uncertain:0});
    assert.deepEqual(await drainTeamExecutionReservations(team,0),{drained:false,pending:1,uncertain:0});
    release.resolve("confirmed");
    assert.equal(await pending,"confirmed");
    assert.deepEqual(await drainTeamExecutionReservations(team,0),empty);
  }finally{release.resolve();await pending;}
});

test("in-flight exception is uncertain; rejected second preflight is not an effect",async()=>{
  for(const started of [true,false]){
    const team=path(),entered=Promise.withResolvers(),release=Promise.withResolvers();
    let checks=0, invoked=false;
    const pending=withTeamExecutionReservation(team,async()=>{
      if(++checks===2&&!started){entered.resolve();await release.promise;}
    },async()=>{invoked=true;entered.resolve();await release.promise;});
    const rejection=assert.rejects(pending,/fixture rejection/);
    try{
      await entered.promise;
      const drain=drainTeamExecutionReservations(team,1000);
      release.reject(Error("fixture rejection"));
      await rejection;
      assert.deepEqual(await drain,started?{drained:false,pending:0,uncertain:1}:empty);
      assert.equal(invoked,started);
      assert.deepEqual(await drainTeamExecutionReservations(team,0),empty);
    }finally{release.resolve();await Promise.allSettled([pending,rejection]);}
  }
});

test("multi-stage admitted effect cannot use an invalidated epoch after pause/reopen, nor leak a settled token",async()=>{
  const team=path(),entered=Promise.withResolvers(),release=Promise.withResolvers();
  let externalCalls=0,escaped;
  const pending=withTeamExecutionReservation(team,gate,async assertEpoch=>{
    escaped=assertEpoch;assertEpoch();entered.resolve();await release.promise;
    // Gate is deliberately open again; the old registered token is revoked.
    assertEpoch();externalCalls++;
  });
  const rejected=assert.rejects(pending,TeamExecutionReservationClosed);
  try{
    await entered.promise;
    assert.deepEqual(await drainTeamExecutionReservations(team,0),{drained:false,pending:1,uncertain:0});
    assert.equal(await withTeamExecutionReservation(team,gate,assertEpoch=>{assertEpoch();return 1}),1);
    release.resolve();await rejected;assert.equal(externalCalls,0);
    assert.throws(escaped,TeamExecutionReservationClosed);
  }finally{release.resolve();await Promise.allSettled([pending,rejected]);}
  // Settling a token is itself revocation even without a drain or new epoch.
  let settled;
  await withTeamExecutionReservation(team,gate,assertEpoch=>{settled=assertEpoch;assertEpoch();});
  assert.throws(settled,TeamExecutionReservationClosed);
});
