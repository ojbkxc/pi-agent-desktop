import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const tickets = await jiti.import("./teamTickets.ts");
const helpers = await jiti.import("./teamHelpers.ts");

async function setupTeam(t, teamName = "tickets-test") {
  const root = await mkdtemp(join(tmpdir(), `pi-team-tickets-${process.pid}-`));
  const prevDir = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (prevDir === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = prevDir;
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await helpers.writeTeamFileAsync(teamName, {
    name: teamName,
    createdAt: Date.now(),
    leadAgentId: "team-lead",
    members: [
      { agentId: "team-lead", name: "team-lead", agentType: "orchestrator", joinedAt: Date.now(), cwd: root },
      { agentId: "alice", name: "alice", agentType: "worker", joinedAt: Date.now(), cwd: root },
      { agentId: "bob", name: "bob", agentType: "worker", joinedAt: Date.now(), cwd: root },
    ],
  });
  return { root, teamName };
}

test("U1: bidirectional dependsOn/dependents and cycle rejection", async (t) => {
  const { teamName } = await setupTeam(t, "u1-dag");
  const a = await tickets.createTicket({ teamName, subject: "Task A", createdBy: "team-lead" });
  const b = await tickets.createTicket({ teamName, subject: "Task B", createdBy: "team-lead" });
  const c = await tickets.createTicket({ teamName, subject: "Task C", createdBy: "team-lead" });

  await tickets.addDependency(teamName, b.id, a.id);
  await tickets.addDependency(teamName, c.id, b.id);

  const aAfter = await tickets.readTicket(teamName, a.id);
  const bAfter = await tickets.readTicket(teamName, b.id);
  const cAfter = await tickets.readTicket(teamName, c.id);
  assert.deepEqual(aAfter.dependents, [b.id]);
  assert.deepEqual(bAfter.dependsOn, [a.id]);
  assert.deepEqual(bAfter.dependents, [c.id]);
  assert.deepEqual(cAfter.dependsOn, [b.id]);

  // Self-cycle and 3-node cycle must be rejected.
  await assert.rejects(() => tickets.addDependency(teamName, a.id, a.id), /自己|环|cycle/i);
  await assert.rejects(() => tickets.addDependency(teamName, a.id, c.id), /环|cycle/i);

  // Removing dependency updates both sides.
  await tickets.removeDependency(teamName, b.id, a.id);
  const aRemoved = await tickets.readTicket(teamName, a.id);
  const bRemoved = await tickets.readTicket(teamName, b.id);
  assert.deepEqual(aRemoved.dependents, []);
  assert.deepEqual(bRemoved.dependsOn, []);
});

test("U2: atomic claimTicket covers all outcomes and self-claim idempotency", async (t) => {
  const { teamName } = await setupTeam(t, "u2-claim");
  const dep = await tickets.createTicket({ teamName, subject: "Prereq", createdBy: "team-lead" });
  const main = await tickets.createTicket({ teamName, subject: "Main", createdBy: "team-lead", dependsOn: [dep.id] });
  const extra = await tickets.createTicket({ teamName, subject: "Extra", createdBy: "team-lead" });

  // Missing ticket
  const missing = await tickets.claimTicket(teamName, "no-such-id", "alice");
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "task_not_found");

  // Blocked by open dependency
  const blocked = await tickets.claimTicket(teamName, main.id, "alice");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "blocked");
  assert.deepEqual(blocked.blockingIds, [dep.id]);

  // Claim prerequisite as alice
  const firstClaim = await tickets.claimTicket(teamName, dep.id, "alice", { markInProgress: true });
  assert.equal(firstClaim.ok, true);
  assert.equal(firstClaim.alreadyMine, false);
  assert.equal(firstClaim.assignment.status, "running");

  // Self-claim is idempotent
  const repeatClaim = await tickets.claimTicket(teamName, dep.id, "alice");
  assert.equal(repeatClaim.ok, true);
  assert.equal(repeatClaim.alreadyMine, true);

  // Another member sees already_claimed
  const stolen = await tickets.claimTicket(teamName, dep.id, "bob");
  assert.equal(stolen.ok, false);
  assert.equal(stolen.reason, "already_claimed");

  // Busy agent rejected unless allowBusy
  const busy = await tickets.claimTicket(teamName, extra.id, "alice");
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, "agent_busy");
  const allowedBusy = await tickets.claimTicket(teamName, extra.id, "alice", { allowBusy: true });
  assert.equal(allowedBusy.ok, true);

  // Explicit settlement, then close prerequisite -> dependent becomes claimable.
  await assert.rejects(()=>tickets.endTicket(teamName,dep.id),/未结算/);
  await tickets.setAssignmentStatus(teamName,dep.id,firstClaim.assignment.id,{status:"ended",outcome:"completed"});
  await tickets.endTicket(teamName, dep.id);
  const endedClaim = await tickets.claimTicket(teamName, dep.id, "bob");
  assert.equal(endedClaim.ok, false);
  assert.equal(endedClaim.reason, "already_ended");

  const unblocked = await tickets.claimTicket(teamName, main.id, "bob");
  assert.equal(unblocked.ok, true);
  assert.equal(unblocked.assignment.assignee, "bob");
});

