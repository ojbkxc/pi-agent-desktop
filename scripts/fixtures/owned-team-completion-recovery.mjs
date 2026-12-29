// Uses actual Pi SDK faux provider, extension registry, built-in host adapter,
// and lifecycle files. Process-local team registry restart is explicit;
// the child remains isolated with synthetic HOME, not an OS process restart.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const home=process.env.PI_AGENT_HOME;
const agentDir=process.env.PI_CODING_AGENT_DIR;
assert.ok(home && agentDir && process.env.PI_TEAM_DIR && process.env.PI_OFFLINE==="1");
assert.equal(process.env.OPENAI_API_KEY,undefined);
assert.equal(process.env.ANTHROPIC_API_KEY,undefined);
globalThis.fetch=async()=>{throw Error("Network forbidden");};
const {fauxAssistantMessage,fauxProvider,fauxText}=await import("@earendil-works/pi-ai");
const {createAgentSessionFromServices,createAgentSessionServices,ModelRuntime,SessionManager,SettingsManager}
  =await import("@earendil-works/pi-coding-agent");
const {createJiti}=await import("jiti");
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const engine=await jiti.import("../../lib/team-engine/index.ts");
const {createSubagentTeamHost}=await jiti.import("../../lib/pi-team-host.ts");
const cwd=join(home,"project");
await mkdir(cwd);
const modelRuntime=await ModelRuntime.create({authPath:join(agentDir,"auth.json"),modelsPath:null,refreshOnCreate:false});
const teams=["recover-confirmed","recover-unknown"];
const workers=[];
const starts=[];
const oldEvents=[];
const bySession=new Map();
for (const team of teams) {
  const faux=fauxProvider({provider:team,models:[{id:"fixture",name:team}]});
  modelRuntime.registerNativeProvider(faux.provider);
  const model=faux.getModel("fixture");
  const services=await createAgentSessionServices({
    cwd,agentDir,modelRuntime,settingsManager:SettingsManager.inMemory(),
    resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true},
  });
  const {session}=await createAgentSessionFromServices({
    services,sessionManager:SessionManager.create(cwd,join(agentDir,"sessions")),model,
  });
  const run={sessionId:session.sessionId,sessionPath:session.sessionFile,status:"running",description:team};
  const gate=Promise.withResolvers(), completion=Promise.withResolvers();
  const worker={team,model,faux,session,run,gate,completion,prompts:0};
  bySession.set(session.sessionId,worker);
  workers.push(worker);
  faux.setResponses([()=>{
    worker.prompts++;
    return fauxAssistantMessage([fauxText("private-fixture-output-"+team)]);
  }]);
}
const initialController={
  extensionRuntime:{async start(req) {
    const w=workers.find(w=>w.team===req.teamName);
    assert.ok(w);
    assert.equal(req.model,w.model.provider+"/"+w.model.id);
    starts.push(req.teamName);
    w.started=true;
    engine.peekBus(w.team).onFinish(handle=>oldEvents.push({team:w.team,handle}));
    void w.gate.promise.then(async()=>{
      await w.session.prompt(req.task);
      w.run={...w.run,status:"completed",result:w.session.getLastAssistantText()};
      w.completion.resolve(w.run);
    }).catch(w.completion.reject);
    return {run:w.run,completion:w.completion.promise};
  }},
  async get(id){return bySession.get(id)?.run??null;},
};
const reopenedGets=[];
const reopenedController={
  extensionRuntime:{async start(){throw Error("Reconnection must not launch or replay a worker");},
    async resume(){throw Error("Reconnection must not resume a worker");}},
  async get(id){
    reopenedGets.push(id);
    // Simulate a retained/orphan host projection with stale/wrong content.
    const w=bySession.get(id);
    return w?{...w.run,status:"aborted",result:"foreign-or-unproven-result"}:null;
  },
};
function setup(controller) {
  const host=createSubagentTeamHost(controller,{getContext:()=>({})});
  const callbacks=[];
  const original=host.onFinish.bind(host);
  host.onFinish=cb=>{callbacks.push(cb);return original(cb);};
  const defs=new Map(), events=new Map();
  const pi={registerTool:def=>defs.set(def.name,def),registerCommand(){},appendEntry(){},
    on(name,handler){events.set(name,[...(events.get(name)??[]),handler]);}};
  engine.createPiTeamExtension(pi,host,{getSessionInfo:()=>({sessionId:"lead",cwd})});
  return {
    callbacks,
    call:(name,params,signal)=>defs.get(name).execute("fixture",params,signal),
    async shutdown(){for(const handler of events.get("session_shutdown")??[]) await handler({type:"session_shutdown",reason:"quit"});},
  };
}
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r;};
const text=r=>JSON.stringify(r.content);
const pathOf=team=>join(engine.getTeamDir(team),"lifecycle.json");
const eventually=async(predicate,label)=>{
  const deadline=Date.now()+5000;
  while(Date.now()<deadline){if(await predicate())return;await new Promise(r=>setTimeout(r,10));}
  assert.fail(label);
};
const original=setup(initialController);
let reopened;
try {
  for (const w of workers) {
    ok(await original.call("team_create",{team_name:w.team,spawn:true,members:[
      {name:"alice",prompt:"offline fixture",model:w.model.provider+"/"+w.model.id},
    ]}));
  }
  const [confirmed,unknown]=workers;
  const beforeConfirmed=await engine.peekLifecycle(confirmed.team).get("alice");
  const beforeUnknown=await engine.peekLifecycle(unknown.team).get("alice");
  assert.ok(beforeConfirmed.executionId && beforeUnknown.executionId);
  assert.notEqual(beforeConfirmed.executionId,beforeUnknown.executionId);
  // Actual team_result(wait=true) observes only committed receipt, not bare
  // host callback. This also proves current-model output digest readback works.
  const wait=original.call("team_result",{team_name:confirmed.team,member:"alice",wait:true,timeout_ms:5000});
  confirmed.gate.resolve();
  const finished=ok(await wait);
  assert.match(text(finished),/历史完成回执 completed/);
  assert.match(text(finished),/private-fixture-output-recover-confirmed/);
  await eventually(()=>oldEvents.length===1,"no completion event");
  const receipt=oldEvents[0].handle;
  assert.equal(receipt.executionId,beforeConfirmed.executionId);
  const confirmedDisk=await readFile(pathOf(confirmed.team),"utf8");
  const unknownDisk=await readFile(pathOf(unknown.team),"utf8");
  const saved=JSON.parse(confirmedDisk).members.alice.completionReceipt;
  assert.equal(saved.executionId,beforeConfirmed.executionId);
  assert.equal(saved.status,"completed");
  assert.equal(saved.generation,beforeConfirmed.generation+1);
  assert.ok(saved.resultSha256);
  assert.ok(!confirmedDisk.includes("private-fixture-output"));
  assert.equal(JSON.parse(unknownDisk).members.alice.completionReceipt,undefined);

  // Drop extension and process-local bus/lifecycle instances; keep disk. An
  // actual worker turn finishes while there is no authorized listener.
  await original.shutdown();
  for(const team of teams){engine.dropBus(team);engine.dropLifecycle(team);}
  unknown.gate.resolve();
  await unknown.completion.promise;
  await new Promise(r=>setImmediate(r));
  assert.equal(await readFile(pathOf(unknown.team),"utf8"),unknownDisk);
  reopened=setup(reopenedController);
  const history=ok(await reopened.call("team_result",{team_name:confirmed.team,member:confirmed.session.sessionId,wait:true}));
  assert.match(text(history),/历史完成回执 completed/);
  assert.ok(!text(history).includes("foreign-or-unproven-result"));
  assert.ok(!text(history).includes("private-fixture-output"));
  const missing=ok(await reopened.call("team_result",{team_name:unknown.team,member:"alice"}));
  assert.match(text(missing),/完成回执未确认（unknown）/);
  assert.deepEqual(reopenedGets,[confirmed.session.sessionId]);

  const wrongTeam=ok(await reopened.call("team_result",{team_name:unknown.team,member:confirmed.session.sessionId}));
  assert.match(text(wrongTeam),/当前团队归属未确认，完成状态未知/);
  assert.deepEqual(reopenedGets,[confirmed.session.sessionId]);

  const recoveredEvents=[];
  for(const team of teams)engine.peekBus(team).onFinish(handle=>recoveredEvents.push(handle));
  // Copies (new object identity) of the recorded receipt or a foreign receipt
  // MUST NOT advance generation or notify a recovered team. Original closed
  // callbacks also cannot be revived, even if a caller reuses their identity.
  for(const cb of reopened.callbacks) {
    cb({...receipt});
    cb({...receipt,teamName:unknown.team,agentName:"alice",sessionId:unknown.session.sessionId,sessionFile:unknown.session.sessionFile});
  }
  for(const cb of original.callbacks) cb({
    sessionId:unknown.session.sessionId,sessionFile:unknown.session.sessionFile,teamName:unknown.team,
    agentName:"alice",executionId:beforeUnknown.executionId,status:"completed",result:"late",
  });
  await new Promise(r=>setTimeout(r,25));
  assert.deepEqual(recoveredEvents,[]);
  assert.equal(await readFile(pathOf(confirmed.team),"utf8"),confirmedDisk);
  assert.equal(await readFile(pathOf(unknown.team),"utf8"),unknownDisk);
  assert.equal(oldEvents.length,1);
  assert.equal(starts.length,2);
  assert.equal(workers.reduce((n,w)=>n+w.prompts,0),2);

  // Corruption is not permission to fall through to orphan status/readback.
  await reopened.shutdown();
  engine.dropBus(unknown.team);engine.dropLifecycle(unknown.team);
  const damaged=JSON.parse(unknownDisk);
  damaged.members.alice.completionReceipt={executionId:beforeConfirmed.executionId,status:"completed",generation:2,observedAt:Date.now()};
  await writeFile(pathOf(unknown.team),JSON.stringify(damaged));
  reopened=setup(reopenedController);
  const result=ok(await reopened.call("team_result",{team_name:unknown.team,member:"alice"}));
  assert.match(text(result),/完成回执未确认（unknown）/);
  assert.deepEqual(reopenedGets,[confirmed.session.sessionId]);
  console.log("two team restart: durable scoped receipt, unconfirmed remains unknown, no replay or re-dispatch");
} finally {
  await original.shutdown();
  await reopened?.shutdown();
  for(const w of workers){if(w.started){w.gate.resolve();await w.completion.promise.catch(()=>{});}w.session.dispose();}
  for(const team of teams){engine.dropBus(team);engine.dropLifecycle(team);}
}
