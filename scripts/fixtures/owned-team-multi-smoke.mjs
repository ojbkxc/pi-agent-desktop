// Real engine/tickets/bus/dispatch and SDK; only host connectivity and model
// responses are faux. The test runner supplies an isolated synthetic home.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const home = process.env.PI_AGENT_HOME;
const agentDir = process.env.PI_CODING_AGENT_DIR;
assert.ok(home && agentDir && process.env.PI_TEAM_DIR && process.env.PI_OFFLINE === "1");
assert.equal(process.env.OPENAI_API_KEY, undefined);
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
globalThis.fetch = async () => { throw Error("Network fetch forbidden"); };
const { fauxAssistantMessage, fauxProvider, fauxText } = await import("@earendil-works/pi-ai");
const { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime,
  SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, {tsconfigPaths:true});
const engine = await jiti.import("../../lib/team-engine/index.ts");
const { createTeamRuntime, registerTeamTools } = await jiti.import("../../lib/team-engine/teamTools.ts");
const { asCompatApi } = await jiti.import("../../lib/team-engine/compat.ts");
const { readMailbox, readUnreadMessages } = await jiti.import("../../lib/team-engine/teammateMailbox.ts");
const { dispatchAssignment, dispatchViaBus } = await jiti.import("../../lib/agent-teams-assignments.ts");
const {observeAssignmentCustody}=await jiti.import("../../lib/team-engine/assignmentCustodyScope.ts");
const { projectLegacyTeamEvidence } = await jiti.import("../../lib/team-contract/legacy-projection.ts");

