import test from 'node:test';
import assert from 'node:assert/strict';
import {createJiti} from 'jiti';
import {ModelRuntime} from '@earendil-works/pi-coding-agent';
import {AuthStorage} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js';
import {fauxProvider} from '@earendil-works/pi-ai';
import {createHash} from 'node:crypto';
import {readdir,stat} from 'node:fs/promises';
import {dirname} from 'node:path';
import {buildPrivateOwnedSdkArtifact,importPrivateOwnedSdkArtifact} from '../scripts/fixtures/private-owned-sdk-artifact.mjs';
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {createLocalRpcSessionStarter}=await jiti.import('./local-rpc-session-starter.ts');
const sha=x=>createHash('sha256').update(x).digest('hex');
test('local RPC startup uses actual app factory and owned wrapper without stable registry or provider effects',{timeout:90000},async t=>{
 const opt={optIn:'fixed-synthetic-fixture'},artifact=await buildPrivateOwnedSdkArtifact(t,opt),owned=await importPrivateOwnedSdkArtifact(t,artifact,opt);
 const faux=fauxProvider({models:[{id:'fixture-model',input:['text','image']}]});faux.setResponses([()=>{throw Error('provider forbidden');}]);
 const modelRuntime=await ModelRuntime.create({credentials:AuthStorage.inMemory(),modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
 modelRuntime.registerNativeProvider(faux.provider);
 const model=faux.getModel('fixture-model'),ref={provider:model.provider,modelId:model.id};
 const names=['__piSessions','__piStartLocks','__piStartRegisteredIds','__piStartingSessionCwds','__piComposerQueues','__piSessionListGeneration','__piSessionPathCache','__piPathToSessionIdCache'];
 const snapshot=names.map(n=>[n,globalThis[n],globalThis[n] instanceof Map?[...globalThis[n]]:null]);
 const verifyGlobal=()=>{for(const [name,obj,rows]of snapshot){assert.equal(globalThis[name],obj,name);if(rows)assert.deepEqual([...obj],rows,name);}};
 await assert.rejects(createLocalRpcSessionStarter({sessionProvider:owned,modelRuntime}),/opt-in/);
 await assert.rejects(createLocalRpcSessionStarter({...opt,sessionProvider:{},modelRuntime}),/invalid local RPC/i);
 let services=0,sessions=0;
 const sessionProvider={async createAgentSessionServices(o){services++;assert.equal(o.modelRuntime,modelRuntime);assert.equal(o.resourceLoaderOptions.noContextFiles,true);return owned.createAgentSessionServices(o);},async createAgentSessionFromServices(o){sessions++;return owned.createAgentSessionFromServices(o);}};
 const starter=await createLocalRpcSessionStarter({...opt,sessionProvider,modelRuntime});t.after(()=>starter.close());
 await assert.rejects(starter.startNew({...ref,modelId:'fixture-unknown'}),/exact model unavailable/i);
 const {session:wrapper,realSessionId}=await starter.startNew(ref);
 assert.equal(services,1);assert.equal(sessions,1);assert.ok(wrapper.inner instanceof owned.AgentSession);assert.ok(wrapper.inner.agent instanceof owned.Agent);
 assert.equal(wrapper.inner.modelRuntime,modelRuntime);assert.equal(wrapper.sessionFile,'');assert.equal(starter.getOwnSession(realSessionId),wrapper);assert.equal(starter.getOwnSession('foreign-session'),undefined);assert.equal(wrapper.inner.getActiveToolNames().length,0);
 const root=dirname(wrapper.cwd);assert.deepEqual((await readdir(root)).sort(),['agent','workspace']);assert.deepEqual(await readdir(wrapper.cwd),[]);
 const state=await wrapper.send({type:'get_state'});assert.equal(state.ownedNativeQueueCaptureObserved,true);assert.equal(state.sessionId,realSessionId);assert.equal(state.sessionFile,'');assert.deepEqual(state.model,{id:model.id,provider:model.provider});assert.equal(state.isRunning,false);
 for(const type of ['prompt','steer','follow_up','queue_composer','bash','fork','clone','set_model','abort'])await assert.rejects(wrapper.send({type,message:'fixture forbidden'}),/Local development RPC commands/);
 const spec=n=>({ticketId:'fixture-rpc-'+n,proofSha256:sha('fixture-rpc-'+n),signal:new AbortController().signal,authorize:()=>true,onReceipt:()=>{}});
 await wrapper.inner.steer('fixture equal',[],{queueAdmission:spec(1)});await wrapper.inner.followUp('fixture equal',[],{queueAdmission:spec(2)});
 const queued=await wrapper.send({type:'get_state'});assert.deepEqual(queued.queuedMessages.steering,['fixture equal']);assert.deepEqual(queued.queuedMessages.followUp,['fixture equal']);
 const capture=wrapper.inner.beginOwnedQueueCapture();assert.equal(capture.status,'captured');assert.notEqual(capture.steering[0].queueRowId,capture.followUp[0].queueRowId);assert.equal(wrapper.inner.compareExtractOwnedQueue(capture).status,'extracted');
 assert.equal((await wrapper.send({type:'get_state'})).queuedMessages.steering.length,0);assert.equal(faux.state.callCount,0);verifyGlobal();
 await starter.close();assert.equal(starter.getOwnSession(realSessionId),undefined);await assert.rejects(stat(root),e=>e.code==='ENOENT');await assert.rejects(starter.startNew(ref),/scope closed/i);await assert.rejects(wrapper.send({type:'get_state'}),/beyond live state/);verifyGlobal();
 const fault=new Error('fixture private construction refused');
 const rejected=await createLocalRpcSessionStarter({...opt,modelRuntime,sessionProvider:{async createAgentSessionServices(){throw fault;},async createAgentSessionFromServices(){assert.fail('must not continue');}}});
 try{await assert.rejects(rejected.startNew(ref),e=>e===fault);}finally{await rejected.close();}
 assert.equal(faux.state.callCount,0);verifyGlobal();
 let release;const held=new Promise(resolve=>{release=resolve;});let entered;const started=new Promise(resolve=>{entered=resolve;});let scopeRoot;
 const closing=await createLocalRpcSessionStarter({...opt,modelRuntime,sessionProvider:{
   async createAgentSessionServices(o){scopeRoot=dirname(o.cwd);entered();await held;return owned.createAgentSessionServices(o);},
   async createAgentSessionFromServices(o){return owned.createAgentSessionFromServices(o);},
 }});
 const inflight=closing.startNew(ref);const refused=assert.rejects(inflight,/scope closed or duplicate/);await started;const closed=closing.close();release();await refused;await closed;
 await assert.rejects(stat(scopeRoot),e=>e.code==='ENOENT');assert.equal(faux.state.callCount,0);verifyGlobal();
});
