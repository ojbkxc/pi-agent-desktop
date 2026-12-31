import test from 'node:test';import assert from 'node:assert/strict';import {readFile,writeFile,readdir,symlink,unlink,link,mkdir} from 'node:fs/promises';import {join} from 'node:path';import {createHash} from 'node:crypto';import {buildPrivateOwnedSdkArtifact as build,importPrivateOwnedSdkArtifact as load,installIsolatedPrivateSdkDependencies as install,exercisePrivateSdkResolverFixture,exercisePrivateSdkInventoryFixture,exercisePrivateSdkClosureFixture} from '../scripts/fixtures/private-owned-sdk-artifact.mjs';
const opts={optIn:'fixed-synthetic-fixture'},sha=b=>createHash('sha256').update(b).digest('hex');
test('private SDK deterministic independent staging, exact manifest hashes and real import',{timeout:60000},async t=>{await assert.rejects(build(t),/opt-in/);await assert.rejects(install(t),/opt-in/);await assert.rejects(install(t,opts),/isolated CI opt-in/);await assert.rejects(build(t,{...opts,dependencyToken:{kind:'isolated-locked-npm'}}),/dependency token invalid/);const a=await build(t,opts),b=await build(t,opts);assert.notEqual(a.directory,b.directory);assert.equal(a.artifactSha256,b.artifactSha256);const names=(await readdir(a.directory)).sort();assert.deepEqual(names,['LICENSE.reference','agent-core.mjs','agent-session.mjs','manifest.json','sdk.mjs']);for(const n of names)assert.deepEqual(await readFile(join(a.directory,n)),await readFile(join(b.directory,n)));const manifestBytes=await readFile(join(a.directory,'manifest.json')),m=JSON.parse(manifestBytes);assert.equal(sha(manifestBytes),a.artifactSha256);assert.equal(m.productionExecutionAuthorized,false);assert.equal(m.standalone,false);assert.doesNotMatch(manifestBytes.toString(),/\/workspace\/|\/tmp\/|[A-Za-z]:\\\\/);for(const f of m.files){const bytes=await readFile(join(a.directory,f.name));assert.equal(sha(bytes),f.sha256);assert.equal(bytes.length,f.byteLength);}await assert.rejects(load(t,a),/opt-in/);await assert.rejects(load(t,{...a},opts),/token invalid/);const owned=await load(t,a,opts);assert.equal(owned.artifactSha256,a.artifactSha256);let calls=0;const agent=new owned.Agent({streamFn:()=>{calls++;throw Error('provider forbidden');}}),msg={role:'user',content:[{type:'text',text:'fixture'}],timestamp:1};const id=agent.steer(msg,{ticketId:'fixture-a',proofSha256:sha('p')});const capture=agent.beginOwnedQueueCapture();assert.equal(capture.status,'captured');assert.equal(capture.steering[0].queueRowId,id);assert.equal(agent.compareExtractOwnedQueue(capture).status,'extracted');assert.equal(calls,0);});
test('private SDK loader rejects tamper, extra names, symlink and hardlink before executing',{timeout:60000},async t=>{for(const kind of ['same-size-tamper','manifest','extra','symlink','hardlink']){const a=await build(t,opts),b=await build(t,opts),target=join(a.directory,'agent-core.mjs');if(kind==='same-size-tamper'){const bytes=await readFile(target);bytes[0]^=1;await writeFile(target,bytes);}if(kind==='manifest')await writeFile(join(a.directory,'manifest.json'),'{}');if(kind==='extra')await mkdir(join(a.directory,'unexpected'));if(kind==='symlink'||kind==='hardlink'){await unlink(target);if(kind==='symlink'&&process.platform==='win32'){// A junction is available without developer-mode symlink privileges.
 await symlink(b.directory,target,'junction');
 }else await (kind==='symlink'?symlink:link)(join(b.directory,'agent-core.mjs'),target);}await assert.rejects(load(t,a,opts));}});

