// Fixed, private test-only tool round trip. No external provider or side effects.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,readFile,readdir,lstat,realpath} from 'node:fs/promises';
import {join,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {exactFixtureText} from './owned-sdk-loopback-fixture.mjs';

const prompt='fixture PIXH tool request', toolName='fixture_sum', callId='fixture-call-r50';
const result='fixture sum=5', reply='fixture result 5', fixtureKey='synthetic-not-a-real-key';
const exactArgs=value=>value&&Object.keys(value).sort().join(',')==='a,b'&&value.a===2&&value.b===3;

export async function createOwnedToolTrap(){
 let connections=0,requests=0,accepted=0,invalid=0,finished=0,toolCalls=0,armed=false;
 const server=createServer(async(req,res)=>{
  requests++;
  const deny=()=>{invalid++;if(!res.headersSent)res.writeHead(400);res.end();};
  if(!armed||requests>2||req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers.authorization!=='Bearer '+fixtureKey||!/^application\/json(?:;|$)/i.test(req.headers['content-type']??'')){deny();return;}
  req.setTimeout(5000,()=>req.destroy());
  let body;try{const chunks=[];let total=0;for await(const part of req){total+=part.length;if(total>256*1024){invalid++;req.destroy();return;}chunks.push(part);}body=JSON.parse(Buffer.concat(chunks));}catch{if(!res.destroyed)deny();else invalid++;return;}
  const fn=body?.tools?.[0]?.function, messages=Array.isArray(body?.messages)?body.messages.filter(m=>m?.role!=='system'):[];
  if(body?.model!=='plain'||body.stream!==true||!Array.isArray(body.messages)||!Array.isArray(body.tools)||body.tools.length!==1||body.tools[0]?.type!=='function'||fn?.name!==toolName||fn.parameters?.properties?.a?.type!=='integer'||fn.parameters?.properties?.b?.type!=='integer'||JSON.stringify([...(fn.parameters?.required??[])].sort())!=='["a","b"]'||messages[0]?.role!=='user'||exactFixtureText(messages[0].content)!==prompt){deny();return;}
  const first=requests===1;
  if(first){if(messages.length!==1||toolCalls!==0||accepted!==0){deny();return;}}
  else {const tool=messages[1]?.tool_calls?.[0];let args;try{args=JSON.parse(tool?.function?.arguments);}catch{deny();return;}
   if(messages.length!==3||accepted!==1||toolCalls!==1||messages[1]?.role!=='assistant'||messages[1]?.tool_calls?.length!==1||tool.id!==callId||tool.type!=='function'||tool.function.name!==toolName||!exactArgs(args)||messages[2]?.role!=='tool'||messages[2].tool_call_id!==callId||exactFixtureText(messages[2].content)!==result){deny();return;}}
  accepted++;res.once('finish',()=>finished++);res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});
  const frame=(choices,usage)=>res.write('data: '+JSON.stringify({id:first?'fixture-r50-call':'fixture-r50-answer',object:'chat.completion.chunk',created:1,model:'plain',choices,...(usage?{usage}:{})})+'\n\n');
  const delta=(value,finish_reason=null)=>frame([{index:0,delta:value,finish_reason}]);
  if(first){delta({role:'assistant',tool_calls:[{index:0,id:callId,type:'function',function:{name:toolName,arguments:'{"a":2,'}}]});delta({tool_calls:[{index:0,function:{arguments:'"b":3}'}}]});delta({},'tool_calls');frame([],{prompt_tokens:12,completion_tokens:4,total_tokens:16});}
  else {delta({role:'assistant',content:'fixture result '});delta({content:'5'});delta({},'stop');frame([],{prompt_tokens:18,completion_tokens:3,total_tokens:21});}
  res.end('data: [DONE]\n\n');
 });
 server.on('connection',()=>connections++);
 await new Promise((ok,fail)=>{server.once('error',fail);server.listen(0,'127.0.0.1',ok);});
 return {url:'http://127.0.0.1:'+server.address().port+'/v1',
  arm(){if(armed||connections||requests)throw Error('tool fixture already used');armed=true;},
  makeTool(Type){return {name:toolName,label:'Fixture sum',description:'Add two fixed fixture integers',parameters:Type.Object({a:Type.Integer(),b:Type.Integer()},{additionalProperties:false}),async execute(id,params,signal){
    if(!armed||accepted!==1||toolCalls!==0||id!==callId||!exactArgs(params)||signal?.aborted)throw Error('fixture arguments mismatch');
    toolCalls++;return {content:[{type:'text',text:result}],details:{sum:5}};
  }};},
  counts:()=>({connections,requests,accepted,invalid,finished,toolCalls}),
  close:()=>new Promise((ok,fail)=>{server.close(e=>e?fail(e):ok());server.closeAllConnections();})};
}

