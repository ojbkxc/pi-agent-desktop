/**
 * Compatibility rehearsal ONLY. The journal/permit/transport below are faux
 * fixtures, not an alternative runtime, durable store or scheduling policy.
 * Real code exercised: existing event wire codec, manual assignment admission
 * + atomic ticket/sidecar writes in a temp directory, legacy evidence adapter
 * and read-only worker observation port. No real team/session/model access.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { encodeTeamEventJson, decodeTeamEventJson, encodeTeamEnvelopeJson } = await jiti.import("./team-contract/event-wire.ts");
const { projectLegacyTeamEvidence } = await jiti.import("./team-contract/legacy-projection.ts");
const { createOwnedWorkerObservationPort } = await jiti.import("./owned-worker-observer.ts");
const { dispatchAssignment } = await jiti.import("./agent-teams-assignments.ts");
const { readTicketsRevision } = await jiti.import("./team-engine/teamTickets.ts");

const team = { teamId: "fixture-team", incarnationId: "fixture-incarnation" };
const first = { taskId:"task", assignmentId:"assignment", attemptId:"attempt-1", workerId:"worker" };
const next = {...first, attemptId:"attempt-2"};
const otherIncarnation = {...team, incarnationId:"other-incarnation"};
const sameIdentity = (a,b) => !!a && !!b && ["taskId","assignmentId","attemptId","workerId"].every((k) => a[k] === b[k]);

const envelope = (commandId, expectedRevision, command) => ({schemaVersion:1, ...team, commandId, expectedRevision, command});
const admission = (commandId, expectedRevision, identity = first) =>
  envelope(commandId, expectedRevision, {type:"admit_attempt", identity});

/**
 * Accepted log fixture, not a domain implementation. The real Rust actor
 * owns atomic transition validation. The faux log models only the transport
 * seam: commit result, revision, command identity, and immutable event bytes.
 */
function fixtureJournal(history = [], refuse = () => false) {
  const rows = history.map((text) => decodeTeamEventJson(text));
  for (const [i, row] of rows.entries()) {
    assert.equal(row.revision, i+1);
    assert.equal(row.envelope.expectedRevision, i);
    assert.equal(row.envelope.teamId, team.teamId);
    assert.equal(row.envelope.incarnationId, team.incarnationId);
    assert.ok(rows.slice(0,i).every((prior) => prior.envelope.commandId !== row.envelope.commandId));
  }
  return {
    revision: () => rows.length,
    events: () => rows.map(encodeTeamEventJson),
    commit(request) {
      const canonical = encodeTeamEnvelopeJson(request);
      const old = rows.find((event) => event.envelope.commandId === request.commandId);
      if (old) {
        if (encodeTeamEnvelopeJson(old.envelope) !== canonical) throw Error("duplicate command conflict");
        return {status:"duplicate", event:old};
      }
      if (request.expectedRevision !== rows.length || request.teamId !== team.teamId ||
          request.incarnationId !== team.incarnationId) throw Error("stale commit scope/revision");
      if (refuse(request)) throw Error("fixture commit failed");
      const event = decodeTeamEventJson(encodeTeamEventJson({revision:rows.length+1,envelope:request}));
      rows.push(event);
      return {status:"applied",event};
    },
  };
}

/** Replays recorded facts, never synthesizing a send or completion from host
 * contact loss or cancellation. Reconciliation means an already accepted
 * explicit operator proof in this fixture: not evidence inferred by the host. */
function facts(journal, identity) {
  let admitted = false;
  let delivery = "unknown";
  let host = "unknown";
  let cancellation = false;
  let reconciled = false;
  let accepted = false;
  for (const raw of journal.events()) {
    const {envelope:{command}} = decodeTeamEventJson(raw);
    if (!sameIdentity(command.identity,identity)) continue;
    switch (command.type) {
      case "admit_attempt": admitted = true; delivery = "pending"; break;
      case "record_delivery": delivery = command.delivery; break;
      case "observe_host": host = command.host; break;
      case "request_cancel": cancellation = true; break;
      case "reconcile_attempt":
        reconciled = true;
        if (command.disposition === "not_sent") delivery = "not_sent";
        break;
      case "accept_result": accepted = true; break;
    }
  }
  return {admitted, delivery, host, cancellation, reconciled, accepted};
}