test('fixed synthetic resolver rejects ESM and CJS outside both admitted roots',async t=>{await assert.rejects(exercisePrivateSdkResolverFixture(t),/opt-in/);assert.deepEqual(await exercisePrivateSdkResolverFixture(t,opts),{ok:'fixture-inside',cjsOk:'fixture-inside',esmRejected:true,cjsRejected:true});});

test('deterministic inventory catches same-size dependency file mutation',async t=>{await assert.rejects(exercisePrivateSdkInventoryFixture(t),/opt-in/);assert.deepEqual(await exercisePrivateSdkInventoryFixture(t,opts),{sameCount:true,sameBytes:true,changedDigest:true,restoredDigest:true});});

test('isolated closure proves exact installed lock identities and immutable git commits',async t=>{await assert.rejects(exercisePrivateSdkClosureFixture(t),/opt-in/);assert.deepEqual(await exercisePrivateSdkClosureFixture(t,opts),{packages:1,required:1,unknown:true,badVersion:true,missing:true,gitSame:true,gitWrong:true});});

test('actual app two-phase services boundary constructs the private owned SDK session',{timeout:60000},async t=>{
 const {bindAppSessionFactory}=await import('./app-session-factory-contract.ts');
 const {ModelRuntime,SessionManager,SettingsManager}=await import('@earendil-works/pi-coding-agent');
 const {AuthStorage}=await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js');
 const {fauxProvider}=await import('@earendil-works/pi-ai');
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');
 const root=await mkdtemp(join(tmpdir(),'pixh-owned-app-factory-'));const old=process.env.PI_CODING_AGENT_DIR;process.env.PI_CODING_AGENT_DIR=root;
 t.after(async()=>{if(old===undefined)delete process.env.PI_CODING_AGENT_DIR;else process.env.PI_CODING_AGENT_DIR=old;await rm(root,{recursive:true,force:true});});
 const token=await build(t,opts),owned=await load(t,token,opts),factory=bindAppSessionFactory(owned);
 const faux=fauxProvider({models:[{id:'fixture-model',input:['text','image']}]});faux.setResponses([()=>{throw new Error('real model invocation forbidden');}]);
 const modelRuntime=await ModelRuntime.create({credentials:AuthStorage.inMemory(),modelsPath:null,refreshOnCreate:false});modelRuntime.registerNativeProvider(faux.provider);
 const settingsManager=SettingsManager.inMemory({cacheWarming:'off'});
 const services=await factory.createAgentSessionServices({cwd:root,agentDir:root,modelRuntime,settingsManager,resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true}});
 const startup={services,model:faux.getModel('fixture-model'),sessionManager:SessionManager.inMemory(root,{id:'fixture-session'})};
 await assert.rejects(factory.createAgentSessionFromServices({...startup,services:{...services}}),/services do not belong/);
 await assert.rejects(bindAppSessionFactory(owned).createAgentSessionFromServices(startup),/services do not belong/);
 const {session}=await factory.createAgentSessionFromServices(startup);
 try {await session.bindExtensions({mode:'rpc'});assert.ok(session instanceof owned.AgentSession);assert.ok(session.agent instanceof owned.Agent);
  await session.steer('fixture app factory',[],{queueAdmission:{ticketId:'fixture-factory-a',proofSha256:sha('fixture-factory'),signal:new AbortController().signal,authorize:()=>true,onReceipt:()=>{}}});
  const captured=session.beginOwnedQueueCapture();assert.equal(captured.status,'captured');assert.equal(captured.steering[0].text,'fixture app factory');assert.equal(session.compareExtractOwnedQueue(captured).status,'extracted');assert.equal(faux.state.callCount,0);
 }finally{session.dispose();}
});