export async function exerciseOwnedToolLoop({owned,factory,ModelRuntime,SessionManager,SettingsManager,AuthStorage,Type,root}){
 const cwd=join(root,'fixed-tool-loop'),sessionDir=join(cwd,'sessions');await mkdir(cwd,{mode:0o700});await mkdir(sessionDir,{mode:0o700});
 const trap=await createOwnedToolTrap();let session;
 const usage=(m,input,output,totalTokens)=>assert.deepEqual({input:m.usage.input,output:m.usage.output,totalTokens:m.usage.totalTokens},{input,output,totalTokens});
 const validate=entries=>{
  const m=entries.filter(e=>e.type==='message').map(e=>e.message).filter(m=>m.role!=='system');
  assert.deepEqual(m.map(m=>m.role),['user','assistant','toolResult','assistant']);assert.equal(exactFixtureText(m[0].content),prompt);
  assert.equal(m[1].stopReason,'toolUse');assert.deepEqual(m[1].content,[{type:'toolCall',id:callId,name:toolName,arguments:{a:2,b:3}}]);usage(m[1],12,4,16);
  assert.equal(m[2].toolCallId,callId);assert.equal(m[2].toolName,toolName);assert.equal(m[2].isError,false);assert.equal(exactFixtureText(m[2].content),result);
  assert.equal(m[3].stopReason,'stop');assert.equal(exactFixtureText(m[3].content),reply);usage(m[3],18,3,21);
  return JSON.parse(JSON.stringify(m));
 };
 try{
  const modelRuntime=await ModelRuntime.create({credentials:AuthStorage.inMemory(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
  modelRuntime.registerProvider('synthetic',{baseUrl:trap.url,api:'openai-completions',apiKey:fixtureKey,models:[{id:'plain',name:'Fixture',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:1024}]});
  const model=modelRuntime.getModel('synthetic','plain');assert.ok(model);
  const settingsManager=SettingsManager.inMemory({cacheWarming:'off',retry:{enabled:false},compaction:{enabled:false}});
  const services=await factory.createAgentSessionServices({cwd,agentDir:cwd,modelRuntime,settingsManager,resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true}});
  const manager=SessionManager.create(cwd,sessionDir);({session}=await factory.createAgentSessionFromServices({services,model,sessionManager:manager,tools:[toolName],customTools:[trap.makeTool(Type)]}));
  await session.bindExtensions({mode:'rpc'});assert.ok(session instanceof owned.AgentSession);assert.ok(session.agent instanceof owned.Agent);assert.deepEqual(session.getActiveToolNames(),[toolName]);
  assert.equal((await readdir(sessionDir)).length,0);
  const events=[];session.subscribe(e=>events.push(e));trap.arm();await session.prompt(prompt);
  assert.equal(session.isIdle,true);assert.equal(session.agent.hasQueuedMessages(),false);
  const count=trap.counts();assert.equal(count.requests,2);assert.equal(count.accepted,2);assert.equal(count.finished,2);assert.equal(count.invalid,0);assert.equal(count.toolCalls,1);assert.ok(count.connections>=1&&count.connections<=2);
  const types=events.map(e=>e.type);
  for(const type of ['agent_start','agent_end','agent_settled','tool_execution_start','tool_execution_end'])assert.equal(types.filter(x=>x===type).length,1);
  assert.ok(types.indexOf('agent_start')<types.indexOf('tool_execution_start')&&types.indexOf('tool_execution_start')<types.indexOf('tool_execution_end')&&types.indexOf('tool_execution_end')<types.indexOf('agent_end')&&types.indexOf('agent_end')<types.indexOf('agent_settled'));
  assert.equal(events.find(e=>e.type==='agent_settled').aborted,false);
  const toolEvents=events.filter(e=>e.type==='tool_execution_start'||e.type==='tool_execution_end');
  assert.equal(toolEvents.length,2);assert.ok(toolEvents.every(e=>e.toolCallId===callId&&e.toolName===toolName));assert.equal(toolEvents[1].isError,false);assert.equal(exactFixtureText(toolEvents[1].result.content),result);
  const assistants=events.filter(e=>e.type==='message_end'&&e.message?.role==='assistant').map(e=>e.message);
  assert.deepEqual(assistants.map(x=>x.stopReason),['toolUse','stop']);usage(assistants[0],12,4,16);usage(assistants[1],18,3,21);
  assert.equal(events.filter(e=>e.type==='message_update'&&e.assistantMessageEvent?.type==='text_delta').map(e=>e.assistantMessageEvent.delta).join(''),reply);
  const memory=validate(manager.getEntries()),file=manager.getSessionFile(),id=manager.getSessionId();assert.ok(file.startsWith(sessionDir+sep));session.dispose();session=null;
  const st=await lstat(file);assert.ok(st.isFile()&&st.nlink===1&&st.size>0&&st.size<=2*1024*1024);assert.equal(await realpath(file),file);assert.equal((await readdir(sessionDir)).filter(x=>x.endsWith('.jsonl')).length,1);
  const raw=await readFile(file);assert.equal(raw.includes(fixtureKey),false);const rows=raw.toString('utf8').trimEnd().split('\n').map(JSON.parse);assert.equal(rows[0].type,'session');assert.equal(rows[0].id,id);assert.deepEqual(validate(rows),memory);
  const reopened=SessionManager.open(file,sessionDir);assert.equal(reopened.getSessionId(),id);assert.deepEqual(validate(reopened.getEntries()),memory);assert.deepEqual(await readFile(file),raw);assert.deepEqual(trap.counts(),count);
  return {schemaVersion:1,status:'verified-private-owned-sdk-tool-loop',providerRequests:2,toolCalls:1,firstUsage:{input:12,output:4,totalTokens:16},finalUsage:{input:18,output:3,totalTokens:21},settled:true,idle:true,persistedTranscriptReopened:true,transcriptSha256:createHash('sha256').update(raw).digest('hex'),externalProviderCalls:0,productionExecutionAuthorized:false};
 } finally {session?.dispose();await trap.close();}
}
