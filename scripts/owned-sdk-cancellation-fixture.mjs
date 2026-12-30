// Fixed private synthetic cancellation and explicit subsequent request, never a real provider.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,readFile,readdir,lstat,realpath} from 'node:fs/promises';
import {join,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {exactFixtureText} from './owned-sdk-loopback-fixture.mjs';
const firstPrompt='fixture cancellation request',partial='fixture partial',secondPrompt='fixture separate control',reply='fixture fresh done',fixtureKey='synthetic-not-a-real-key';
async function createOwnedCancelTrap(){
 let phase='fresh',connections=0,requests=0,accepted=0,invalid=0,finished=0,firstClosed=false,firstFinished=false,resolveClosed;
 const closed=new Promise(ok=>resolveClosed=ok);
 const server=createServer(async(req,res)=>{
  requests++;const deny=()=>{invalid++;if(!res.headersSent)res.writeHead(400);res.end();};
  if(!((phase==='first'&&requests===1)||(phase==='control'&&requests===2))||req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers.authorization!=='Bearer '+fixtureKey||!/^application\/json(?:;|$)/i.test(req.headers['content-type']??'')){deny();return;}
  req.setTimeout(5000,()=>req.destroy());
  let body;try{const chunks=[];let total=0;for await(const part of req){total+=part.length;if(total>256*1024){invalid++;req.destroy();return;}chunks.push(part);}body=JSON.parse(Buffer.concat(chunks));}catch{if(!res.destroyed)deny();else invalid++;return;}
  const messages=Array.isArray(body?.messages)?body.messages.filter(m=>m?.role!=='system'):[];
  const expected=phase==='first'?[firstPrompt]:[firstPrompt,secondPrompt];
  if(body?.model!=='plain'||body.stream!==true||!Array.isArray(body.messages)||(body.tools!==undefined&&(!Array.isArray(body.tools)||body.tools.length!==0))||messages.length!==expected.length||messages.some((m,i)=>m?.role!=='user'||exactFixtureText(m.content)!==expected[i])){deny();return;}
  accepted++;const first=phase==='first';
  if(first){res.once('finish',()=>firstFinished=true);res.once('close',()=>{firstClosed=true;resolveClosed();});}
  else res.once('finish',()=>finished++);
  res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  const frame=(choices,usage)=>res.write('data: '+JSON.stringify({id:first?'fixture-r51-1':'fixture-r51-2',object:'chat.completion.chunk',created:1,model:'plain',choices,...(usage?{usage}:{})})+'\n\n');
  frame([{index:0,delta:{role:'assistant',content:first?partial:reply},finish_reason:null}]);
  if(first){res.setTimeout(10000,()=>{invalid++;res.destroy();});return;}
  frame([{index:0,delta:{},finish_reason:'stop'}]);frame([],{prompt_tokens:9,completion_tokens:3,total_tokens:12});res.end('data: [DONE]\n\n');
 });
 server.on('connection',()=>connections++);
 await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
 return {url:'http://127.0.0.1:'+server.address().port+'/v1',closed,
  armFirst(){if(phase!=='fresh'||connections||requests)throw Error('cancel fixture initial state');phase='first';},
  armControl(){if(phase!=='first'||!firstClosed||firstFinished||requests!==1||accepted!==1||invalid!==0)throw Error('cancel fixture stop not observed');phase='control';},
  counts:()=>({connections,requests,accepted,invalid,finished,firstClosed,firstFinished}),
  close:()=>new Promise((ok,fail)=>{server.close(e=>e?fail(e):ok());server.closeAllConnections();})};
}
export async function exerciseOwnedCancellation({owned,factory,ModelRuntime,SessionManager,SettingsManager,AuthStorage,root}){
 const cwd=join(root,'fixed-cancel-loop'),sessionDir=join(cwd,'sessions');await mkdir(cwd,{mode:0o700});await mkdir(sessionDir,{mode:0o700});const trap=await createOwnedCancelTrap();let session;
 const validate=entries=>{const m=entries.filter(e=>e.type==='message').map(e=>e.message).filter(m=>m.role!=='system');assert.deepEqual(m.map(m=>m.role),['user','assistant','user','assistant']);assert.equal(exactFixtureText(m[0].content),firstPrompt);assert.equal(m[1].stopReason,'aborted');assert.equal(exactFixtureText(m[1].content),partial);assert.equal(exactFixtureText(m[2].content),secondPrompt);assert.equal(m[3].stopReason,'stop');assert.equal(exactFixtureText(m[3].content),reply);return JSON.parse(JSON.stringify(m));};
 const settlement=(events,aborted,expected)=>{const types=events.map(e=>e.type);for(const type of ['agent_start','agent_end','agent_settled'])assert.equal(types.filter(x=>x===type).length,1);assert.ok(types.indexOf('agent_start')<types.indexOf('agent_end')&&types.indexOf('agent_end')<types.indexOf('agent_settled'));const ended=events.filter(e=>e.type==='message_end'&&e.message?.role==='assistant');assert.equal(ended.length,1);assert.equal(ended[0].message.stopReason,aborted?'aborted':'stop');assert.equal(exactFixtureText(ended[0].message.content),expected);assert.equal(events.find(e=>e.type==='agent_settled').aborted,aborted);assert.equal(events.some(e=>e.type.startsWith('tool_execution_')),false);if(!aborted){const u=ended[0].message.usage;assert.deepEqual({input:u.input,output:u.output,totalTokens:u.totalTokens},{input:9,output:3,totalTokens:12});}};
 const timely=p=>Promise.race([p,delay(5000,undefined,{ref:false}).then(()=>{throw Error('cancel fixture timeout');})]);
 try{
  const modelRuntime=await ModelRuntime.create({credentials:AuthStorage.inMemory(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});modelRuntime.registerProvider('synthetic',{baseUrl:trap.url,api:'openai-completions',apiKey:fixtureKey,models:[{id:'plain',name:'Fixture',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:1024}]});
  const model=modelRuntime.getModel('synthetic','plain');assert.ok(model);
  const settingsManager=SettingsManager.inMemory({cacheWarming:'off',retry:{enabled:false},compaction:{enabled:false}}),services=await factory.createAgentSessionServices({cwd,agentDir:cwd,modelRuntime,settingsManager,resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true}});const manager=SessionManager.create(cwd,sessionDir);({session}=await factory.createAgentSessionFromServices({services,model,sessionManager:manager,tools:[]}));
  await session.bindExtensions({mode:'rpc'});assert.ok(session instanceof owned.AgentSession);assert.ok(session.agent instanceof owned.Agent);assert.deepEqual(session.getActiveToolNames(),[]);
  const events=[];let settleDelta;const delta=new Promise(ok=>settleDelta=ok);session.subscribe(e=>{events.push(e);if(e.type==='message_update'&&e.assistantMessageEvent?.type==='text_delta'&&e.assistantMessageEvent.delta===partial)settleDelta();});
  trap.armFirst();const first=session.prompt(firstPrompt);await timely(Promise.race([delta,first.then(()=>{throw Error('prompt settled before partial');})]));await timely(Promise.all([session.abort(),first,trap.closed]));
  settlement(events,true,partial);assert.equal(session.isIdle,true);assert.equal(session.agent.hasQueuedMessages(),false);const stopped=trap.counts();assert.equal(stopped.requests,1);assert.equal(stopped.accepted,1);assert.equal(stopped.invalid,0);assert.equal(stopped.firstClosed,true);assert.equal(stopped.firstFinished,false);
  trap.armControl();const mark=events.length;await timely(session.prompt(secondPrompt));settlement(events.slice(mark),false,reply);assert.equal(session.isIdle,true);assert.equal(session.agent.hasQueuedMessages(),false);const count=trap.counts();assert.equal(count.requests,2);assert.equal(count.accepted,2);assert.equal(count.invalid,0);assert.equal(count.finished,1);assert.equal(count.firstClosed,true);assert.equal(count.firstFinished,false);
  const memory=validate(manager.getEntries()),file=manager.getSessionFile(),id=manager.getSessionId();assert.ok(file.startsWith(sessionDir+sep));session.dispose();session=null;
  const st=await lstat(file);assert.ok(st.isFile()&&st.nlink===1&&st.size>0&&st.size<=2*1024*1024);assert.equal(await realpath(file),file);assert.equal((await readdir(sessionDir)).filter(x=>x.endsWith('.jsonl')).length,1);const raw=await readFile(file);assert.equal(raw.includes(fixtureKey),false);
  const rows=raw.toString('utf8').trimEnd().split('\n').map(JSON.parse);assert.equal(rows[0].type,'session');assert.equal(rows[0].id,id);assert.deepEqual(validate(rows),memory);const reopened=SessionManager.open(file,sessionDir);assert.equal(reopened.getSessionId(),id);assert.deepEqual(validate(reopened.getEntries()),memory);assert.deepEqual(await readFile(file),raw);assert.deepEqual(trap.counts(),count);
  return {schemaVersion:1,status:'verified-private-owned-sdk-cancel-control',providerRequests:2,localResponseClosed:true,abortedAssistantRetained:true,explicitFreshControl:true,normalSettlement:true,persistedTranscriptReopened:true,transcriptSha256:createHash('sha256').update(raw).digest('hex'),productionExecutionAuthorized:false,externalProviderCalls:0};
 }finally{session?.dispose();await trap.close();}
}
