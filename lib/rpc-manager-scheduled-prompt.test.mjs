import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test,{after} from "node:test";
import {createJiti} from "jiti";

const home=await mkdtemp(join(tmpdir(),"pi-scheduled-guard-")),oldAgent=process.env.PI_CODING_AGENT_DIR,oldTeams=process.env.PI_TEAM_DIR;
process.env.PI_CODING_AGENT_DIR=join(home,"agent");
process.env.PI_TEAM_DIR=join(home,"no-teams");
after(async()=>{
  if(oldAgent===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=oldAgent;
  if(oldTeams===undefined)delete process.env.PI_TEAM_DIR;else process.env.PI_TEAM_DIR=oldTeams;
  await rm(home,{recursive:true,force:true});
});
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {AgentSessionWrapper}=await jiti.import("./rpc-manager.ts");
const {deliverScheduledSessionPrompt}=await jiti.import("./agent-teams-unattended-runtime.ts");
const {ScheduledExecutionBlocked}=await jiti.import("./team-engine/scheduledPromptGuard.ts");
const makeInner=overrides=>({
  sessionId:"synthetic-scheduled",isBashRunning:false,isStreaming:false,isCompacting:false,
  extensionRunner:{},sessionManager:{getCwd:()=>home,getSessionName:()=>undefined,getEntries:()=>[]},
  systemPrompt:"",agent:{state:{}},getContextUsage:()=>null,getSteeringMessages:()=>[],getFollowUpMessages:()=>[],
  clearQueue:()=>({steering:[],followUp:[]}),subscribe:()=>()=>{},dispose(){},
  abort:async()=>{},...overrides,
});
const deps=wrapper=>({getSession:()=>wrapper,resolvePath:async()=>null,openSession:async()=>wrapper});
const guard=current=>({async verify(){if(!current())throw new ScheduledExecutionBlocked();},assertCurrent(){if(!current())throw new ScheduledExecutionBlocked();}});
const turn=()=>new Promise(resolve=>setImmediate(resolve));

test("real wrapper rechecks pending scheduled Goal after actual MCP preparation; manual prompt remains available",async t=>{
  let current=true;const entered=Promise.withResolvers(),release=Promise.withResolvers(),calls=[];
  const inner=makeInner({prompt(message,options){calls.push({message,options});options.preflightResult("started");return Promise.resolve();}});
  const wrapper=new AgentSessionWrapper(inner,{mcpHost:{prepareForPrompt:async()=>{entered.resolve();await release.promise;},dispose(){}}});
  t.after(()=>{release.resolve();wrapper.destroy();});
  const work=deliverScheduledSessionPrompt(inner.sessionId,"old objective",deps(wrapper),()=>current);
  await entered.promise;
  current=false;release.resolve();
  const result=await work;
  assert.equal(result.ok,false);assert.equal(result.blocked,true);assert.equal(calls.length,0);
  assert.equal(wrapper.isRunning(),false);
  await wrapper.send({type:"prompt",message:"ordinary manual message"});
  assert.equal(calls.length,1);assert.equal(calls[0].message,"ordinary manual message");
});

test("SDK start acknowledgement rechecks synchronous guard and requests abort before fake model start",async t=>{
  let current=true,aborted=false,modelStarts=0,aborts=0;
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  const inner=makeInner({async prompt(_message,opts){
    assert.equal(opts.streamingBehavior,undefined);assert.equal(opts.expandPromptTemplates,false);
    entered.resolve();await release.promise;opts.preflightResult("started");if(!aborted)modelStarts++;
  },async abort(){aborted=true;aborts++;}});
  const wrapper=new AgentSessionWrapper(inner);t.after(()=>{release.resolve();wrapper.destroy();});
  const result=wrapper.sendScheduledPrompt({type:"prompt",message:"scheduled",streamingBehavior:"followUp"},guard(()=>current));
  await entered.promise;current=false;release.resolve();
  await assert.rejects(result,{name:"ScheduledPromptOutcomeUncertain"});
  await turn();assert.equal(aborts,1);assert.equal(modelStarts,0);assert.equal(wrapper.isRunning(),false);
});

test("scheduled compaction refusal is not silently parked; ordinary prompt queue behavior is untouched",async t=>{
  let count=0;
  const inner=makeInner({async prompt(){count++;throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");}});
  const wrapper=new AgentSessionWrapper(inner);t.after(()=>wrapper.destroy());
  await assert.rejects(wrapper.sendScheduledPrompt({type:"prompt",message:"auto"},guard(()=>true)),{name:"ScheduledExecutionBlocked"});
  assert.equal(count,1);assert.equal(wrapper.parkedDuringCompaction.length,0);assert.equal(wrapper.isRunning(),false);
  inner.isCompacting=true;
  const ordinary=await wrapper.send({type:"prompt",message:"manual"});
  assert.deepEqual(ordinary,{queued:true});assert.equal(wrapper.parkedDuringCompaction.length,1);
});

test("SDK-handled automation is unknown rather than a falsely acknowledged model start",async t=>{
  const inner=makeInner({async prompt(_message,opts){opts.preflightResult("handled");}});
  const wrapper=new AgentSessionWrapper(inner);t.after(()=>wrapper.destroy());
  await assert.rejects(wrapper.sendScheduledPrompt({type:"prompt",message:"scheduled"},guard(()=>true)),{name:"ScheduledPromptOutcomeUncertain"});
  await turn();assert.equal(wrapper.isRunning(),false);
});

// This is actual pinned SDK behavior, independent of the wrapper mock above.
// The agent loop still calls its stream function after agent_start aborts.
// The default ModelRuntime must refuse before synthetic auth/transport.
// Custom extension stream functions need not have the same contract.
test("pinned SDK default model runtime refuses pre-aborted transport; non-aborted control reaches synthetic provider", async () => {
  const {runAgentLoop}=await import("../node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js");
  const {ModelRuntime}=await import("@earendil-works/pi-coding-agent");
  const {createModels,lazyStream}=await import("@earendil-works/pi-ai");
  const model={id:"fixture-model",provider:"fixture-provider",api:"openai-completions",name:"fixture",contextWindow:1000,maxTokens:100,reasoning:false,input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  for (const revoke of [true,false]) {
    const calls=[],controller=new AbortController();
    const models=createModels({authContext:{env:async()=>undefined,fileExists:async()=>false}});
    const runtime=Object.assign(Object.create(ModelRuntime.prototype),{models,config:{getProvider:()=>undefined},extensionProviders:new Map()});
    models.setProvider({id:model.provider,name:"fixture",auth:{apiKey:{resolve:async()=>{calls.push("auth");return {auth:{apiKey:"synthetic"},source:"fixture"};}}},getModels:()=>[model],streamSimple(_model,_context,options){
      calls.push({provider:true,aborted:options?.signal?.aborted});
      return lazyStream(model,async()=>{throw Error("fixture transport end");},undefined,options?.signal);
    }});
    const output=await runAgentLoop([{role:"user",content:"synthetic",timestamp:1}],{messages:[],tools:[]},{model,convertToLlm:messages=>messages},async event=>{
      if(revoke&&event.type==="agent_start")controller.abort();
    },controller.signal,async (current,context,options)=>{
      calls.push({streamFn:true,aborted:options.signal.aborted});
      return runtime.streamSimple(current,context,options);
    });
    assert.deepEqual(calls,revoke?[{streamFn:true,aborted:true}]:[{streamFn:true,aborted:false},"auth",{provider:true,aborted:false}]);
    assert.equal(output.at(-1)?.stopReason,revoke?"aborted":"error");
  }
});

// The default first transport check above does not establish the absence of
// all later paid effects. With an extension's supported warm override the
// pinned idle cache warmer can create a fresh, non-aborted signal. Keep this
// actual SDK regression visible until the SDK checks the source signal before
// arming the warmer. Never call a real model in this fixture.
test("SDK cache warmer must not schedule a fresh transport for a pre-aborted request", {todo:"Pinned pi-coding-agent 1.10.0 cache warmer can arm before the provider abort check; do not treat late cancellation as confirmed unsent"}, async () => {
  const {CacheWarmer}=await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js");
  const {lazyStream}=await import("@earendil-works/pi-ai");
  const source=new AbortController();source.abort();
  const calls=[];
  const model={id:"fixture",provider:"fixture",api:"openai-completions",promptCache:{short:60},cost:{input:100,output:1,cacheRead:0.01,cacheWrite:100}};
  const fakeRuntime={streamSimple(_model,_context,options){
    calls.push({signalAborted:options.signal.aborted,originalSignal:options.signal===source.signal,maxTokens:options.maxTokens});
    return lazyStream(model,async()=>{throw Error("fixture end");},undefined,options.signal);
  }};
  const warmer=new CacheWarmer(fakeRuntime,{getBranch:()=>[{type:"message",message:{role:"assistant",usage:{input:0,cacheRead:0,cacheWrite:0}}}]},()=>"idle",async()=>"warm");
  try{
    warmer.start({model,context:{messages:[]},options:{signal:source.signal,cacheRetention:"short"}},()=>true);
    const scheduled=Boolean(warmer.run);
    if(warmer.run){
      warmer.onAgentSettled();
      clearTimeout(warmer.run?.timer);
      if(warmer.run)await warmer.refresh(warmer.run);
    }
    assert.deepEqual({scheduled,calls},{scheduled:false,calls:[]});
  }finally{warmer.cancel();}
});

test("session-local suppression closes actual CacheWarmer admission without changing settings or other sessions",async()=>{
  const {CacheWarmer}=await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/cache-warmer.js");
  const {SettingsManager}=await import("@earendil-works/pi-coding-agent");
  const {lazyStream}=await import("@earendil-works/pi-ai");
  const {createScheduledCachePolicy}=await jiti.import("./team-engine/scheduledCachePolicy.ts");
  const base=SettingsManager.inMemory({cacheWarming:"idle"});
  const otherBase=SettingsManager.inMemory({cacheWarming:"idle"});
  const policy=createScheduledCachePolicy(base),other=createScheduledCachePolicy(otherBase);
  const getMode=policy.settingsManager.getCacheWarmingMode;
  const releaseOld=policy.suppress(),releaseNew=policy.suppress();
  releaseOld();releaseOld();
  assert.equal(getMode(), "off");
  assert.equal(policy.settingsManager.getCacheWarmingMode,getMode);
  assert.equal(base.getCacheWarmingMode(),"idle");
  assert.equal(other.settingsManager.getCacheWarmingMode(),"idle");
  const source=new AbortController();source.abort();
  const calls=[];
  const model={id:"fixture",provider:"fixture",api:"openai-completions",promptCache:{short:60},cost:{input:100,output:1,cacheRead:0.01,cacheWrite:100}};
  const fakeRuntime={streamSimple(_model,_context,options){
    calls.push({aborted:options.signal.aborted,original:options.signal===source.signal});
    return lazyStream(model,async()=>{throw Error("fixture end");},undefined,options.signal);
  }};
  const warmer=new CacheWarmer(fakeRuntime,{getBranch:()=>[{type:"message",message:{role:"assistant",usage:{input:0,cacheRead:0,cacheWrite:0}}}]},getMode,async()=>"warm");
  try{
    warmer.start({model,context:{messages:[]},options:{signal:source.signal,cacheRetention:"short"}},()=>true);
    assert.equal(warmer.run,undefined);
    assert.deepEqual(calls,[]);
    warmer.onAgentSettled();
    releaseNew();
    assert.equal(getMode(),"idle");
    assert.equal(warmer.run,undefined,"releasing exact suppression cannot restart the aborted warm");
    warmer.start({model,context:{messages:[]},options:{signal:new AbortController().signal,cacheRetention:"short"}},()=>true);
    assert.ok(warmer.run);
    warmer.onAgentSettled();
    clearTimeout(warmer.run?.timer);
    await warmer.refresh(warmer.run);
    assert.deepEqual(calls,[{aborted:false,original:false}]);
  }finally{warmer.cancel();releaseNew();}
});

test("wrapper suppression outlives rejected preflight and releases only on actual SDK promise settlement",async t=>{
  const mode={active:false,releases:0};
  const entered=Promise.withResolvers(),finish=Promise.withResolvers();
  const inner=makeInner({async prompt(_message,opts){
    opts.preflightResult("started");
    entered.resolve();await finish.promise;
  }});
  const wrapper=new AgentSessionWrapper(inner,{scheduledCachePolicy:{suppress(){
    mode.active=true;
    return ()=>{mode.active=false;mode.releases++;};
  }}});
  t.after(()=>{finish.resolve();wrapper.destroy();});
  const result=wrapper.sendScheduledPrompt({type:"prompt",message:"scheduled"},{
    async verify(){},assertCurrent(){},commitStart(){throw Error("revoked");},
  });
  await assert.rejects(result,{name:"ScheduledPromptOutcomeUncertain"});
  await entered.promise;
  assert.equal(mode.active,true);
  assert.equal(mode.releases,0);
  finish.resolve();await turn();
  assert.equal(mode.active,false);
  assert.equal(mode.releases,1);
});

test('Stop generation rejects old waiting RPC and cannot abort newer accepted prompt',async t=>{
 const entered=Promise.withResolvers(),releaseOld=Promise.withResolvers(),stopEntered=Promise.withResolvers(),releaseStop=Promise.withResolvers();
 const calls=[],abortTargets=[];let active=null;let firstAborted=false;
 const inner=makeInner({async prompt(message,opts){calls.push(message);if(message==='old SDK preflight'){entered.resolve();await releaseOld.promise;active=message;opts.preflightResult('started');assert.equal(firstAborted,true,'late exact started callback requests own abort');active=null;}else{active=message;opts.preflightResult('started');active=null;}},async abort(){abortTargets.push(active);if(active===null){stopEntered.resolve();await releaseStop.promise;}else if(active==='old SDK preflight')firstAborted=true;else assert.fail('stale stop aborted newer run');}});
 const wrapper=new AgentSessionWrapper(inner,{suppressCompletionNotifications:true});t.after(()=>{releaseOld.resolve();releaseStop.resolve();wrapper.destroy();});
 const old=wrapper.send({type:'prompt',message:'old SDK preflight'});await entered.promise;
 const stale=assert.rejects(wrapper.send({type:'prompt',message:'old waiting admission'}),/Stopped before prompt submission/);await turn();
 const stop=wrapper.send({type:'abort'});await stopEntered.promise;
 await assert.rejects(wrapper.send({type:'prompt',message:'new while Stop in flight'}),/Stopped before prompt submission/);
 releaseStop.resolve();await stop;
 const fresh=wrapper.send({type:'prompt',message:'fresh after Stop'});await turn();assert.deepEqual(calls,['old SDK preflight']);
 releaseOld.resolve();await old;await stale;await fresh;await turn();assert.deepEqual(calls,['old SDK preflight','fresh after Stop']);assert.deepEqual(abortTargets,[null,'old SDK preflight']);assert.equal(wrapper.isRunning(),false);
});

test('denied scoped Stop does not invalidate an already admitted SDK prompt',async t=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers();let aborted=0,started=0;
 const inner=makeInner({async prompt(_message,opts){entered.resolve();await release.promise;opts.preflightResult('started');started++;},async abort(){aborted++;}});
 const wrapper=new AgentSessionWrapper(inner,{suppressCompletionNotifications:true});t.after(()=>{release.resolve();wrapper.destroy();});
 const send=wrapper.send({type:'prompt',message:'original fixture'});await entered.promise;
 // Team-facing Stop does not own a concurrent admission or private queue.
 await assert.rejects(wrapper.send({type:'abort',preserveQueued:true}));
 release.resolve();await send;await turn();assert.equal(started,1);assert.equal(aborted,0);assert.equal(wrapper.isRunning(),false);
});

test('initial SDK compaction refusal after accepted Stop is not parked or auto-replayed',async t=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers();let calls=0;
 const error=new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
 const inner=makeInner({async prompt(){calls++;entered.resolve();await release.promise;throw error;}});
 const wrapper=new AgentSessionWrapper(inner,{suppressCompletionNotifications:true});t.after(()=>{release.resolve();wrapper.destroy();});
 const result=assert.rejects(wrapper.send({type:'prompt',message:'old fixture'}),/compaction is in progress/);await entered.promise;
 await wrapper.send({type:'abort'});release.resolve();await result;await turn();
 assert.equal(calls,1);assert.equal(wrapper.parkedDuringCompaction.length,0);assert.equal(wrapper.isRunning(),false);
});