const modelRuntime = await ModelRuntime.create({
  authPath:join(agentDir,"auth.json"),modelsPath:null,refreshOnCreate:false,
});
const teams = ["fixture-alpha","fixture-beta"];
const names = ["alice","bob","carol"];
const workers = [];
const bySession = new Map();
const starts = [];
const wakes = [];
const sixWakes = Promise.withResolvers();
let connected = false;
const host = {
  kind:"subagent",
  async start(request) {
    const worker = workers.find(w=>w.team===request.teamName && w.name===request.agentName);
    assert.ok(worker);
    assert.equal(request.model, worker.modelKey);
    assert.ok(!starts.includes(worker.key));
    starts.push(worker.key);
    return worker.handle;
  },
  async get(id) { return connected ? bySession.get(id)?.handle ?? null : null; },
  async wake({sessionId,text}) {
    const worker = bySession.get(sessionId);
    assert.ok(worker);
    assert.ok(text.includes(worker.marker));
    assert.equal(connected,false);
    wakes.push(worker.key);
    if (wakes.length===6) sixWakes.resolve();
    return false;
  },
  async revive() { throw Error("Unexpected revive"); },
  async steer() { throw Error("Unexpected steer"); },
  async stop() { throw Error("Unexpected stop"); },
  onFinish() { return ()=>{}; },
};
function runtime(team,name,sessionId,cwd,model) {
  return createTeamRuntime(host,{teamName:team,agentName:name},{
    getSessionInfo:()=>({sessionId,cwd,providerId:model?.provider??"fixture",modelId:model?.id??"lead"}),
  });
}
function tools(runtime,team) {
  const defs = new Map();
  registerTeamTools(asCompatApi({
    registerTool:def=>defs.set(def.name,def),registerCommand(){},on(){},appendEntry(){},
  }),runtime);
  return (tool,params)=>defs.get(tool).execute("multi-smoke",{team_name:team,...params});
}
const successful = result => {
  assert.notEqual(result.isError,true,JSON.stringify(result));
  return result;
};
const leads = new Map();
const leaderTools = new Map();
try {
  for (const team of teams) {
    const cwd = join(home,team);
    await mkdir(cwd,{recursive:true});
    const lead = runtime(team,"team-lead",team+"-lead",cwd);
    leads.set(team,lead);
    leaderTools.set(team,tools(lead,team));
    for (const name of names) {
      const key = team+"-"+name;
      const marker = "payload-"+key;
      const output = "independent-output-"+key;
      const faux = fauxProvider({provider:key,models:[{id:"fixture",name:key}]});
      modelRuntime.registerNativeProvider(faux.provider);
      const model = faux.getModel("fixture");
      const services = await createAgentSessionServices({
        cwd,agentDir,modelRuntime,settingsManager:SettingsManager.inMemory(),
        resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true},
      });
      const {session} = await createAgentSessionFromServices({
        services,sessionManager:SessionManager.create(cwd,join(agentDir,"sessions")),model,
      });
      const worker = {team,name,key,marker,output,faux,session,modelKey:model.provider+"/"+model.id,prompts:0,
        handle:{sessionId:session.sessionId,sessionFile:session.sessionFile,executionId:randomUUID(),status:"idle"},
        tool:tools(runtime(team,name,session.sessionId,cwd,model),team)};
      workers.push(worker);
      bySession.set(session.sessionId,worker);
      faux.setResponses([context=>{
        worker.prompts++;
        assert.match(JSON.stringify(context.messages),new RegExp(marker));
        return fauxAssistantMessage([fauxText(output)]);
      }]);
    }
    successful(await leaderTools.get(team)("team_create",{
      spawn:true,description:"offline team "+team,
      members:workers.filter(w=>w.team===team).map(w=>({name:w.name,prompt:"Wait for fixture",model:w.modelKey})),
    }));
  }
  assert.equal(starts.length,6);
  assert.equal(bySession.size,6);
  // Create real tickets independently in both teams. Same member names and
  // same request ID are legitimate across separate ticket stores.
  for (const w of workers) {
    const lead=leads.get(w.team);
    assert.equal((await lead.envFor(w.team).lifecycle.get(w.name)).sessionId,w.session.sessionId);
    successful(await leaderTools.get(w.team)("team_ticket",{operation:"create",subject:w.marker}));
    w.ticket=(await engine.listTickets(w.team)).find(t=>t.subject===w.marker);
    assert.ok(w.ticket);
    w.input={action:"assign",clientRequestId:"same-admission-key",ticketId:w.ticket.id,toMember:w.name};
    w.deps={teamDir:engine.getTeamDir(w.team),rawTeamName:w.team,memberNames:names,now:()=>Date.now(),uuid:randomUUID,
      observeCustody:()=>observeAssignmentCustody(w.team,w.name),
      send:(to,body,summary)=>dispatchViaBus(w.team,w.team,to,body,summary)};
  }

  // Twelve concurrent admissions, six distinct tickets, six duplicate IDs.
  await Promise.all(workers.map(async w=>{
    const receipts=await Promise.all([dispatchAssignment(w.deps,w.input),dispatchAssignment(w.deps,w.input)]);
    assert.equal(receipts.filter(r=>r.delivery.skipped==="already-delivered").length,1);
    assert.equal(new Set(receipts.map(r=>r.assignment.id)).size,1);
    w.assignment=receipts[0].assignment;
    assert.equal(w.assignment.assignee,w.name);
  }));
  // Wake may be scheduled via timer; maintain a bounded referenced wait.
  const timer=setTimeout(()=>sixWakes.reject(Error("Missing wake")),10000);
  try { await sixWakes.promise; } finally {clearTimeout(timer);}
  assert.equal(new Set(wakes).size,6);
  assert.equal(new Set(workers.map(w=>w.assignment.id)).size,6);
  for (const w of workers) {
    const unread=await readUnreadMessages(w.name,w.team);
    assert.equal(unread.length,1);
    assert.match(unread[0].text,new RegExp(w.marker));
    for (const other of workers.filter(other=>other!==w)) assert.ok(!unread[0].text.includes(other.marker));
    const persisted=JSON.parse(await readFile(join(engine.getTeamDir(w.team),"tickets",w.ticket.id+".dispatch.json"),"utf8"));
    assert.equal(persisted.records.length,1);
    assert.equal(persisted.records[0].assignmentId,w.assignment.id);
    assert.equal(persisted.records[0].toMember,w.name);
    w.records=persisted.records;
  }

  // Drop/recreate bus registries only, then each reconnecting worker claims
  // exactly one message. No dispatcher retry, host launch, or extra wake.
  for (const team of teams) {
    assert.equal(engine.dropBus(team),true);
    const lead=runtime(team,"team-lead",team+"-lead",join(home,team));
    leads.set(team,lead);
    leaderTools.set(team,tools(lead,team));
  }
  connected=true;
  await Promise.all(workers.map(async w=>{
    const msg=await leads.get(w.team).envFor(w.team).bus.wait(w.name,{from:"human"},1000);
    assert.ok(msg);
    assert.match(msg.body,new RegExp(w.marker));
    assert.equal((await readUnreadMessages(w.name,w.team)).length,0);
    assert.equal((await readMailbox(w.name,w.team)).length,1);
    assert.equal((await dispatchAssignment(w.deps,w.input)).delivery.skipped,"already-delivered");
    w.body=msg.body;
  }));
  assert.equal(wakes.length,6);

  // Wrong-ticket attempt IDs do not update a different worker's ticket. The
  // legacy API does not authenticate every agent tool call, so this is exact
  // ticket/assignment storage scope, not a new authorization claim.
  const victim=workers[3];
  const foreign=await victim.tool("team_ticket",{operation:"progress",ticket_id:victim.ticket.id,
    assignment_id:workers[0].assignment.id,status:"running"});
  assert.equal(foreign.isError,true);
  assert.equal((await engine.readTicket(victim.team,victim.ticket.id)).assignments[0].status,"pending");

  // A real worker knows the peer's exact ticket and assignment IDs; it
  // cannot mutate the peer's actual progress, even within its own team.
  const peer=workers[1];
  const beforePeer=await engine.readTicket(peer.team,peer.ticket.id);
  const beforeRevision=await engine.readTicketsRevision(peer.team);
  const forged={operation:"progress",ticket_id:peer.ticket.id,
    assignment_id:peer.assignment.id,status:"ended",outcome:"completed",result:"forged"};
  assert.equal((await workers[0].tool("team_ticket",forged)).isError,true,"other owner progress denied");
  assert.equal((await workers[3].tool("team_ticket",{...forged,team_name:peer.team})).isError,true,"foreign team denied");
  assert.deepEqual(await engine.readTicket(peer.team,peer.ticket.id),beforePeer);
  assert.equal(await engine.readTicketsRevision(peer.team),beforeRevision);

  const cancelled=workers[5];
  const progress=(w,status,extra={})=>w.tool("team_ticket",{operation:"progress",ticket_id:w.ticket.id,
    assignment_id:w.assignment.id,status,...extra});
  // Keep revision checks explicit, serial per team. Run independent teams
  // concurrently; model turns below are all five concurrent sessions.
  await Promise.all(teams.map(async team=>{
    for (const w of workers.filter(w=>w.team===team)) {
      successful(await progress(w,w===cancelled?"ended":"running",{
        expected_revision:await engine.readTicketsRevision(team),...(w===cancelled?{outcome:"cancelled"}:{}),
      }));
    }
  }));
  await Promise.all(workers.filter(w=>w!==cancelled).map(async w=>{
    await w.session.prompt(w.body);
    assert.equal(w.session.getLastAssistantText(),w.output);
    w.handle={...w.handle,status:"completed",result:w.output};
  }));
  assert.equal(cancelled.prompts,0);
  assert.equal((await progress(cancelled,"running")).isError,true);
  assert.equal((await progress(cancelled,"ended",{outcome:"completed",result:"late"})).isError,true);

  // Global host can produce completions for either team. Both runtime
  // listeners see each handle; only its adopted team's bus may be notified.
  const seen=new Map(teams.map(team=>[team,[]]));
  for (const team of teams) leads.get(team).envFor(team).bus.onFinish(handle=>seen.get(team).push(handle.sessionId));
  for (const w of workers.filter(w=>w!==cancelled)) {
    for (const team of teams) await leads.get(team).handleFinish(team,w.handle,["team-lead"]);
    successful(await progress(w,"ended",{outcome:"completed",result:w.output,
      expected_revision:await engine.readTicketsRevision(w.team)}));
  }
  for (const team of teams) {
    assert.deepEqual(seen.get(team),workers.filter(w=>w.team===team&&w!==cancelled).map(w=>w.session.sessionId));
    for (const w of workers.filter(w=>w.team===team&&w!==cancelled)) {
      const tool=leaderTools.get(team);
      assert.match(JSON.stringify(successful(await tool("team_result",{member:w.name}))),new RegExp(w.output));
      const attemptedPass={member:w.name,verdict:"pass",evidence:[{command:"fixture",exit_code:0}]};
      const selfReview=await w.tool("team_accept",attemptedPass);
      assert.equal(selfReview.isError,true,"a worker cannot certify its own report");
      const otherLead=leaderTools.get(teams.find(t=>t!==team));
      assert.equal((await otherLead("team_accept",{...attemptedPass,team_name:team})).isError,true,
        "another team's lead cannot certify this report");

      assert.equal((await tool("team_accept",{member:w.name,verdict:"pass",
        evidence:[{command:"fixture negative assertion",exit_code:1}]})).isError,true);
      successful(await tool("team_accept",{member:w.name,verdict:"pass",
        evidence:[{command:"fixture scoped output assertion",exit_code:0,assertions:1}]}));
    }
    const accepted=(await readFile(join(engine.getTeamDir(team),"accepted.jsonl"),"utf8")).trim().split("\n").map(JSON.parse);
    const completed=workers.filter(w=>w.team===team&&w!==cancelled);
    assert.deepEqual(accepted.map(a=>a.sessionId),completed.map(w=>w.session.sessionId));
    assert.deepEqual(accepted.map(a=>a.result),completed.map(w=>w.output));
    const projected=projectLegacyTeamEvidence({teamId:team,team:await engine.readTeamFileAsync(team),
      tickets:await engine.listTickets(team),dispatch:workers.filter(w=>w.team===team).flatMap(w=>w.records),accepted});
    assert.ok(projected.workers.every(w=>w.acceptance==="unknown" && w.attemptId===null));
  }
  // Unknown, replaced, ambiguous, and stale generation receipts do not
  // mutate a current member or notify a bus (without inventing run IDs).
  const retired=workers[0];
  const retiredLead=leads.get(retired.team);
  const retiredEnv=retiredLead.envFor(retired.team);
  const before=await retiredEnv.lifecycle.get(retired.name);
  await retiredLead.handleFinish(retired.team,{sessionId:"unknown",status:"completed",result:"foreign"},["team-lead"]);
  await retiredLead.handleFinish(retired.team,{...retired.handle,sessionFile:"different-file"},["team-lead"]);
  await retiredLead.handleFinish(retired.team,{...retired.handle,teamName:"foreign-team",agentName:retired.name},["team-lead"]);
  await retiredLead.handleFinish(retired.team,{...retired.handle,teamName:retired.team,agentName:"foreign-agent"},["team-lead"]);
  assert.deepEqual(await retiredEnv.lifecycle.get(retired.name),before);
  // A replacement adoption increments generation. The previous session
  // and the previous generation must not finish the new member.
  const replaced=await retiredEnv.lifecycle.adopt(retired.name,{sessionId:"replacement-session",sessionFile:"replacement-file"});
  assert.equal(await retiredEnv.lifecycle.onRunFinished(retired.name,retired.handle,before.generation),undefined);
  await retiredLead.handleFinish(retired.team,retired.handle,["team-lead"]);
  assert.deepEqual(await retiredEnv.lifecycle.get(retired.name),replaced);
  assert.deepEqual(seen.get(retired.team),workers.filter(w=>w.team===retired.team&&w!==cancelled).map(w=>w.session.sessionId));
  const ended=await engine.readTicket(cancelled.team,cancelled.ticket.id);
  assert.equal(ended.assignments[0].outcome,"cancelled");
  assert.equal(ended.assignments[0].result,undefined);
  assert.equal(workers.reduce((n,w)=>n+w.prompts,0),5);
  assert.equal(starts.length,6);
  assert.equal(wakes.length,6);
  console.log("six scoped messages, five faux SDK turns, one cancelled assignment, isolated completion and reviews");
} finally {
  for(const team of teams) {
    engine.dropBus(team);
    engine.dropLifecycle(team);
  }
  for(const worker of workers) worker.session.dispose();
}