test('actual private owned SDK performs fixed tool round trip and reopens persisted transcript',{timeout:60000},async t=>{
 const {bindAppSessionFactory}=await import('./app-session-factory-contract.ts');
 const {ModelRuntime,SessionManager,SettingsManager}=await import('@earendil-works/pi-coding-agent');
 const {AuthStorage}=await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js');
 const {Type}=await import('typebox');
 const {exerciseOwnedToolLoop}=await import('../scripts/owned-sdk-tool-loop-fixture.mjs');
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');
 const root=await mkdtemp(join(tmpdir(),'pixh-owned-tool-loop-'));const previous={PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR,HOME:process.env.HOME,PI_OFFLINE:process.env.PI_OFFLINE};process.env.PI_CODING_AGENT_DIR=root;process.env.HOME=root;process.env.PI_OFFLINE='1';
 t.after(async()=>{for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}await rm(root,{recursive:true,force:true});});
 const token=await build(t,opts),owned=await load(t,token,opts),factory=bindAppSessionFactory(owned);
 const proof=await exerciseOwnedToolLoop({owned,factory,ModelRuntime,SessionManager,SettingsManager,AuthStorage,Type,root});
 assert.equal(proof.status,'verified-private-owned-sdk-tool-loop');assert.equal(proof.persistedTranscriptReopened,true);assert.equal(proof.externalProviderCalls,0);t.diagnostic(JSON.stringify(proof));
});

test('fixed tool trap refuses premature execution, unarmed ordinary request and mismatched arguments',async()=>{
 const {Type}=await import('typebox');
 const {createOwnedToolTrap}=await import('../scripts/owned-sdk-tool-loop-fixture.mjs');
 const trap=await createOwnedToolTrap();
 try{
  const tool=trap.makeTool(Type);
  await assert.rejects(tool.execute('fixture-call-r50',{a:2,b:3}),/fixture arguments mismatch/);
  const res=await fetch(trap.url+'/chat/completions',{method:'POST',headers:{authorization:'Bearer synthetic-not-a-real-key','content-type':'application/json'},body:'{}'});
  assert.equal(res.status,400);
  assert.throws(()=>trap.arm(),/already used/);
  assert.deepEqual(trap.counts(),{connections:1,requests:1,accepted:0,invalid:1,finished:0,toolCalls:0});
 } finally {await trap.close();}
 const next=await createOwnedToolTrap();
 try{next.arm();await assert.rejects(next.makeTool(Type).execute('fixture-call-r50',{a:2,b:4}),/fixture arguments mismatch/);assert.equal(next.counts().toolCalls,0);}
 finally{await next.close();}
});

test('actual private owned SDK cancels partial response and preserves it through explicit fresh request',{timeout:60000},async t=>{
 const {bindAppSessionFactory}=await import('./app-session-factory-contract.ts');
 const {ModelRuntime,SessionManager,SettingsManager}=await import('@earendil-works/pi-coding-agent');
 const {AuthStorage}=await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js');
 const {exerciseOwnedCancellation}=await import('../scripts/owned-sdk-cancellation-fixture.mjs');
 const {mkdtemp,rm}=await import('node:fs/promises');const {tmpdir}=await import('node:os');
 const root=await mkdtemp(join(tmpdir(),'pixh-owned-cancel-loop-'));const previous={PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR,HOME:process.env.HOME,PI_OFFLINE:process.env.PI_OFFLINE};process.env.PI_CODING_AGENT_DIR=root;process.env.HOME=root;process.env.PI_OFFLINE='1';
 t.after(async()=>{for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}await rm(root,{recursive:true,force:true});});
 const token=await build(t,opts),owned=await load(t,token,opts),factory=bindAppSessionFactory(owned);
 const proof=await exerciseOwnedCancellation({owned,factory,ModelRuntime,SessionManager,SettingsManager,AuthStorage,root});
 assert.equal(proof.status,'verified-private-owned-sdk-cancel-control');assert.equal(proof.persistedTranscriptReopened,true);assert.equal(proof.externalProviderCalls,0);t.diagnostic(JSON.stringify(proof));
});