/** One ephemeral effect permit following a FRESH positive commit receipt.
 * No permit is created by replay or a duplicate response. A permit is consumed
 * before invoking faux transport, so throws/ambiguous results cannot replay.
 */
function fixtureEffectGate(journal) {
  const pending = new WeakMap();
  return {
    admit(request) {
      assert.equal(request.command.type, "admit_attempt");
      const {status,event} = journal.commit(request);
      if (status !== "applied") return {status:"duplicate"};
      const permit = Object.freeze({});
      pending.set(permit,event);
      return {status:"committed",permit};
    },
    async dispatch(permit, fauxTransport) {
      const admitted = pending.get(permit);
      if (!admitted) return {status:"no-effect"};
      pending.delete(permit);
      const {commandId,teamId,incarnationId,command:{identity}} = admitted.envelope;
      const before = facts(journal,identity);
      if (!before.admitted || before.delivery !== "pending" || before.reconciled || before.cancellation) {
        return {status:"no-effect"};
      }
      const intent = {commandId,teamId,incarnationId,identity};
      let delivery = "uncertain";
      try {
        const receipt = await fauxTransport(structuredClone(intent));
        if (receipt && receipt.commandId === commandId && receipt.teamId === teamId &&
            receipt.incarnationId === incarnationId && sameIdentity(receipt.identity,identity) &&
            ["sent","not_sent","uncertain"].includes(receipt.delivery)) {
          delivery = receipt.delivery;
        }
      } catch {
        // A transport error does not prove non-delivery.
      }
      const current = facts(journal,identity);
      if (current.reconciled || !current.admitted || current.delivery !== "pending") {
        return {status:"late-receipt"};
      }
      const receipt = {
        schemaVersion:1,teamId,incarnationId,expectedRevision:journal.revision(),
        commandId:`receipt:${commandId}`,
        command:{type:"record_delivery",identity,delivery},
      };
      try {
        journal.commit(receipt);
        return {status:"recorded",delivery};
      } catch {
        // A failed receipt write leaves the admitted attempt unknown. No retry
        // permit can be recovered even if the transport delivered its message.
        return {status:"receipt-unrecorded"};
      }
    },
  };
}

test("faux effect gate: commit must precede transport; exact duplicate and commit failure never issue a permit", async () => {
  const journal = fixtureJournal();
  journal.commit(envelope("register",0,{type:"register_task",taskId:first.taskId}));
  const gate = fixtureEffectGate(journal);
  let calls = 0;
  const transport = async (intent) => {
    calls++;
    assert.equal(facts(journal,intent.identity).delivery,"pending");
    const committed = decodeTeamEventJson(journal.events().at(-1));
    assert.equal(committed.envelope.commandId,intent.commandId);
    assert.deepEqual(committed.envelope.command.identity,intent.identity);
    return {...intent,delivery:"sent"};
  };
  const request = admission("admit",1);
  const decision = gate.admit(request);
  assert.equal(decision.status,"committed");
  assert.deepEqual(await gate.dispatch(decision.permit,transport),{status:"recorded",delivery:"sent"});
  assert.deepEqual(gate.admit(request),{status:"duplicate"});
  assert.deepEqual(await gate.dispatch(decision.permit,transport),{status:"no-effect"});
  assert.throws(() => gate.admit({...request,command:{type:"admit_attempt",identity:next}}),/duplicate command conflict/);
  assert.equal(calls,1);
  const failed = fixtureJournal([], () => true);
  assert.throws(() => fixtureEffectGate(failed).admit(admission("new",0)),/commit failed/);
  assert.equal(failed.revision(),0);
  assert.equal(calls,1);
});

