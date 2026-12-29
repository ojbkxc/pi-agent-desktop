// Real registered extension, real built-in TeamHost wrapper, real engine
// state/bus, real Pi SDK session with in-process faux models. Controller launch
// is synthetic (no user profile, network, external process or credential).
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
const home=process.env.PI_AGENT_HOME;
const agentDir=process.env.PI_CODING_AGENT_DIR;
assert.ok(home && agentDir && process.env.PI_TEAM_DIR && process.env.PI_OFFLINE==="1");
assert.equal(process.env.OPENAI_API_KEY,undefined);
assert.equal(process.env.ANTHROPIC_API_KEY,undefined);
assert.equal(process.env.PI_TEAM_NAME,undefined,"ordinary lead has no team identity");
globalThis.fetch=async()=>{throw Error("Network fetch forbidden");};
const {fauxAssistantMessage,fauxProvider,fauxText}=await import("@earendil-works/pi-ai");
const {createAgentSessionFromServices,createAgentSessionServices,ModelRuntime,SessionManager,SettingsManager}
  =await import("@earendil-works/pi-coding-agent");
const {createJiti}=await import("jiti");
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const engine=await jiti.import("../../lib/team-engine/index.ts");
const {createSubagentTeamHost}=await jiti.import("../../lib/pi-team-host.ts");
const cwd=join(home,"project");
await mkdir(cwd);
const faux=fauxProvider({provider:"extension-offline",models:[{id:"fixture",name:"Faux model"}]});
const model=faux.getModel("fixture");
const modelRuntime=await ModelRuntime.create({authPath:join(agentDir,"auth.json"),modelsPath:null,refreshOnCreate:false});
modelRuntime.registerNativeProvider(faux.provider);
const services=await createAgentSessionServices({
  cwd,agentDir,modelRuntime,settingsManager:SettingsManager.inMemory(),
  resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true},
});
const workers=[];
const bySession=new Map();
const busEvents=[];
let listeners=0;
const callbacks=[];
const stopped=[];
const leadInfo={sessionId:"ordinary-lead",providerId:model.provider,modelId:model.id,cwd};