const installedPromptTestName='actual owned SDK fixed installed history persists exactly one leading system metadata';
test(installedPromptTestName,{timeout:90000},async t=>{
 const {mkdtemp,rm}=await import('node:fs/promises');
 const {tmpdir}=await import('node:os');
 if(process.env.PIXH_FIXED_INSTALLED_PROMPT_WORKER!=='1'){
  // Run only this named test in a fresh, credential-free child. Imports in
  // that worker also see the strict loopback-only preload and synthetic HOME.
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const isolated=await mkdtemp(join(tmpdir(),'pixh-installed-prompt-worker-'));
  try{
   const env={PATH:process.env.PATH??'',HOME:isolated,USERPROFILE:isolated,TMPDIR:isolated,TEMP:isolated,TMP:isolated,
    PI_CODING_AGENT_DIR:isolated,PI_INDEPENDENT_STRICT_LOOPBACK:'1',PI_OFFLINE:'1',PIXH_FIXED_INSTALLED_PROMPT_WORKER:'1'};
   if(process.platform==='win32')for(const key of ['SystemRoot','WINDIR','ComSpec'])if(process.env[key])env[key]=process.env[key];
   const guard=fileURLToPath(new URL('../scripts/independent-standalone-network.cjs',import.meta.url));
   const result=spawnSync(process.execPath,['--require',guard,'--test','--test-name-pattern',installedPromptTestName,fileURLToPath(import.meta.url)],{
     cwd:fileURLToPath(new URL('../',import.meta.url)),env,encoding:'utf8',timeout:75000,killSignal:'SIGKILL',maxBuffer:1024*1024
   });
   assert.equal(result.error,undefined,'fixed isolated SDK worker must complete');
   assert.equal(result.status,0,'fixed isolated SDK worker must pass');
   assert.match(result.stdout,/PIXH_INSTALLED_SYSTEM_METADATA_VERIFIED/);
  }finally{await rm(isolated,{recursive:true,force:true});}
  return;
 }
 assert.equal(process.env.PI_INDEPENDENT_STRICT_LOOPBACK,'1');
 assert.equal(process.env.PI_OFFLINE,'1');
 const {ModelRuntime,SessionManager,SettingsManager}=await import('@earendil-works/pi-coding-agent');
 const {AuthStorage}=await import('../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js');
 const {createOwnedInstalledPromptTrap,fixturePrompt,installedFixtureTitle,installedFixtureReply}=await import('../scripts/owned-sdk-loopback-fixture.mjs');
 const {verifyOwnedInstalledPromptTranscript,installedPromptHistoryIdentity}=await import('../scripts/owned-sdk-app-prompt-proof.mjs');
 const root=await mkdtemp(join(tmpdir(),'pixh-installed-prompt-repro-')),cwd=join(root,'fixed-installed-prompt-workspace'),dir=join(root,'sessions'),file=join(dir,'fixture.jsonl'),id='independent-combined-workbench-fixture',timestamp='2026-01-01T00:00:00.000Z';
 const oldEnv={HOME:process.env.HOME,PI_CODING_AGENT_DIR:process.env.PI_CODING_AGENT_DIR,PI_OFFLINE:process.env.PI_OFFLINE};
 Object.assign(process.env,{HOME:root,PI_CODING_AGENT_DIR:root,PI_OFFLINE:'1'});
 t.after(async()=>{for(const [k,v] of Object.entries(oldEnv)){if(v===undefined)delete process.env[k];else process.env[k]=v;}await rm(root,{recursive:true,force:true});});
 await mkdir(cwd,{mode:0o700});await mkdir(dir,{mode:0o700});
 const encode=rows=>Buffer.from(rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
 const before=encode([{type:'session',version:3,id,timestamp,cwd},
  {type:'message',id:'combined-user',parentId:null,timestamp,message:{role:'user',content:installedFixtureTitle,timestamp:Date.parse(timestamp)}},
  {type:'message',id:'combined-assistant',parentId:'combined-user',timestamp,message:{role:'assistant',content:[{type:'text',text:installedFixtureReply}],timestamp:Date.parse(timestamp),stopReason:'stop',provider:'synthetic',model:'plain',api:'openai-completions',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}},
  {type:'custom',customType:'pi-web:tool-selection',data:{version:1,tools:[]},id:'fixed-empty-tools',parentId:'combined-assistant',timestamp}]);
 await writeFile(file,before,{flag:'wx',mode:0o600});
 const token=await build(t,opts),owned=await load(t,token,opts),manifest=JSON.parse(await readFile(join(token.directory,'manifest.json')));
 assert.equal(manifest.files.find(f=>f.name==='agent-session.mjs').sha256,'3012e5881365d858c7df32953b8cd2e39aa5557bf75fb296b411082c73bbde8a');
 assert.equal(manifest.files.find(f=>f.name==='agent-core.mjs').sha256,'8508f8537b61ac010abda5c136a01350f9d1c6e09715afb1f813007e78c65242');
 const trap=await createOwnedInstalledPromptTrap();let session;
 try{
  const modelRuntime=await ModelRuntime.create({credentials:AuthStorage.inMemory(),modelsPath:null,refreshOnCreate:false,allowModelNetwork:false});
  modelRuntime.registerProvider('synthetic',{baseUrl:trap.url,api:'openai-completions',apiKey:'synthetic-not-a-real-key',models:[{id:'plain',name:'Fixture',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:8192,maxTokens:1024}]});
  const services=await owned.createAgentSessionServices({cwd,agentDir:root,modelRuntime,settingsManager:SettingsManager.inMemory({cacheWarming:'off',retry:{enabled:false},compaction:{enabled:false},defaultThinkingLevel:'off'}),resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,systemPrompt:' ',appendSystemPrompt:[' '],systemPromptOverride:()=>undefined,appendSystemPromptOverride:()=>[]}});
  ({session}=await owned.createAgentSessionFromServices({services,model:modelRuntime.getModel('synthetic','plain'),sessionManager:SessionManager.open(file,dir),tools:[],noTools:'all'}));
  assert.ok(session instanceof owned.AgentSession&&session.agent instanceof owned.Agent);
  await session.bindExtensions({mode:'rpc'});assert.deepEqual(session.getActiveToolNames(),[]);
  trap.arm();await session.prompt(fixturePrompt);
  assert.deepEqual(trap.counts(),{connections:1,requests:1,accepted:1,invalid:0,finished:1});assert.ok(session.isIdle);
  session.dispose();session=null;
  const after=await readFile(file),args={before,after,sessionId:id,cwd},result=verifyOwnedInstalledPromptTranscript(args);assert.equal(result.addedMessages,2);assert.equal(result.systemMetadataRecords,1);
  const retained=installedPromptHistoryIdentity(args);assert.equal(retained.entryIds.length,4);assert.deepEqual(retained.entryIds.slice(0,2),['combined-user','combined-assistant']);assert.match(retained.entryIdsSha256,/^[a-f0-9]{64}$/);assert.equal(retained.transcriptSha256,result.afterSha256);
  const suffix=after.subarray(before.length).toString('utf8').trimEnd().split('\n').map(JSON.parse),idx=suffix.findIndex(e=>e.type==='message'&&e.message.role==='system'),system=suffix[idx].message;
  assert.deepEqual(Object.keys(system.sections).sort(),['cwd','docs','model','preamble','rules','tools']);assert.deepEqual(Object.keys(system).sort(),['content','role','sections','timestamp']);
  const mutate=fn=>{const changed=structuredClone(suffix);fn(changed);assert.throws(()=>verifyOwnedInstalledPromptTranscript({...args,after:Buffer.concat([before,encode(changed)])}),/installed-transcript-message/);};
  mutate(rows=>rows.splice(idx,1));mutate(rows=>rows.splice(idx,0,structuredClone(rows[idx])));mutate(rows=>rows.push(...rows.splice(idx,1)));mutate(rows=>rows[idx].message.sections.unknown='ignored');mutate(rows=>delete rows[idx].message.sections.tools);mutate(rows=>rows[idx].message.content='nonempty');mutate(rows=>rows[idx].message.toolsAdded=[]);mutate(rows=>delete rows[idx].message.timestamp);mutate(rows=>rows.at(-1).message.usage.input=99);
  t.diagnostic('PIXH_INSTALLED_SYSTEM_METADATA_VERIFIED');
 }finally{session?.dispose();await trap.close();}
});