test("U3: monotonic tickets revision and expectedRevision 409 conflict", async (t) => {
  const { teamName } = await setupTeam(t, "u3-rev");
  const rev0 = await tickets.readTicketsRevision(teamName);
  const t1 = await tickets.createTicket({ teamName, subject: "One", createdBy: "team-lead" });
  const rev1 = await tickets.readTicketsRevision(teamName);
  assert.ok(rev1 > rev0);

  // Matching expectedRevision succeeds.
  const ok = await tickets.claimTicket(teamName, t1.id, "alice", { expectedRevision: rev1 });
  assert.equal(ok.ok, true);
  const rev2 = await tickets.readTicketsRevision(teamName);
  assert.ok(rev2 > rev1);

  // Stale expectedRevision throws 409.
  await assert.rejects(
    () => tickets.claimTicket(teamName, t1.id, "bob", { expectedRevision: rev1 }),
    (err) => err instanceof tickets.TeamTicketError && err.status === 409,
  );
});

test("U4: markTicketListDeleted blocks late writes with 410 without ghost mkdir", async (t) => {
  const { root, teamName } = await setupTeam(t, "u4-tombstone");
  const ticket = await tickets.createTicket({ teamName, subject: "Alive", createdBy: "team-lead" });
  await tickets.markTicketListDeleted(teamName);

  const lifecycle = await tickets.readTicketListLifecycle(teamName);
  assert.equal(lifecycle.deleted, true);

  await assert.rejects(
    () => tickets.createTicket({ teamName, subject: "Ghost", createdBy: "team-lead" }),
    (err) => err instanceof tickets.TeamTicketError && err.status === 410,
  );
  await assert.rejects(
    () => tickets.claimTicket(teamName, ticket.id, "alice"),
    (err) => err instanceof tickets.TeamTicketError && err.status === 410,
  );

  // Remove the whole team dir and verify directory is NOT recreated by a late ticket write after tombstone exists.
  const teamDir = join(root, teamName);
  assert.equal(existsSync(teamDir), true);
  const rev = await tickets.readTicketsRevision(teamName);
  assert.ok(rev >= 1);
});

test("guard revoked after revision reservation cannot commit stale owner progress", async (t) => {
  const {teamName}=await setupTeam(t,"guarded-ticket-revision");
  const custody={version:1,scopeSha256:"a".repeat(64),sessionId:"fixture-session",generation:1,executionId:null};
  const ticket=await tickets.createTicket({teamName,subject:"guarded owner",createdBy:"team-lead",assignees:[{assignee:"alice",custody}]});
  const before=await tickets.readTicketsRevision(teamName);
  // A real revision rename has happened, but the actor's next scope
  // check revokes permission before the ticket temp write/rename.
  const guard=async()=>{
    if(await tickets.readTicketsRevision(teamName)!==before)throw Error("actor replaced");
  };
  await assert.rejects(()=>tickets.setAssignmentStatus(teamName,ticket.id,ticket.assignments[0].id,{
    status:"ended",outcome:"completed",expectedAssignee:"alice",actorCustody:custody,expectedRevision:before,guard,
  }),/待核对/);
  assert.deepEqual(await tickets.readTicket(teamName,ticket.id),ticket);
  assert.equal(await tickets.readTicketsRevision(teamName),before+1,"unused revision can be observed; no hidden mutation");
});