const controller={
  extensionRuntime:{
    async start(req){
      assert.equal(req.model,model.provider+"/"+model.id);
      assert.equal(req.agentName,"alice");
      const {session}=await createAgentSessionFromServices({
        services,sessionManager:SessionManager.create(cwd,join(agentDir,"sessions")),model,
      });
      const run={sessionId:session.sessionId,sessionPath:session.sessionFile,status:"running",description:req.description};
      const gate=Promise.withResolvers();
      const result=Promise.withResolvers();
      const w={team:req.teamName,name:req.agentName,run,session,gate,result,bus:engine.peekBus(req.teamName)};
      assert.ok(w.bus,"launch has current team bus");
      w.bus.onFinish(handle=>busEvents.push({team:w.team,bus:w.bus,handle}));
      workers.push(w);
      bySession.set(run.sessionId,w);
      const finish=async()=>{
        const expected="result-"+w.team+"-"+workers.indexOf(w);
        faux.setResponses([fauxAssistantMessage([fauxText(expected)])]);
        await session.prompt(req.task);
        assert.equal(session.getLastAssistantText(),expected);
        w.run={...run,status:"completed",result:expected};
        result.resolve(w.run);
        return w.run;
      };
      if (req.task==="early completion") {
        // Already-resolved completion emits from attach() before launchMember
        // can adopt. The registered extension must buffer the scoped receipt.
        await finish();
      } else {
        void gate.promise.then(finish).catch(result.reject);
      }
      return {run,completion:result.promise};
    },
  },
  async get(id){return bySession.get(id)?.run??null;},
  async abort(id){stopped.push(id);},
};
function setupExtension() {
  const host=createSubagentTeamHost(controller,{getContext:()=>({})});
  const original=host.onFinish.bind(host);
  host.onFinish=(listener)=>{
    listeners++;
    callbacks.push(listener);
    const off=original(listener);
    let removed=false;
    return ()=>{if(!removed){removed=true;listeners--;off();}};
  };
  const defs=new Map();
  const events=new Map();
  const pi={registerTool:def=>defs.set(def.name,def),registerCommand(){},appendEntry(){},
    on(name,handler){events.set(name,[...(events.get(name)??[]),handler]);}};
  engine.createPiTeamExtension(pi,host,{getSessionInfo:()=>leadInfo});
  return {
    tool:(name,params,signal)=>defs.get(name).execute("fixture-tool",params,signal),
    shutdown:async()=>{for(const h of events.get("session_shutdown")??[])await h({type:"session_shutdown",reason:"quit"});},
  };
}
const ok=r=>{assert.notEqual(r.isError,true,JSON.stringify(r));return r;};
const read=(r)=>JSON.stringify(r.content);
const create=(ext,team,prompt,spawn=true)=>ext.tool("team_create",{team_name:team,spawn,members:[
  {name:"alice",prompt,model:model.provider+"/"+model.id},
]});
const eventually=async(predicate,label)=>{
  const deadline=Date.now()+5000;
  while(Date.now()<deadline){if(await predicate())return;await new Promise(r=>setTimeout(r,10));}
  assert.fail(label);
};
const ext=setupExtension();
const alpha="fixture-alpha";
const beta="fixture-beta";
try {
  assert.equal(listeners,0);
  ok(await create(ext,alpha,"early completion"));
  assert.equal(listeners,1);
  const early=workers[0];
  assert.equal(busEvents.filter(e=>e.bus===early.bus).length,1);
  assert.equal(busEvents[0].handle.sessionId,early.session.sessionId);
  assert.equal((await engine.peekLifecycle(alpha).get("alice")).generation,2);
  assert.match(read(ok(await ext.tool("team_result",{team_name:alpha,member:"alice"}))),/result-fixture-alpha-0/);
  // Reading the team repeatedly must never duplicate subscriptions.
  ok(await ext.tool("team_status",{team_name:alpha}));
  assert.equal(listeners,1);

  ok(await create(ext,beta,"late completion"));
  assert.equal(listeners,2);
  const oldBeta=workers[1];
  const abort=new AbortController();
  const waiting=Promise.withResolvers();
  const originalAdd=abort.signal.addEventListener.bind(abort.signal);
  abort.signal.addEventListener=(...args)=>{originalAdd(...args);waiting.resolve();};
  const pendingWait=ext.tool("team_wait",{team_name:beta,recipient:"alice",timeout_ms:5000},abort.signal);
  await waiting.promise; // actual bus.wait installed its waiter synchronously after this
  oldBeta.gate.resolve();
  assert.match(read(ok(await pendingWait)),/result-fixture-beta-1/);
  assert.equal(busEvents.filter(e=>e.bus===oldBeta.bus).length,1);
  assert.equal(busEvents.filter(e=>e.bus===early.bus).length,1);
  assert.equal((await engine.peekLifecycle(beta).get("alice")).generation,2);

  // Delete and recreate the same team name in the same extension instance.
  // The old registry and listeners cannot be reused or recreate its files.
  ok(await ext.tool("team_delete",{team_name:beta}));
  assert.equal(listeners,1);
  assert.equal(engine.peekBus(beta),undefined);
  ok(await create(ext,beta,"late retired completion"));
  const retired=workers[2];
  const staleCallback=callbacks.at(-1);
  ok(await ext.tool("team_delete",{team_name:beta}));
  assert.equal(listeners,1);
  ok(await create(ext,beta,"replacement completion"));
  const replacement=workers[3];
  assert.notEqual(retired.bus,replacement.bus);
  assert.equal(listeners,2);
  // Even a callback that escaped an unsubscribe cannot emit into the new
  // incarnation (use a valid replacement identity to exercise the token).
  staleCallback({...replacement.run,sessionFile:replacement.session.sessionFile,teamName:beta,agentName:"alice",status:"completed",result:"stale callback"});
  retired.gate.resolve();
  await retired.result.promise;
  await new Promise(r=>setImmediate(r));
  assert.equal(busEvents.filter(e=>e.bus===retired.bus).length,0);
  assert.equal(busEvents.filter(e=>e.bus===replacement.bus).length,0);
  assert.equal((await engine.peekLifecycle(beta).get("alice")).sessionId,replacement.session.sessionId);
  replacement.gate.resolve();
  await eventually(()=>busEvents.filter(e=>e.bus===replacement.bus).length===1,"replacement result absent");
  assert.equal((await engine.peekLifecycle(beta).get("alice")).generation,2);

  // The plan launch path must bind before starting too, without generating
  // a second subscription after idempotent launch.
  ok(await ext.tool("team_delete",{team_name:alpha}));
  ok(await create(ext,alpha,"unused draft",false));
  const plan=(operation,extra={})=>ext.tool("team_plan",{team_name:alpha,operation,...extra});
  ok(await plan("submit",{plan:{
    members:[{id:"m1",name:"alice",agent_type:"worker",prompt:"early completion",provider_id:model.provider,model_id:model.id}],
    tasks:[{id:"t1",subject:"test",owner_id:"m1"}],
  }}));
  ok(await plan("approve",{request_id:"fixture-approved"}));
  ok(await plan("launch"));
  const planned=workers.at(-1);
  assert.equal(planned.team,alpha);
  assert.equal(busEvents.filter(e=>e.bus===planned.bus).length,1);
  assert.equal((await engine.peekLifecycle(alpha).get("alice")).generation,2);
  const count=workers.length;
  ok(await plan("launch"));
  assert.equal(workers.length,count);
  assert.equal(listeners,2);

  // A captured stale callback after shutdown is not permitted to mutate
  // a current member or resurrect its subscription.
  ok(await ext.tool("team_delete",{team_name:beta}));
  ok(await create(ext,beta,"after shutdown"));
  const afterShutdown=workers.at(-1);
  assert.equal(listeners,2);
  const closedCallback=callbacks.at(-1);
  await ext.shutdown();
  assert.equal(listeners,0);
  closedCallback({...afterShutdown.run,sessionFile:afterShutdown.session.sessionFile,teamName:beta,agentName:"alice",status:"completed",result:"stale shutdown"});
  afterShutdown.gate.resolve();
  await afterShutdown.result.promise;
  await new Promise(r=>setImmediate(r));
  assert.equal(busEvents.filter(e=>e.bus===afterShutdown.bus).length,0);
  assert.equal((await engine.peekLifecycle(beta).get("alice")).generation,1);
  await ext.shutdown();
  assert.equal(listeners,0);
  assert.ok(stopped.includes(retired.session.sessionId));
  console.log("real extension launch and completion: early, awaited, reuse, shutdown");
} finally {
  await ext.shutdown();
  for(const w of workers) { w.gate.resolve(); await w.result.promise.catch(()=>{}); w.session.dispose(); }
  for(const team of [alpha,beta]) { engine.dropBus(team); engine.dropLifecycle(team); }
}
