// Isolated child-process fixture. The parent supplies a synthetic home/env.
// Real: built-in engine tools, lifecycle, ticket and mailbox stores, desktop
// manual-dispatch core, Pi SDK session + network-free pi-ai faux provider.
// Faux: TeamHost launch/connectivity and deliberate worker/reviewer actions.
// This is not a live provider test, full desktop runtime or new writer.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.env.PI_AGENT_HOME;
const agentDir = process.env.PI_CODING_AGENT_DIR;
assert.ok(root && agentDir && process.env.PI_TEAM_DIR && process.env.PI_OFFLINE === "1");
assert.equal(process.env.OPENAI_API_KEY, undefined);
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
// Explicitly fail if a future SDK change attempts a network model/catalog call.
globalThis.fetch = async () => { throw Error("Network fetch is forbidden in this smoke fixture"); };

const { fauxAssistantMessage, fauxProvider, fauxText } = await import("@earendil-works/pi-ai");
const { createAgentSessionFromServices, createAgentSessionServices, ModelRuntime,
  SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { tsconfigPaths:true, moduleCache:false });
const engine = await jiti.import("../../lib/team-engine/index.ts");
const { createTeamRuntime, registerTeamTools } = await jiti.import("../../lib/team-engine/teamTools.ts");
const { asCompatApi } = await jiti.import("../../lib/team-engine/compat.ts");
const { readMailbox, readUnreadMessages } = await jiti.import("../../lib/team-engine/teammateMailbox.ts");
const { dispatchAssignment, dispatchViaBus } = await jiti.import("../../lib/agent-teams-assignments.ts");
const {observeAssignmentCustody}=await jiti.import("../../lib/team-engine/assignmentCustodyScope.ts");
const { projectLegacyTeamEvidence } = await jiti.import("../../lib/team-contract/legacy-projection.ts");

const teamName = "owned-compat-smoke";
const cwd = join(root,"project");
await mkdir(cwd,{recursive:true});
await mkdir(agentDir,{recursive:true});
const faux = fauxProvider({provider:"owned-compat-faux",models:[{id:"fixture",name:"Local faux worker"}]});
const model = faux.getModel("fixture");
const modelRuntime = await ModelRuntime.create({
  authPath:join(agentDir,"auth.json"),modelsPath:null,refreshOnCreate:false,
});
modelRuntime.registerNativeProvider(faux.provider);
const services = await createAgentSessionServices({
  cwd,agentDir,modelRuntime,settingsManager:SettingsManager.inMemory(),
  resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true},
});
const {session:worker} = await createAgentSessionFromServices({
  services,sessionManager:SessionManager.create(cwd,join(agentDir,"sessions")),model,
});

function captureTools(runtime) {
  const tools = new Map();
  registerTeamTools(asCompatApi({
    registerTool:def=>tools.set(def.name,def),
    registerCommand(){},on(){},appendEntry(){},
  }),runtime);
  return async (tool, params) => {
    assert.ok(tools.has(tool),tool);
    return tools.get(tool).execute("smoke-action",{team_name:teamName,...params});
  };
}
const text = (result) => result.content.map((part)=>part.text ?? "").join("\n");
function successful(result) { assert.notEqual(result.isError,true,text(result)); return result; }

const calls = {start:0,revive:0,wake:0,prompts:0};
let connected = false;
let handle = null;
const executionId=randomUUID();
const firstWake = Promise.withResolvers();
const host = {
  kind:"subagent",
  async start(request) {
    calls.start++;
    assert.equal(request.model,`${model.provider}/${model.id}`);
    assert.equal(request.agentName,"alice");
    return {sessionId:worker.sessionId,sessionFile:worker.sessionFile,executionId,status:"idle"};
  },
  async revive() {calls.revive++; throw Error("Reconnection must not start another execution");},
  async get(sessionId) {
    if (!connected) return null;
    assert.equal(sessionId,worker.sessionId);
    return handle;
  },
  async wake({sessionId}) {
    calls.wake++;
    assert.equal(sessionId,worker.sessionId);
    assert.equal(connected,false,"the first simulated push is disconnected");
    firstWake.resolve();
    return false;
  },
  async steer(){throw Error("Unexpected steer");},
  async stop(){throw Error("Unexpected stop");},
  onFinish(){return ()=>{};},
};

