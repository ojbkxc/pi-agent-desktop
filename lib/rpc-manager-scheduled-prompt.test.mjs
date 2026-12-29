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