test("transport throw/foreign receipt and failed receipt commit leave explicit reconciliation required, not new dispatch", async () => {
  for (const mode of ["throw-after-effect","foreign-incarnation","foreign-attempt","receipt-write-failed"]) {
    const journal = fixtureJournal([], (command) => mode === "receipt-write-failed" && command.command.type === "record_delivery");
    const gate = fixtureEffectGate(journal);
    let calls = 0;
    const request = admission(`admit-${mode}`,0);
    const {permit} = gate.admit(request);
    const result = await gate.dispatch(permit,async (intent) => {
      calls++;
      if (mode === "throw-after-effect") throw Error("lost receipt");
      if (mode === "foreign-incarnation") return {...intent,...otherIncarnation,delivery:"sent"};
      if (mode === "foreign-attempt") return {...intent,identity:next,delivery:"sent"};
      return {...intent,delivery:"sent"};
    });
    assert.equal(result.status,mode === "receipt-write-failed" ? "receipt-unrecorded" : "recorded");
    const restarted = fixtureJournal(journal.events());
    const afterRestart = fixtureEffectGate(restarted);
    assert.deepEqual(afterRestart.admit(request),{status:"duplicate"});
    assert.deepEqual(await afterRestart.dispatch(permit, async () => {calls++;}),{status:"no-effect"});
    restarted.commit(envelope("unreachable",restarted.revision(),{type:"observe_host",identity:first,host:"unreachable"}));
    const state = facts(restarted,first);
    assert.equal(state.delivery,mode==="receipt-write-failed" ? "pending" : "uncertain");
    assert.equal(state.host,"unreachable");
    assert.equal(state.accepted,false);
    assert.equal(state.reconciled,false);
    assert.equal(calls,1);
  }
});

test("late scoped receipt cannot reopen reconciled attempt or affect replacement; cancel request is not settlement", async () => {
  const journal = fixtureJournal();
  const gate = fixtureEffectGate(journal);
  const launch = gate.admit(admission("admit-old",0));
  const deferred = Promise.withResolvers();
  let calls = 0;
  const inflight = gate.dispatch(launch.permit,(intent) => { calls++; return deferred.promise.then(() => ({...intent,delivery:"sent"})); });
  journal.commit(envelope("cancel-old",1,{type:"request_cancel",identity:first}));
  assert.equal(facts(journal,first).cancellation,true);
  assert.equal(facts(journal,first).reconciled,false);
  assert.equal(facts(journal,first).accepted,false);
  // These are explicit externally confirmed evidence, never inferred from a
  // failed transport or lack of a local worker. The fake journal models an
  // already accepted manual decision, not an authority to make that decision.
  journal.commit(envelope("exit-proof",2,{type:"observe_host",identity:first,host:"exited"}));
  journal.commit(envelope("operator-reconcile",3,{type:"reconcile_attempt",identity:first,disposition:"exited"}));
  gate.admit(admission("admit-new",4,next));
  deferred.resolve();
  assert.deepEqual(await inflight,{status:"late-receipt"});
  assert.equal(facts(journal,next).delivery,"pending");
  assert.equal(facts(journal,first).reconciled,true);
  assert.equal(facts(journal,first).accepted,false);
  assert.equal(calls,1);
  assert.equal(journal.revision(),5);
});

test("cancel before dispatch suppresses the single permit; manual not-sent proof is explicit and creates no automatic new effect", async () => {
  const journal = fixtureJournal();
  const gate = fixtureEffectGate(journal);
  const command = admission("cancel-before-send",0);
  const {permit} = gate.admit(command);
  let calls = 0;
  const transport = async (intent) => { calls++; return {...intent,delivery:"sent"}; };
  journal.commit(envelope("cancel",1,{type:"request_cancel",identity:first}));
  assert.deepEqual(await gate.dispatch(permit,transport),{status:"no-effect"});
  assert.equal(facts(journal,first).delivery,"pending");
  assert.equal(facts(journal,first).reconciled,false);
  // An operator must supply a separately proven non-delivery disposition.
  // The fixture has made zero calls; in an actual process a persisted pending
  // admission after a crash cannot itself establish this proof.
  journal.commit(envelope("manual-proof",2,{type:"reconcile_attempt",identity:first,disposition:"not_sent"}));
  assert.equal(facts(journal,first).delivery,"not_sent");
  assert.equal(facts(journal,first).reconciled,true);
  const afterRestart = fixtureEffectGate(fixtureJournal(journal.events()));
  assert.deepEqual(afterRestart.admit(command),{status:"duplicate"});
  assert.equal(calls,0);
});