try {
  const lead = createTeamRuntime(host,{agentName:"team-lead",teamName},{
    getSessionInfo:()=>({sessionId:"fixture-lead",providerId:model.provider,modelId:model.id,cwd}),
  });
  const member = createTeamRuntime(host,{agentName:"alice",teamName},{
    getSessionInfo:()=>({sessionId:worker.sessionId,providerId:model.provider,modelId:model.id,cwd}),
  });
  let leadTool = captureTools(lead);
  const workerTool = captureTools(member);
  successful(await leadTool("team_create",{
    spawn:true,description:"Offline smoke",members:[{name:"alice",prompt:"Wait for a fixture",model:`${model.provider}/${model.id}`}],
  }));
  assert.equal(calls.start,1);
  const env = lead.envFor(teamName);
  assert.equal((await env.lifecycle.get("alice")).sessionId,worker.sessionId);
  successful(await leadTool("team_ticket",{operation:"create",subject:"Process this fixture"}));
  const [ticket] = await engine.listTickets(teamName);
  assert.ok(ticket);
  const request = {action:"assign",clientRequestId:"stable-smoke-command",ticketId:ticket.id,toMember:"alice"};
  const deps = {
    teamDir:engine.getTeamDir(teamName),rawTeamName:teamName,memberNames:["alice"],
    observeCustody:()=>observeAssignmentCustody(teamName,"alice"),
    now:()=>Date.now(),uuid:()=>"smoke-assignment",
    send:(to,body,summary)=>dispatchViaBus(teamName,teamName,to,body,summary),
  };
  const dispatched = await dispatchAssignment(deps,request);
  // A false host acknowledgement definitively means no wake. Mailbox
  // persistence remains a successful buffered delivery, not a woken one.
  assert.equal(dispatched.delivery.outcome,"buffered");
  assert.match(dispatched.delivery.error,/未确认唤醒/);
  await firstWake.promise;
  // The real bus did not claim the message: faux host returned false.
  assert.equal(calls.wake,1);
  const unreadBefore = await readUnreadMessages("alice",teamName);
  assert.equal(unreadBefore.length,1);
  assert.match(unreadBefore[0].text,/Process this fixture/);
  const persisted = JSON.parse(await readFile(join(engine.getTeamDir(teamName),"tickets",`${ticket.id}.dispatch.json`),"utf8"));
  assert.equal(persisted.records[0].outcome,"buffered");
  assert.equal(persisted.records[0].assignmentId,dispatched.assignment.id);
  assert.match(text(successful(await leadTool("team_result",{member:"alice"}))),/完成回执未确认/);

  // A delivery receipt means mailbox persistence, not acknowledgement,
  // execution, host exit, or acceptance. Retrying the same admission does
  // not manufacture an extra mailbox message while the host is disconnected.
  assert.equal((await dispatchAssignment(deps,request)).delivery.skipped,"already-delivered");
  assert.equal((await readUnreadMessages("alice",teamName)).length,1);
  assert.equal(calls.wake,1);
  assert.equal(calls.start,1);
  assert.equal(calls.revive,0);

  // Recreate the in-memory bus registry before reconnect (not a full process
  // restart). The resumed consumer reads the existing durable message using
  // the real TeamBus wait/drain claim. No dispatcher is called again.
  assert.equal(engine.dropBus(teamName),true);
  const reconnect = createTeamRuntime(host,{agentName:"team-lead",teamName},{
    getSessionInfo:()=>({sessionId:"fixture-lead",providerId:model.provider,modelId:model.id,cwd}),
  });
  const reconnectEnv = reconnect.envFor(teamName);
  assert.notEqual(reconnectEnv.bus,env.bus);
  leadTool = captureTools(reconnect);
  connected = true;
  const received = await reconnectEnv.bus.wait("alice",{from:"human"},1000);
  assert.ok(received);
  assert.equal(received.body,unreadBefore[0].text);
  assert.equal((await readUnreadMessages("alice",teamName)).length,0);
  assert.equal((await readMailbox("alice",teamName)).length,1);
  assert.equal((await dispatchAssignment(deps,request)).delivery.skipped,"already-delivered");
  assert.equal(calls.wake,1);
  const claimed = await engine.readTicket(teamName,ticket.id);
  assert.equal(claimed.assignments.length,1);
  const assignment = claimed.assignments[0];
  successful(await workerTool("team_ticket",{
    operation:"progress",ticket_id:ticket.id,assignment_id:assignment.id,
    status:"running",expected_revision:await engine.readTicketsRevision(teamName),
  }));
  assert.equal((await engine.readTicket(teamName,ticket.id)).assignments[0].status,"running");

  // Actual Pi SDK prompt, with only the explicit in-process faux provider.
  // Test drives the single worker's turn, not a real external model/tool.
  const output = "Fixture report: checked offline compatibility.";
  faux.setResponses([(context)=>{
    calls.prompts++;
    assert.match(JSON.stringify(context.messages),/Process this fixture/);
    return fauxAssistantMessage([fauxText(output)]);
  }]);
  await worker.prompt(received.body);
  assert.equal(worker.getLastAssistantText(),output);
  assert.equal(calls.prompts,1);
  handle = {sessionId:worker.sessionId,sessionFile:worker.sessionFile,executionId,status:"completed",result:worker.getLastAssistantText()};
  await reconnect.handleFinish(teamName,handle,["team-lead"]);
  successful(await workerTool("team_ticket",{
    operation:"progress",ticket_id:ticket.id,assignment_id:assignment.id,
    status:"ended",outcome:"completed",result:output,
    expected_revision:await engine.readTicketsRevision(teamName),
  }));
  const finished = await engine.readTicket(teamName,ticket.id);
  assert.equal(finished.assignments[0].status,"ended");
  assert.equal(finished.assignments[0].result,output);
  assert.match(text(successful(await leadTool("team_result",{member:"alice"}))),/Fixture report/);

  // Result is not acceptance. A failed independent verification must not
  // create an accepted record. An explicit passing reviewer action records
  // legacy evidence, but ownership/attempt/result identities are not invented.
  const acceptedPath = join(engine.getTeamDir(teamName),"accepted.jsonl");
  const refused = await leadTool("team_accept",{
    member:"alice",verdict:"pass",evidence:[{command:"fixture check",exit_code:1}],
  });
  assert.equal(refused.isError,true);
  await assert.rejects(readFile(acceptedPath),{code:"ENOENT"});
  successful(await leadTool("team_accept",{
    member:"alice",verdict:"pass",summary:"Verified text in the independent fixture",
    evidence:[{command:"fixture assertion",exit_code:0,assertions:1}],
  }));
  const accepted = (await readFile(acceptedPath,"utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(accepted.length,1);
  assert.equal(accepted[0].verified,true);
  assert.equal(accepted[0].result,output);
  const config = await engine.readTeamFileAsync(teamName);
  const projected = projectLegacyTeamEvidence({
    teamId:teamName,team:config,tickets:[finished],dispatch:persisted.records,accepted,
  });
  assert.equal(projected.workers[0].delivery,"sent");
  assert.equal(projected.workers[0].attemptId,null);
  assert.equal(projected.workers[0].acceptance,"unknown",
    "legacy ledger does not prove a durable attempt/result/reviewer identity");
  assert.equal(calls.start,1);
  assert.equal(calls.revive,0);
  assert.equal(calls.wake,1);
  assert.equal(calls.prompts,1);
  console.log("owned-team-compat-smoke: one persisted dispatch, one reconnect claim, one faux SDK turn, explicit legacy review; owned acceptance unknown");
} finally {
  engine.dropBus(teamName);
  engine.dropLifecycle(teamName);
  worker.dispose();
}
