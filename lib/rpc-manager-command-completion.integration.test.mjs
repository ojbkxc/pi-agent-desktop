import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-command-completion-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { createScheduledCachePolicy } = await jiti.import("./team-engine/scheduledCachePolicy.ts");

test.after(() => rm(agentDir, { recursive: true, force: true }));

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(condition) {
  for (let i = 0; i < 200 && !condition(); i += 1) await nextTurn();
}

async function startSession(t, extension, {cachePolicy = false, sharedBaseSettings} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-web-command-completion-cwd-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const faux = fauxProvider({ models: [{ id: "faux-command-completion" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  if (cachePolicy) faux.getModel("faux-command-completion").promptCache = {short:60,long:60};
  modelRuntime.registerNativeProvider(faux.provider);
  const baseSettings = sharedBaseSettings ?? SettingsManager.inMemory({cacheWarming:"idle"});
  const scheduledCachePolicy = cachePolicy ? createScheduledCachePolicy(baseSettings) : undefined;
  const settingsManager = scheduledCachePolicy?.settingsManager ?? baseSettings;
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    extensionFactories: [extension],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel("faux-command-completion"),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    resourceLoader,
  });
  const completed = [];
  const events = [];
  const wrapper = new AgentSessionWrapper(session, {
    scheduledCachePolicy,
    onAgentRunComplete: (sessionId) => completed.push(sessionId),
  });
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.onEvent((event) => events.push(event.type));
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  return { faux, session, wrapper, completed, events, baseSettings, settingsManager };
}

// pi reports a command "handled" once its handler returns, and pi.sendUserMessage()
// does not wait: the run a command asks for starts after that.
test("pi's handled extension commands announce only the runs they start (#1345)", async (t) => {
  const { faux, session, wrapper, completed, events } = await startSession(t, (pi) => {
    pi.registerCommand("ps-probe", { handler: async () => {} });
    pi.registerCommand("ask", { handler: async (args) => pi.sendUserMessage(args) });
  });
  const count = (type) => events.filter((event) => event === type).length;
  const settled = async (runs) => {
    await waitFor(() => count("agent_settled") === runs && !wrapper.isRunning());
    await nextTurn();
  };

  await wrapper.send({ type: "prompt", message: "/ps-probe" });
  await wrapper.send({ type: "prompt", message: "/ps-probe" });
  await waitFor(() => count("prompt_done") === 2 && !wrapper.isRunning());
  await nextTurn();
  assert.equal(count("agent_start"), 0);
  assert.deepEqual(completed, []);

  faux.setResponses([fauxAssistantMessage([fauxText("done")])]);
  await wrapper.send({ type: "prompt", message: "/ask fix the test" });
  await settled(1);
  assert.deepEqual(completed, [session.sessionId]);

  faux.setResponses([fauxAssistantMessage([fauxText("again")])]);
  await wrapper.send({ type: "prompt", message: "plain prompt" });
  await settled(2);
  assert.deepEqual(completed, [session.sessionId, session.sessionId]);
});

test("actual app wrapper suppresses idle cache warming for a revoked scheduled SDK start, then restores manual mode",async t=>{
  const {faux,session,wrapper,baseSettings,settingsManager,events}=await startSession(t,(pi)=>{
    pi.on("cache_warming_decision",async()=>({action:"warm"}));
  },{cachePolicy:true});
  assert.equal(baseSettings.getCacheWarmingMode(),"idle");
  faux.setResponses([fauxAssistantMessage([fauxText("manual response")])]);
  const before=faux.state.callCount;
  let starts=0;
  const result=wrapper.sendScheduledPrompt({type:"prompt",message:"revoked scheduled fixture"},{
    async verify(){},assertCurrent(){},commitStart(){starts++;throw Error("revoked exact start");},
  });
  await assert.rejects(result,{name:"ScheduledPromptOutcomeUncertain"});
  for(let i=0;i<200&&wrapper.isRunning();i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(starts,1);
  assert.equal(wrapper.isRunning(),false);
  assert.equal(faux.state.callCount,before);
  assert.equal(session.cacheWarmingStatus.state,"inactive");
  assert.equal(session.cacheWarmingStatus.reason,"cache warming disabled");
  assert.equal(settingsManager.getCacheWarmingMode(),"idle");
  assert.equal(baseSettings.getCacheWarmingMode(),"idle");
  await wrapper.send({type:"prompt",message:"normal manual fixture"});
  for(let i=0;i<200&&wrapper.isRunning();i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(wrapper.isRunning(),false);
  assert.ok(faux.state.callCount>before);
  assert.ok(events.includes("agent_settled"));
  assert.notEqual(session.cacheWarmingStatus.reason,"cache warming disabled");
});

test("task polling during a handled command cannot manufacture a completed run", async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { wrapper, faux, session, completed, events } = await startSession(t, (pi) => {
    pi.registerCommand("slow-no-run", { handler: async () => {
      entered.resolve();
      await release.promise;
    } });
  });
  t.after(() => release.resolve());
  const send = wrapper.send({ type: "prompt", message: "/slow-no-run" });
  await entered.promise;
  const during = wrapper.getTaskSnapshot();
  assert.equal(during.running, true);
  assert.equal(typeof during.runStartedAt, "number");
  assert.equal(events.includes("agent_start"), false);
  release.resolve();
  await send;
  await waitFor(() => events.includes("prompt_done") && !wrapper.isRunning());
  await nextTurn();
  assert.equal(wrapper.isRunning(), false);
  assert.equal(events.includes("agent_start"), false);
  assert.equal(wrapper.getTaskSnapshot().lastRun, null);
  assert.deepEqual(completed, []);

  faux.setResponses([fauxAssistantMessage([fauxText("real run")])]);
  await wrapper.send({ type: "prompt", message: "normal fixture" });
  await waitFor(() => events.includes("agent_settled") && !wrapper.isRunning());
  await nextTurn();
  assert.equal(events.filter((event) => event === "agent_start").length, 1);
  assert.equal(wrapper.getTaskSnapshot().lastRun?.outcome.status, "done");
  assert.deepEqual(completed, [session.sessionId]);
});

for(const hook of ['input','before_agent_start'])test('Stop during deferred SDK '+hook+' prevents late model/cache start',async t=>{
 const entered=Promise.withResolvers(),release=Promise.withResolvers();let block=true;
 const {wrapper,session,faux,baseSettings,settingsManager,events}=await startSession(t,pi=>{
  pi.on(hook,async()=>{if(block){entered.resolve();await release.promise;}return hook==='input'?{action:'continue'}:undefined;});
  pi.on('cache_warming_decision',async()=>({action:'warm'}));
 },{cachePolicy:true});
 t.after(()=>release.resolve());const settled=[];wrapper.onEvent(e=>{if(e.type==='agent_settled')settled.push(e.aborted);});
 faux.setResponses([fauxAssistantMessage([fauxText('ordinary control')])]);const before=faux.state.callCount;
 const send=wrapper.send({type:'prompt',message:'stopped fixture'});await entered.promise;
 let stopped=false;const stop=wrapper.send({type:'abort'}).then(()=>{stopped=true;});await nextTurn();await nextTurn();
 if(hook==='input'){await stop;assert.equal(stopped,true);assert.equal(session.isIdle,true);}else{assert.equal(stopped,false);assert.equal(session.isIdle,false);}
 block=false;release.resolve();await send;await stop;await waitFor(()=>!wrapper.isRunning());assert.equal(wrapper.isRunning(),false);
 // Inspect actual pinned SDK warmer; any armed invocation reaches only faux transport.
 const warmer=session._cacheWarmer,armed=warmer.run;if(armed){clearTimeout(armed.timer);await warmer.refresh(armed);}
 assert.equal(faux.state.callCount,before);assert.equal(armed,undefined);assert.deepEqual(settled,[true]);assert.ok(events.includes('agent_start'));assert.equal(session.cacheWarmingStatus.reason,'cache warming disabled');
 assert.equal(baseSettings.getCacheWarmingMode(),'idle');assert.equal(settingsManager.getCacheWarmingMode(),'idle');
 faux.setResponses([fauxAssistantMessage([fauxText('ordinary control')])]);await wrapper.send({type:'prompt',message:'new ordinary fixture'});await waitFor(()=>!wrapper.isRunning());assert.equal(wrapper.isRunning(),false);assert.equal(faux.state.callCount,before+1);assert.deepEqual(settled,[true,false]);assert.notEqual(session.cacheWarmingStatus.reason,'cache warming disabled');
});

for(const phase of ['scheduled','decision'])test('Stop cancels existing idle cache warming: '+phase,async t=>{
 const entered=Promise.withResolvers(), release=Promise.withResolvers();
 const first=await startSession(t,pi=>{pi.on('cache_warming_decision',async()=>{if(phase==='decision'){entered.resolve();await release.promise;}return{action:'warm'};});},{cachePolicy:true});
 const second=await startSession(t,pi=>{pi.on('cache_warming_decision',async()=>({action:'warm'}));},{cachePolicy:true,sharedBaseSettings:first.baseSettings});
 const {wrapper,session,faux,baseSettings,settingsManager}=first;
 const baseSet=baseSettings.setCacheWarmingMode.bind(baseSettings),writes=[];
 baseSettings.setCacheWarmingMode=(mode)=>{writes.push(mode);baseSet(mode);};
 const ordinary=async fixture=>{fixture.faux.setResponses([fauxAssistantMessage([fauxText('ordinary control')])]);await fixture.wrapper.send({type:'prompt',message:'ordinary fixture'});await waitFor(()=>!fixture.wrapper.isRunning());assert.equal(fixture.wrapper.isRunning(),false);};
 let pending;
 try{
  await ordinary(first);await ordinary(second);
  const warmer=session._cacheWarmer,old=warmer.run,otherWarmer=second.session._cacheWarmer,other=otherWarmer.run;
  assert.ok(old);assert.ok(other);assert.equal(old.phase,'idle');assert.equal(other.phase,'idle');
  clearTimeout(old.timer);clearTimeout(other.timer);
  if(phase==='decision'){pending=warmer.refresh(old);await entered.promise;}
  await wrapper.send({type:'abort'});
  release.resolve();if(pending)await pending;else await warmer.refresh(old);
  assert.equal(faux.state.callCount,1,'Stop must prevent the next previously armed warm transport');
  assert.equal(warmer.run,undefined);assert.equal(old.controller.signal.aborted,true);
  assert.equal(baseSettings.getCacheWarmingMode(),'idle');assert.equal(settingsManager.getCacheWarmingMode(),'idle');assert.deepEqual(writes,[]);
  assert.equal(otherWarmer.run,other);assert.equal(other.controller.signal.aborted,false);assert.equal(second.settingsManager.getCacheWarmingMode(),'idle');
  second.faux.setResponses([fauxAssistantMessage([fauxText('unrelated warm control')])]);await otherWarmer.refresh(other);assert.equal(second.faux.state.callCount,2);
  await ordinary(first);assert.equal(faux.state.callCount,2);assert.ok(warmer.run);assert.notEqual(warmer.run,old);
  assert.deepEqual(writes,[]);session.setCacheWarmingMode('off');assert.deepEqual(writes,['off']);assert.equal(baseSettings.getCacheWarmingMode(),'off');assert.equal(warmer.run,undefined);
 }finally{release.resolve();if(pending)await pending;}
});

for(const type of ['steer','follow_up'])test('known pinned SDK legacy queue custody limitation: late '+type+' can survive Stop',async t=>{
 const entered=Promise.withResolvers(), release=Promise.withResolvers();
 const {wrapper,session,faux}=await startSession(t,pi=>{pi.on('input',async e=>{if(e.text==='stale legacy fixture'){entered.resolve();await release.promise;}return{action:'continue'};});});
 t.after(()=>release.resolve());
 faux.setResponses([fauxAssistantMessage([fauxText('new fixture response')]),fauxAssistantMessage([fauxText('unexpected queued response')])]);
 const old=wrapper.send({type,message:'stale legacy fixture'});await entered.promise;
 assert.equal(await wrapper.send({type:'abort'}),null);assert.equal(session.pendingMessageCount,0);assert.equal(wrapper.isRunning(),false);assert.equal(faux.state.callCount,0);
 release.resolve();await old;
 assert.equal(session.isIdle,true);assert.equal(session.pendingMessageCount,1);assert.equal(session.agent.hasQueuedMessages(),true);
 assert.deepEqual(type==='steer'?session.getSteeringMessages():session.getFollowUpMessages(),['stale legacy fixture']);
 await wrapper.send({type:'prompt',message:'new explicit fixture'});await waitFor(()=>!wrapper.isRunning());assert.equal(wrapper.isRunning(),false);
 const users=session.messages.filter(m=>m.role==='user').map(m=>Array.isArray(m.content)?m.content.filter(c=>c.type==='text').map(c=>c.text).join(''):m.content);
 assert.deepEqual(users,['new explicit fixture','stale legacy fixture']);assert.equal(faux.state.callCount,type==='steer'?1:2);assert.equal(session.agent.hasQueuedMessages(),false);
 // Exact observed limitation, NOT desired behavior. Invert after real cancellable
 // native queue admission and exact custody transfer are available.
});

test("owned input boundary fences preparation, but reports actual late SDK acceptance after invocation",async t=>{
 const {createOwnedInputAttempt}=await jiti.import("./owned-input-admission.ts");
 const prepEntered=Promise.withResolvers(),prepRelease=Promise.withResolvers(),sdkEntered=Promise.withResolvers(),sdkRelease=Promise.withResolvers();
 const {session,faux}=await startSession(t,pi=>{pi.on("input",async event=>{if(event.text==="late normalized fixture"){sdkEntered.resolve();await sdkRelease.promise;}return{action:"continue"};});});
 t.after(()=>{prepRelease.resolve();sdkRelease.resolve();});
 let generation=0,invocations=0;const claimed=new Set();
 const ticket=id=>({sessionId:session.sessionId,incarnationId:"fixture-incarnation",generation,messageId:id,delivery:"followUp"});
 const isCurrent=key=>key.sessionId===session.sessionId&&key.incarnationId==="fixture-incarnation"&&key.generation===generation&&key.delivery==="followUp";
 const claim=key=>{const id=JSON.stringify(key);if(!isCurrent(key)||claimed.has(id))return false;claimed.add(id);return true;};
 const invoke=(input,accept,pinned)=>{invocations++;return session.prompt(input.text,{source:"rpc",expandPromptTemplates:false,streamingBehavior:pinned.delivery,images:input.attachments.map(({type,data,mimeType})=>({type,data,mimeType})),preflightResult:accept});};
 // Only fixture-owned SDK direct calls; idle prompt is not legacy queue semantics.
 const old=createOwnedInputAttempt(ticket("old"),{id:"old",message:"original not sent"}).run({isCurrent,claim,invoke,normalize:async input=>{prepEntered.resolve();await prepRelease.promise;return{...input,text:"old normalized fixture"};}});
 await prepEntered.promise;generation++;prepRelease.resolve();const cancelled=await old;assert.equal(cancelled.status,"confirmed_unsent");assert.equal(invocations,0);assert.equal(faux.state.callCount,0);assert.equal(claimed.size,0);
 faux.setResponses([fauxAssistantMessage([fauxText("late actual SDK response")])]);
 const late=createOwnedInputAttempt(ticket("late"),{id:"late",message:"original late fixture"}).run({isCurrent,claim,invoke,normalize:async input=>({...input,text:"late normalized fixture"})});
 await sdkEntered.promise;assert.equal(invocations,1);assert.equal(faux.state.callCount,0);generation++;sdkRelease.resolve();const observed=await late;
 assert.equal(observed.status,"accepted");assert.equal(observed.disposition,"started");assert.equal(observed.scopeCurrent,false);assert.equal(observed.sdkSettlement,"resolved");assert.equal(faux.state.callCount,1);
 faux.setResponses([fauxAssistantMessage([fauxText("fresh ordinary fixture")])]);
 const fresh=await createOwnedInputAttempt(ticket("fresh"),{id:"fresh",message:"fresh explicit fixture"}).run({isCurrent,claim,invoke,normalize:async i=>i});assert.equal(fresh.status,"accepted");assert.equal(fresh.scopeCurrent,true);assert.equal(faux.state.callCount,2);assert.equal(invocations,2);
});