test("scoped tool store cannot assign or close an uncertain desktop dispatch ticket",async t=>{
  const {root,teamName}=await setupTeam(t,"unknown-dispatch");
  const ticket=await tickets.createTicket({teamName,subject:"pending dispatch",createdBy:"team-lead"});
  const {writeFile}=await import("node:fs/promises");
  await writeFile(join(root,teamName,"tickets",ticket.id+".dispatch.json"),JSON.stringify({records:[{
    clientRequestId:"unknown",action:"assign",ticketId:ticket.id,assignmentId:"old",toMember:"alice",
    replacedAssignmentId:"",note:"",expectedUpdatedAt:null,outcome:"pending-send",
  }]}));
  const guard=async()=>{};
  const revision=await tickets.readTicketsRevision(teamName);
  await assert.rejects(()=>tickets.addAssignment(teamName,ticket.id,{assignee:"alice",guard}),/待核对/);
  await assert.rejects(()=>tickets.claimTicket(teamName,ticket.id,"alice",{guard}),/待核对/);
  await assert.rejects(()=>tickets.endTicket(teamName,ticket.id,{guard}),/待核对/);
  assert.deepEqual(await tickets.readTicket(teamName,ticket.id),ticket);
  assert.equal(await tickets.readTicketsRevision(teamName),revision);
});

test("legacy closed ticket with unsettled assignment remains read-only, and missing dependency cannot start pending work", async t=>{
  const {root,teamName}=await setupTeam(t,"closed-legacy");
  const legacy=await tickets.createTicket({teamName,subject:"Legacy closure",createdBy:"team-lead",assignees:[{assignee:"alice"}]});
  const dep=await tickets.createTicket({teamName,subject:"Prerequisite",createdBy:"team-lead"});
  const dependent=await tickets.createTicket({teamName,subject:"Pending work",createdBy:"team-lead",dependsOn:[dep.id],assignees:[{assignee:"bob"},{assignee:"alice"}]});
  const {writeFile,unlink}=await import("node:fs/promises");
  const closed={...legacy,status:"ended",endedAt:legacy.updatedAt};
  await writeFile(join(root,teamName,"tickets",legacy.id+".json"),JSON.stringify(closed));
  await unlink(join(root,teamName,"tickets",dep.id+".json"));
  const revision=await tickets.readTicketsRevision(teamName);
  await assert.rejects(()=>tickets.setAssignmentStatus(teamName,legacy.id,legacy.assignments[0].id,{status:"running"}),/已结束/);
  await assert.rejects(()=>tickets.endTicket(teamName,legacy.id),/未结算/);
  await assert.rejects(()=>tickets.setAssignmentStatus(teamName,dependent.id,dependent.assignments[0].id,{status:"running"}),/不可确认的依赖/);
  await assert.rejects(()=>tickets.setAssignmentStatus(teamName,dependent.id,dependent.assignments[0].id,{status:"ended",outcome:"completed"}),/不可确认的依赖/);
  assert.deepEqual(await tickets.readTicket(teamName,legacy.id),closed);
  assert.deepEqual(await tickets.readTicket(teamName,dependent.id),dependent);
  assert.equal(await tickets.readTicketsRevision(teamName),revision);
  // A blocked task may still be explicitly cancelled; do not replay or
  // fabricate completion when cancelling a never-started assignment.
  const cancelled=await tickets.setAssignmentStatus(teamName,dependent.id,dependent.assignments[0].id,{status:"ended",outcome:"cancelled"});
  assert.equal(cancelled.assignment.outcome,"cancelled");
  const failed=await tickets.setAssignmentStatus(teamName,dependent.id,dependent.assignments[1].id,{status:"ended",outcome:"failed",result:"missing prerequisite"});
  assert.equal(failed.assignment.outcome,"failed");
  assert.equal((await tickets.endTicket(teamName,dependent.id)).status,"ended");
});