test("real legacy dispatch seam: durable admission is visible to the faux bus; unknown receipt survives a fresh caller", async (t) => {
  const root = await mkdtemp(join(tmpdir(),"owned-worker-replay-"));
  const previousDir = process.env.PI_TEAM_DIR;
  const previousRuns = globalThis.__piSubagentRuns;
  const previousSessions = globalThis.__piSessions;
  t.after(async () => {
    if (previousDir === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previousDir;
    if (previousRuns === undefined) delete globalThis.__piSubagentRuns;
    else globalThis.__piSubagentRuns = previousRuns;
    if (previousSessions === undefined) delete globalThis.__piSessions;
    else globalThis.__piSessions = previousSessions;
    await rm(root,{recursive:true,force:true});
  });
  process.env.PI_TEAM_DIR = root;
  delete globalThis.__piSubagentRuns;
  delete globalThis.__piSessions;
  const dir = join(root,"demo");
  const tickets = join(dir,"tickets");
  await mkdir(tickets,{recursive:true});
  await writeFile(join(dir,"config.json"),JSON.stringify({name:"demo",members:[]}));
  for (const mode of ["delivered","lost-receipt"]) {
    const ticketId = mode;
    const ticketPath = join(tickets,`${ticketId}.json`);
    const sidecarPath = join(tickets,`${ticketId}.dispatch.json`);
    await writeFile(ticketPath,JSON.stringify({
      schemaVersion:2,id:ticketId,teamName:"demo",subject:"fixture test",status:"open",
      createdBy:"lead",createdAt:1,updatedAt:1,assignments:[],mandates:[],thread:[],subscribers:[],
      dependsOn:[],dependents:[],
    }));
    const priorRevision = await readTicketsRevision("demo");
    let calls = 0;
    const request = {action:"assign",ticketId,clientRequestId:`req-${mode}`,toMember:"alice"};
    const freshDeps = () => ({
      teamDir:dir,rawTeamName:"demo",memberNames:["alice","bob"],now:()=>50,uuid:()=>mode,
      send: async () => {
        calls++;
        const ticket = JSON.parse(await readFile(ticketPath,"utf8"));
        const sidecar = JSON.parse(await readFile(sidecarPath,"utf8"));
        assert.equal(ticket.assignments.length,1);
        assert.equal(ticket.assignments[0].assignee,"alice");
        assert.equal(sidecar.records[0].clientRequestId,request.clientRequestId);
        assert.equal(sidecar.records[0].assignmentId,ticket.assignments[0].id);
        assert.equal(sidecar.records[0].outcome,"pending-send");
        assert.ok(await readTicketsRevision("demo") > priorRevision, "visible ticket must have a reserved native revision");
        if (mode === "lost-receipt") throw Error("delivery happened but receipt was lost");
        return {outcome:"injected"};
      },
    });
    if (mode === "delivered") {
      assert.equal((await dispatchAssignment(freshDeps(),request)).delivery.outcome,"injected");
      assert.equal((await dispatchAssignment(freshDeps(),request)).delivery.skipped,"already-delivered");
    } else {
      await assert.rejects(dispatchAssignment(freshDeps(),request), /结果未知/);
      const ticketBefore = await readFile(ticketPath,"utf8");
      const receiptBefore = await readFile(sidecarPath,"utf8");
      // A new caller using the persisted data cannot silently replay the bus.
      await assert.rejects(dispatchAssignment(freshDeps(),request), /结果未知/);
      const active = JSON.parse(ticketBefore).assignments[0];
      await assert.rejects(dispatchAssignment(freshDeps(),{
        action:"reassign",ticketId,clientRequestId:"replacement",assignmentId:active.id,
        expectedUpdatedAt:active.updatedAt,toMember:"bob",
      }), /结果未知/);
      assert.equal(await readFile(ticketPath,"utf8"),ticketBefore);
      assert.equal(await readFile(sidecarPath,"utf8"),receiptBefore);
    }
    assert.equal(calls,1,"same command never replays durable unknown or successful delivery");
    const ticket = JSON.parse(await readFile(ticketPath,"utf8"));
    const sidecar = JSON.parse(await readFile(sidecarPath,"utf8"));
    const projection = projectLegacyTeamEvidence({teamId:"demo",team:{
      leadAgentId:"lead",members:[{agentId:"worker-alice",name:"alice"}],
    }, tickets:[ticket], dispatch:sidecar.records});
    assert.equal(projection.workers[0].delivery,mode === "delivered" ? "sent" : "uncertain");
    assert.equal(projection.workers[0].attemptId,null);
    assert.equal(projection.workers[0].host,"unknown");
    assert.equal(projection.workers[0].acceptance,"unknown");
    const reader = createOwnedWorkerObservationPort();
    assert.deepEqual(reader.bind({sessionId:"unknown",parentSessionId:"lead",parentToolCallId:"pi-team:alice"}),
      {status:"unavailable",reason:"missing-run"});
    assert.equal(Object.hasOwn(globalThis,"__piSubagentRuns"),false);
  }
});
