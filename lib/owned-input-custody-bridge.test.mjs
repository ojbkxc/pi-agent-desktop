import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createJiti} from 'jiti';
import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager} from '@earendil-works/pi-coding-agent';
import {AuthStorage} from '../node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js';
import {fauxProvider,fauxAssistantMessage,fauxText} from '@earendil-works/pi-ai';
import {overlay,overlayNativeCapture} from '../scripts/fixtures/load-pinned-owned-queue-sdk-overlay.mjs';
const jiti=createJiti(import.meta.url);
const {openSyntheticQueueFixtureProcess}=await jiti.import('./session-runtime-native.ts');
const {createOwnedInputAttempt}=await jiti.import('./owned-input-admission.ts');
const {createExperimentalNativeQueueRetirementV1,createExperimentalNativeQueueRemovalV1,createExperimentalNativeQueueRemovalLedgerV1,createExperimentalNativeQueueRollingLedgerV1}=await jiti.import('./owned-native-queue-retirement.ts');
const {ComposerQueue,disposeComposerQueueState,holdPendingComposerInputForReview}=await jiti.import('./composer-queue.ts');
const enabled=process.platform==='linux'&&process.env.PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST==='1';
const real={skip:!enabled&&'explicit pinned Rust queue fixture required',timeout:60000};
const SCOPE=Object.freeze({sessionId:'fixture-session',incarnationId:'fixture-incarnation'});
const PNG='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaPgPAAIDAYAkYfWXAAAAAElFTkSuQmCC';
const image={type:'image',data:PNG,mimeType:'image/png'},bytes=Buffer.from(PNG,'base64');
const sha=(...parts)=>{const h=createHash('sha256');for(const p of parts)h.update(p);return h.digest('hex');};
const makeId=n=>'fixture-message-'+n, text=(n,normalized=false)=>'fixture input '+n+(normalized?' normalized':'');
const rustInput=(n,normalized=false)=>({text:text(n,normalized),textSha256:sha(text(n,normalized)),attachments:[{id:makeId(n)+':0',mediaType:'image/png',sha256:sha(bytes),byteLength:bytes.length,bytes:[...bytes]}]});
const facts=i=>({textSha256:i.textSha256,attachments:i.attachments.map(a=>({id:a.id,mimeType:a.mediaType,byteLength:a.byteLength,sha256:a.sha256}))});
const keys=(object,expected)=>assert.deepEqual(Object.keys(object).sort(),[...expected].sort());
function env(t,key,value){const old=process.env[key];if(value===undefined)delete process.env[key];else process.env[key]=value;t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});}
function enable(t){env(t,'NODE_ENV','test');env(t,'PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST','1');}
test('queue fixture launcher and native retirement adapter refuse production and missing explicit opt-in',async t=>{env(t,'NODE_ENV','production');env(t,'PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST','1');await assert.rejects(openSyntheticQueueFixtureProcess(),e=>e.code==='disabled'&&e.outcome==='not-attempted');assert.throws(()=>createExperimentalNativeQueueRetirementV1({}),e=>e.code==='disabled');process.env.NODE_ENV='test';delete process.env.PI_RUST_SESSION_RUNTIME_QUEUE_TRANSPORT_TEST;await assert.rejects(openSyntheticQueueFixtureProcess(),e=>e.code==='disabled'&&e.outcome==='not-attempted');assert.throws(()=>createExperimentalNativeQueueRetirementV1({}),e=>e.code==='disabled');});
// Test-only bounded, strictly correlated fixed native frames. No executable/path/command selector.
async function openJournal(t,{scale=false}={}){
 const maxReply=scale?65536:16384,maxFrames=scale?192:64;
 const child=await openSyntheticQueueFixtureProcess();let p,lastCommit=null,seq=0,pending=null,buffer=Buffer.alloc(0),closed=null,failure=null;
 const exit=new Promise(resolve=>child.once('close',(code,signal)=>{closed={code,signal};if(pending)fail('reply lost');resolve(closed);}));
 const fail=code=>{if(failure)return;failure=code;if(pending){const q=pending;pending=null;clearTimeout(q.timer);q.reject(Error(code));}if(!closed)try{child.kill('SIGKILL');}catch{}};
 child.on('error',()=>fail('child error'));child.stdin.on('error',()=>fail('write error'));child.stderr.on('data',()=>fail('unexpected diagnostic'));
 child.stdout.on('data',data=>{try{if(!pending||buffer.length+data.length>maxReply+1)throw Error();buffer=Buffer.concat([buffer,data]);const n=buffer.indexOf(10);if(n<0)return;if(n!==buffer.length-1)throw Error();const raw=new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,n));buffer=Buffer.alloc(0);const r=JSON.parse(raw);assert.equal(JSON.stringify(r),raw);keys(r,['schemaVersion','requestId','phase','status','code','data']);assert.equal(r.schemaVersion,1);assert.equal(r.requestId,pending.id);assert.ok(['fresh','open','stopped','faulted','closed'].includes(r.phase));assert.ok(['reply','rejected','unknown'].includes(r.status));if(r.status==='reply')assert.equal(r.code,null);else{assert.equal(typeof r.code,'string');assert.equal(r.data,null);}const q=pending;pending=null;clearTimeout(q.timer);q.resolve(r);}catch{fail('invalid or uncorrelated reply');}});
 const ask=command=>{assert.equal(failure,null);assert.equal(closed,null);assert.equal(pending,null);assert.ok(++seq<=maxFrames);const id='fixture-transport-'+seq;const frame=Buffer.from(JSON.stringify({schemaVersion:1,requestId:id,scope:SCOPE,command})+'\n');assert.ok(frame.length<=8193);return new Promise((resolve,reject)=>{const timer=setTimeout(()=>fail('reply timeout'),10000);pending={id,resolve,reject,timer};child.stdin.write(frame,e=>{if(e)fail('write error');});});};
 async function reap(){let timer;try{const result=await Promise.race([exit,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);assert.ok(result,'fixture child not reaped');return result;}finally{clearTimeout(timer);}}
 t.after(async()=>{if(!closed)try{child.kill('SIGKILL');}catch{};await reap();child.stdin.destroy();child.stdout.destroy();child.stderr.destroy();});
 const orderedInput=i=>({text:i.text,textSha256:i.textSha256,attachments:i.attachments.map(a=>({id:a.id,mediaType:a.mediaType,sha256:a.sha256,byteLength:a.byteLength,bytes:a.bytes}))});
 const orderedEntry=e=>({messageId:e.messageId,ticketId:e.ticketId,ticketGeneration:e.ticketGeneration,mode:e.mode,original:orderedInput(e.original),normalized:e.normalized===null?null:orderedInput(e.normalized),phase:e.phase,attemptId:e.attemptId,evidenceId:e.evidenceId,...(Object.hasOwn(e,"admissionProofSha256")?{admissionProofSha256:e.admissionProofSha256}:{}),...(Object.hasOwn(e,"nativeQueueMark")?{nativeQueueMark:{kind:e.nativeQueueMark.kind,sourceReceiptSha256:e.nativeQueueMark.sourceReceiptSha256}}:{})});
 const orderedBinding=b=>({schemaVersion:b.schemaVersion,scope:{sessionId:b.scope.sessionId,incarnationId:b.scope.incarnationId},ownerId:b.ownerId,generation:b.generation,revision:b.revision,previousHeadSha256:b.previousHeadSha256,requestId:b.requestId,messageId:b.messageId,ticketId:b.ticketId,attemptId:b.attemptId,mode:b.mode,normalizedSha256:b.normalizedSha256});
 function checkProjection(value){keys(value,['schemaVersion','scope','ownerId','generation','revision','headSha256','custodySha256','entries','executionAuthorized',...(Object.hasOwn(value,'nativeRetirement')?['nativeRetirement']:[]),...(Object.hasOwn(value,'nativeRemovalCursor')?['nativeRemovalCursor']:[])]);if(value.nativeRetirement){keys(value.nativeRetirement,['captureSha256','proofSha256','nextOwnerId','state']);assert.match(value.nativeRetirement.captureSha256,/^[a-f0-9]{64}$/);assert.match(value.nativeRetirement.proofSha256,/^[a-f0-9]{64}$/);assert.ok(['prepared','uncertain'].includes(value.nativeRetirement.state));}assert.equal(value.schemaVersion,1);assert.deepEqual(value.scope,SCOPE);assert.equal(value.executionAuthorized,false);assert.match(value.headSha256,/^[a-f0-9]{64}$/);assert.equal(value.custodySha256,sha('pi-independent-queue-custody-v1\0',JSON.stringify(value.entries.map(orderedEntry))));return value;}
 function reply(r,phase='open'){assert.equal(r.phase,phase);assert.equal(r.status,'reply',r.code??'unexpected native reply');return r.data;}
 const opening=reply(await ask({kind:'open'}));keys(opening,['projection']);p=checkProjection(opening.projection);assert.equal(p.ownerId,'fixture-owner-1');assert.equal(p.generation,1);assert.equal(p.revision,0);assert.deepEqual(p.entries,[]);assert.equal(p.headSha256,sha('pi-independent-queue-genesis-v1\0',JSON.stringify(SCOPE),p.ownerId));
 async function apply(command,{reject,override={}}={}){const envelope={schemaVersion:1,scope:SCOPE,ownerId:p.ownerId,generation:p.generation,expectedRevision:p.revision,requestId:'fixture-apply-'+(seq+1),command,...override};const r=await ask({kind:'apply',envelope});if(reject){assert.equal(r.phase,'open');assert.equal(r.status,'rejected');assert.equal(r.code,reject);assert.equal(r.data,null);return;}const d=reply(r);keys(d,['projection','receipt']);keys(d.receipt,['revision','duplicate','effect']);assert.equal(d.receipt.duplicate,false);const prev=p, raw=d.receipt.effect;let effect;
 if(raw.kind==="handoff_proven"){
  keys(raw,["kind","proof"]);keys(raw.proof,["binding","proofSha256"]);
  const binding=orderedBinding(raw.proof.binding);
  assert.deepEqual(raw.proof.binding,{schemaVersion:1,scope:SCOPE,ownerId:envelope.ownerId,generation:envelope.generation,revision:prev.revision+1,previousHeadSha256:prev.headSha256,requestId:envelope.requestId,messageId:command.messageId,ticketId:command.ticketId,attemptId:command.attemptId,mode:prev.entries.find(e=>e.messageId===command.messageId).mode,normalizedSha256:command.normalizedSha256});
  assert.equal(raw.proof.proofSha256,sha("pi-independent-queue-admission-proof-v1\0",JSON.stringify(binding)));
  effect={kind:"handoff_proven",proof:{binding,proofSha256:raw.proof.proofSha256}};
 }else if(raw.kind==="observed_proven"){effect={kind:"observed_proven",observation:raw.observation,disposition:raw.disposition};}
 else if(raw.kind==="native_retirement_prepared"){
  keys(raw,["kind","proof"]);keys(raw.proof,["captureSha256","proofSha256","nextOwnerId","state"]);
  const expectedCaptureSha=sha("pi-independent-native-queue-capture-v1\0",JSON.stringify(command.capture));assert.equal(command.captureSha256,expectedCaptureSha);
  effect={kind:"native_retirement_prepared",proof:{captureSha256:expectedCaptureSha,proofSha256:sha("pi-independent-native-queue-retirement-v1\0",JSON.stringify([expectedCaptureSha,envelope.requestId,command.nextOwnerId])),nextOwnerId:command.nextOwnerId,state:"prepared"}};
  assert.deepEqual(raw,effect);assert.deepEqual(d.projection.nativeRetirement,effect.proof);
 }else if(raw.kind==="native_retirement_unknown"){effect={kind:"native_retirement_unknown",proofSha256:command.proofSha256};assert.deepEqual(raw,effect);assert.equal(d.projection.nativeRetirement.state,"uncertain");}
 else if(raw.kind==="native_inventory_transferred"){
  const extractionSha256=sha("pi-independent-native-queue-extraction-v1\0",JSON.stringify(command.extraction));assert.equal(command.extractionSha256,extractionSha256);
  effect={kind:"native_inventory_transferred",proofSha256:command.proofSha256,extractionSha256};assert.deepEqual(raw,effect);assert.equal(d.projection.nativeRetirement,undefined);
 }
 else if(raw.kind==='native_removal_ledger_observed'){
  const l=command.ledger??command.chunk,rolling=command.kind==='observe_native_removal_ledger_chunk';
  const suffix=rolling?l.rows:l.rows.slice(l.previousCursor?.count??0);
  const sourceReceipt={schemaVersion:l.schemaVersion,scope:l.scope,ownerId:l.ownerId,generation:l.generation,sourceEpoch:l.sourceEpoch,observedRevision:l.observedRevision,rows:suffix.map(x=>x.removal)};
  const seed=sha('pi-independent-native-queue-removal-rolling-seed-v1\0',JSON.stringify([l.scope,l.ownerId,l.sourceEpoch]));
  const prefix=rolling?(l.previousCursor?.algorithm==='rolling_sha256_v1'?l.previousCursor.prefixSha256:(l.legacyPrefix??[]).reduce((h,item)=>sha('pi-independent-native-queue-removal-rolling-step-v1\0',h,JSON.stringify(item)),seed)):null;
  const cursor={ownerId:l.ownerId,sourceEpoch:l.sourceEpoch,observedRevision:l.observedRevision,count:rolling?(l.previousCursor?.count??0)+l.rows.length:l.rows.length,prefixSha256:rolling?l.rows.reduce((h,item)=>sha('pi-independent-native-queue-removal-rolling-step-v1\0',h,JSON.stringify(item)),prefix):sha('pi-independent-native-queue-removal-prefix-v1\0',JSON.stringify([l.scope,l.ownerId,l.sourceEpoch,l.rows])),...(rolling?{algorithm:'rolling_sha256_v1'}:{})};
  effect={kind:raw.kind,sourceReceiptSha256:sha('pi-independent-native-queue-removal-v1\0',JSON.stringify(sourceReceipt)),cursor};assert.deepEqual(raw,effect);assert.deepEqual(d.projection.nativeRemovalCursor,cursor);
 }
 else if(raw.kind==='native_removals_observed'){effect={kind:raw.kind,sourceReceiptSha256:sha('pi-independent-native-queue-removal-v1\0',JSON.stringify(command.receipt))};assert.deepEqual(raw,effect);}
 else effect={kind:raw.kind,...("disposition" in raw?{disposition:raw.disposition}:{})};
 p=checkProjection(d.projection);assert.equal(p.revision,prev.revision+1);assert.equal(d.receipt.revision,p.revision);assert.equal(p.headSha256,sha('pi-independent-queue-event-v1\0',prev.headSha256,JSON.stringify({revision:p.revision,envelope,effect})));lastCommit={envelope,receipt:d.receipt};return d.receipt.effect;}
 async function inspect(){const d=reply(await ask({kind:'inspect'}));keys(d,['projection']);assert.deepEqual(checkProjection(d.projection),p);return p;}
 return {get projection(){return p;},get lastCommit(){return lastCommit;},apply,inspect,async checkpoint(){const d=reply(await ask({kind:'stop'}),'stopped');assert.deepEqual(checkProjection(d.projection),p);const read=reply(await ask({kind:'inspect'}),'stopped');assert.deepEqual(checkProjection(read.projection),p);const resumed=reply(await ask({kind:'resume',revision:p.revision,headSha256:p.headSha256,custodySha256:p.custodySha256}));assert.deepEqual(checkProjection(resumed.projection),p);return p;},async shutdown(){const d=reply(await ask({kind:'shutdown'}),'closed');assert.deepEqual(d,{temporaryStoreRemoved:true});assert.deepEqual(await reap(),{code:0,signal:null});}};
}
function localQueue(t){const queue=new ComposerQueue(SCOPE.sessionId,{canDeliver:()=>false,deliver:async()=>assert.fail('no automatic delivery'),changed(){},failed(){}});t.after(()=>{queue.dispose();disposeComposerQueueState(SCOPE.sessionId);});return queue;}
async function sdkFixture(t,blockText,{create=createAgentSession,normalization="none"}={}){const root=await mkdtemp(join(tmpdir(),'pi-queue-custody-faux-'));let session;const entered=Promise.withResolvers(),release=Promise.withResolvers();env(t,'PI_CODING_AGENT_DIR',root);t.after(async()=>{release.resolve();session?.dispose();await rm(root,{recursive:true,force:true});});
 const faux=fauxProvider({models:[{id:'fixture-model',input:['text','image']}]});const modelRuntime=await ModelRuntime.create({credentials:AuthStorage.inMemory(),modelsPath:null,refreshOnCreate:false});modelRuntime.registerNativeProvider(faux.provider);const settingsManager=SettingsManager.inMemory({cacheWarming:'off'});const resourceLoader=new DefaultResourceLoader({cwd:root,agentDir:root,settingsManager,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,extensionFactories:[pi=>{pi.on('input',async event=>{if(event.text===blockText){entered.resolve();await release.promise;}if(normalization!=='none'&&/^fixture input ([1-9]|[12][0-9]|3[0-2])$/.test(event.text))return{action:'transform',text:event.text+(normalization==='altered'?' altered':' normalized'),images:normalization==='altered_image'?event.images.map(a=>({...a,data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC'})):event.images};return{action:'continue'};});}]});await resourceLoader.reload();({session}=await create({cwd:root,agentDir:root,modelRuntime,model:faux.getModel('fixture-model'),sessionManager:SessionManager.inMemory(root,{id:SCOPE.sessionId}),settingsManager,resourceLoader}));await session.bindExtensions({mode:'rpc'});assert.equal(session.sessionId,SCOPE.sessionId);const observed=[];faux.setResponses([ctx=>{observed.push(ctx.messages.filter(m=>m.role==='user').map(m=>m.content));return fauxAssistantMessage([fauxText('fixture model response')]);}]);return{session,faux,entered,release,observed};}
async function prepare(j,queue,n,{mode="follow_up"}={}){const messageId=makeId(n),ticketId='fixture-ticket-'+n,attemptId='fixture-attempt-'+n;const item=queue.enqueue(text(n),[image],messageId);queue.pause();assert.deepEqual(await j.apply({kind:'begin',messageId,ticketId,mode,original:rustInput(n)}),{kind:'prepared'});assert.deepEqual(await j.apply({kind:'enqueue',messageId,ticketId,normalized:rustInput(n,true)}),{kind:'enqueued'});return{n,messageId,ticketId,attemptId,item,mode};}
const row=(j,entry)=>j.projection.entries.find(x=>x.messageId===entry.messageId);
async function beginHandoff(j,entry){assert.deepEqual(await j.apply({kind:'begin_handoff',messageId:entry.messageId,ticketId:entry.ticketId,attemptId:entry.attemptId}),{kind:'handoff_pending'});assert.equal(row(j,entry).phase,'handoff_pending');}
function startAttempt(j,queue,entry,sdk){const ticket={...SCOPE,generation:j.projection.generation,messageId:entry.messageId,delivery:'followUp'};let claimed=false,invocations=0;const isCurrent=k=>k.sessionId===SCOPE.sessionId&&k.incarnationId===SCOPE.incarnationId&&k.generation===j.projection.generation&&k.messageId===entry.messageId&&k.delivery==='followUp'&&j.projection.ownerId==='fixture-owner-1'&&row(j,entry)?.phase==='handoff_pending'&&row(j,entry).ticketId===entry.ticketId&&row(j,entry).ticketGeneration===k.generation&&row(j,entry).attemptId===entry.attemptId;
 const operation=createOwnedInputAttempt(ticket,entry.item).run({isCurrent,normalize:async input=>({...input,text:input.text+' normalized'}),claim:(k,prepared)=>{if(claimed||!isCurrent(k))return false;const record=row(j,entry);assert.deepEqual(record.original,rustInput(entry.n));assert.deepEqual(record.normalized,rustInput(entry.n,true));assert.deepEqual(prepared,{original:facts(record.original),normalized:facts(record.normalized)});assert.deepEqual(queue.snapshot().find(i=>i.id===entry.messageId),entry.item);claimed=true;return true;},invoke:(input,accepted,pinned)=>{invocations++;assert.equal(input.text,text(entry.n,true));assert.deepEqual(input.attachments,[{...image,id:entry.messageId+':0'}]);return sdk.session.prompt(input.text,{source:'rpc',expandPromptTemplates:false,streamingBehavior:pinned.delivery,images:input.attachments.map(({type,data,mimeType})=>({type,data,mimeType})),preflightResult:accepted});}});return{ticket,operation,get invocations(){return invocations;}};}
function assertActualTransport(sdk,n){assert.equal(sdk.faux.state.callCount,1);assert.deepEqual(sdk.observed,[[[{type:'text',text:text(n,true)},image]]]);}
test('actual Rust custody + paused ComposerQueue + pinned SDK: late acceptance after Stop remains held uncertain',real,async t=>{enable(t);const j=await openJournal(t);const queue=localQueue(t);const sdk=await sdkFixture(t,text(1,true));const old=await prepare(j,queue,1),other=await prepare(j,queue,2);const originalRows=queue.snapshot();await beginHandoff(j,old);const a=startAttempt(j,queue,old,sdk);
 await Promise.race([sdk.entered.promise,a.operation.then(r=>{throw Error('SDK hook not reached: '+r.status);})]);assert.equal(a.invocations,1);assert.equal(sdk.faux.state.callCount,0);assert.equal(sdk.session.isIdle,true);
 const generation=j.projection.generation;assert.deepEqual(await j.apply({kind:'stop'}),{kind:'stopped'});assert.equal(j.projection.generation,generation+1);assert.equal(row(j,old).phase,'held_uncertain');assert.equal(row(j,other).phase,'held_unsent');assert.equal(holdPendingComposerInputForReview(SCOPE.sessionId),true);
 await sdk.session.abort();assert.equal(sdk.faux.state.callCount,0);sdk.release.resolve();const late=await a.operation;assert.equal(late.status,'accepted');assert.equal(late.disposition,'started');assert.equal(late.scopeCurrent,false);assert.equal(late.sdkSettlement,'resolved');assert.equal(a.invocations,1);assertActualTransport(sdk,1);
 const observe={kind:'observe',messageId:old.messageId,ticketId:old.ticketId,attemptId:old.attemptId,evidenceId:'fixture-late-evidence',disposition:'accepted'};
 const beforeRejected=j.projection;await j.apply(observe,{reject:'stale_owner',override:{generation}});await j.apply(observe,{reject:'transition'});await j.apply({kind:'review_unsent',messageId:old.messageId,ticketId:old.ticketId,newTicketId:'fixture-forbidden-review'},{reject:'transition'});await j.apply({kind:'begin_handoff',messageId:old.messageId,ticketId:old.ticketId,attemptId:'fixture-forbidden-replay'},{reject:'transition'});assert.deepEqual(await j.inspect(),beforeRejected);
 await assert.rejects(queue.sendNow(old.messageId),/Review/);assert.deepEqual(queue.snapshot(),originalRows.map(item=>({...item,reviewRequired:true})));assert.equal(sdk.faux.state.callCount,1);
 const next=await prepare(j,queue,3);await j.apply({kind:'begin_handoff',messageId:next.messageId,ticketId:next.ticketId,attemptId:next.attemptId},{reject:'transition'});assert.equal(row(j,next).phase,'queued');assert.equal(sdk.faux.state.callCount,1);
 const held=j.projection;assert.deepEqual(await j.checkpoint(),held);assert.deepEqual(await j.inspect(),held);for(const entry of [old,other,next]){assert.deepEqual(row(j,entry).original,rustInput(entry.n));assert.deepEqual(row(j,entry).normalized,rustInput(entry.n,true));}assert.equal(row(j,old).phase,'held_uncertain');assert.equal(row(j,other).phase,'held_unsent');assert.equal(row(j,old).evidenceId,null);assert.equal(j.projection.executionAuthorized,false);assert.equal(sdk.faux.state.callCount,1);await j.shutdown();});
test('separate fresh synthetic session and journal: explicit current handoff/receipt, no replay',real,async t=>{enable(t);const j=await openJournal(t);const queue=localQueue(t);const sdk=await sdkFixture(t,undefined);assert.deepEqual(j.projection.entries,[]);assert.deepEqual(queue.snapshot(),[]);const entry=await prepare(j,queue,4);await beginHandoff(j,entry);const a=startAttempt(j,queue,entry,sdk);const result=await a.operation;assert.equal(result.status,'accepted');assert.equal(result.scopeCurrent,true);assert.equal(result.disposition,'started');assert.equal(result.sdkSettlement,'resolved');assert.equal(a.invocations,1);assertActualTransport(sdk,4);
 const observe={kind:'observe',messageId:entry.messageId,ticketId:entry.ticketId,attemptId:entry.attemptId,evidenceId:'fixture-current-evidence',disposition:'accepted'};assert.deepEqual(await j.apply(observe),{kind:'observed',disposition:'accepted'});assert.equal(row(j,entry).phase,'accepted');assert.deepEqual(queue.take(entry.messageId),entry.item);assert.deepEqual(queue.snapshot(),[]);await j.apply({kind:'begin_handoff',messageId:entry.messageId,ticketId:entry.ticketId,attemptId:'fixture-forbidden-replay'},{reject:'transition'});assert.equal(sdk.faux.state.callCount,1);assert.deepEqual(row(j,entry).original,rustInput(4));assert.deepEqual(row(j,entry).normalized,rustInput(4,true));assert.equal(j.projection.executionAuthorized,false);await j.checkpoint();await j.shutdown();});

const normalizedDigest=input=>sha('pi-independent-queue-normalized-v1\0',JSON.stringify(input));
async function beginProven(j,entry,{rejectWrongDigest=false}={}){const normalizedSha256=normalizedDigest(rustInput(entry.n,true));const command={kind:'begin_proven_handoff',messageId:entry.messageId,ticketId:entry.ticketId,attemptId:entry.attemptId,normalizedSha256};if(rejectWrongDigest)await j.apply({...command,normalizedSha256:'0'.repeat(64)},{reject:'conflict'});const before=j.projection;const effect=await j.apply(command);assert.equal(effect.kind,'handoff_proven');const proof=effect.proof,b=proof.binding;assert.equal(b.ownerId,before.ownerId);assert.equal(b.generation,before.generation);assert.equal(b.revision,before.revision+1);assert.equal(b.previousHeadSha256,before.headSha256);assert.equal(b.normalizedSha256,normalizedSha256);assert.equal(b.mode,entry.mode);assert.equal(row(j,entry).phase,'handoff_pending');assert.equal(row(j,entry).admissionProofSha256,proof.proofSha256);return proof;}
function inputFromPrepared(entry,prepared){return{ text:prepared.text,textSha256:sha(prepared.text),attachments:prepared.images.map((attachment,index)=>{const data=Buffer.from(attachment.data,'base64');return{id:entry.messageId+':'+index,mediaType:attachment.mimeType,sha256:sha(data),byteLength:data.length,bytes:[...data]};})};}
function startProvenAdmission(j,queue,entry,sdk,proof){const binding=proof.binding,committedHead=j.projection.headSha256,committedCustody=j.projection.custodySha256,behavior=entry.mode==='steer'?'steer':'followUp',controller=new AbortController(),receipts=[];let claimed=false,guardCalls=0,preparedInput=null;
 const current=()=>{const p=j.projection,e=row(j,entry);return sdk.session.sessionId===binding.scope.sessionId&&p.scope.sessionId===binding.scope.sessionId&&p.scope.incarnationId===binding.scope.incarnationId&&p.ownerId===binding.ownerId&&p.generation===binding.generation&&p.revision===binding.revision&&p.headSha256===committedHead&&p.custodySha256===committedCustody&&e?.phase==='handoff_pending'&&e.messageId===binding.messageId&&e.ticketId===binding.ticketId&&e.attemptId===binding.attemptId&&e.ticketGeneration===binding.generation&&e.mode===binding.mode&&e.admissionProofSha256===proof.proofSha256;};
 const admission={ticketId:binding.ticketId,proofSha256:proof.proofSha256,signal:controller.signal,authorize(prepared){guardCalls++;if(!prepared.images.every(a=>a.type==="image"&&typeof a.data==="string"&&Buffer.from(a.data,"base64").toString("base64")===a.data))return false;preparedInput=inputFromPrepared(entry,prepared);if(claimed||!current()||prepared.ticketId!==binding.ticketId||prepared.proofSha256!==proof.proofSha256||prepared.behavior!==behavior||normalizedDigest(preparedInput)!==binding.normalizedSha256||JSON.stringify(preparedInput)!==JSON.stringify(rustInput(entry.n,true))||JSON.stringify(queue.snapshot().find(i=>i.id===entry.messageId))!==JSON.stringify(entry.item))return false;claimed=true;return true;},onReceipt(r){receipts.push(r);}};
 const operation=sdk.session[behavior](entry.item.message,entry.item.images,{source:'rpc',queueAdmission:admission});return{operation,controller,receipts,behavior,current,get guardCalls(){return guardCalls;},get claimed(){return claimed;},get preparedInput(){return preparedInput;}};
}
const proofObservation=(entry,proof,observation,evidenceId,kind='observe_proven')=>({kind,messageId:entry.messageId,ticketId:entry.ticketId,attemptId:entry.attemptId,proofSha256:proof.proofSha256,evidenceId,observation});
test('committed Rust proof authorizes exact final SDK normalized PNG and current native steer append',real,async t=>{enable(t);const owned=await overlay(t),j=await openJournal(t),queue=localQueue(t),sdk=await sdkFixture(t,undefined,{create:owned.createAgentSession,normalization:'exact'});assert.equal(sdk.session instanceof owned.AgentSession,true);const entry=await prepare(j,queue,5,{mode:'steer'}),proof=await beginProven(j,entry,{rejectWrongDigest:true});const a=startProvenAdmission(j,queue,entry,sdk,proof);assert.equal(await a.operation,'queued');assert.equal(a.guardCalls,1);assert.equal(a.claimed,true);assert.deepEqual(a.preparedInput,rustInput(5,true));assert.deepEqual(a.receipts,[{ticketId:entry.ticketId,proofSha256:proof.proofSha256,behavior:'steer',observation:'queued'}]);assert.equal(a.current(),true);assert.equal(sdk.faux.state.callCount,0);assert.equal(sdk.session.isIdle,true);assert.deepEqual(sdk.session.getSteeringMessages(),[text(5,true)]);assert.deepEqual(sdk.session.agent.peekQueuedMessages()[0].content,[{type:'text',text:text(5,true)},image]);assert.deepEqual(queue.snapshot(),[entry.item]);
 const observe=proofObservation(entry,proof,a.receipts[0].observation,'fixture-proof-accepted');const pending=j.projection;await j.apply({...observe,proofSha256:'0'.repeat(64)},{reject:'transition'});await j.apply({kind:'observe',messageId:entry.messageId,ticketId:entry.ticketId,attemptId:entry.attemptId,evidenceId:'fixture-legacy-bypass',disposition:'accepted'},{reject:'transition'});assert.deepEqual(await j.inspect(),pending);assert.deepEqual(await j.apply(observe),{kind:'observed_proven',observation:'queued',disposition:'accepted'});assert.equal(row(j,entry).phase,'accepted');assert.deepEqual(queue.take(entry.messageId),entry.item);assert.deepEqual(queue.snapshot(),[]);assert.equal(j.projection.executionAuthorized,false);
 // Native historical receipt means append, not provider completion. Only separately explicit synthetic prompt consumes it.
 await sdk.session.prompt('fixture current control');assert.equal(sdk.faux.state.callCount,1);assert.equal(sdk.session.agent.hasQueuedMessages(),false);assert.deepEqual(sdk.observed,[[[{type:'text',text:'fixture current control'}],[{type:'text',text:text(5,true)},image]]]);await j.apply({kind:'begin_proven_handoff',messageId:entry.messageId,ticketId:entry.ticketId,attemptId:'fixture-proven-replay',normalizedSha256:proof.binding.normalizedSha256},{reject:'transition'});assert.equal(sdk.faux.state.callCount,1);const final=await j.checkpoint();assert.equal(final.entries[0].admissionProofSha256,proof.proofSha256);assert.deepEqual(final.entries[0].original,rustInput(5));assert.deepEqual(final.entries[0].normalized,rustInput(5,true));await j.shutdown();});

test('revoked delayed SDK hook supplies exact not_queued receipt; only explicit reviewed old proof reconciliation holds unsent',real,async t=>{enable(t);const owned=await overlay(t),j=await openJournal(t),queue=localQueue(t),sdk=await sdkFixture(t,text(6),{create:owned.createAgentSession,normalization:'exact'});const entry=await prepare(j,queue,6),other=await prepare(j,queue,7);const originals=queue.snapshot();const proof=await beginProven(j,entry);const a=startProvenAdmission(j,queue,entry,sdk,proof);await Promise.race([sdk.entered.promise,a.operation.then(()=>{throw Error('SDK hook not reached');})]);assert.equal(a.guardCalls,0);assert.equal(sdk.session.agent.hasQueuedMessages(),false);assert.equal(sdk.faux.state.callCount,0);
 // Local cancellation fence FIRST, before waiting for the durable Stop commitment.
 a.controller.abort();assert.deepEqual(await j.apply({kind:'stop'}),{kind:'stopped'});assert.equal(j.projection.generation,proof.binding.generation+1);assert.equal(row(j,entry).phase,'held_uncertain');assert.equal(row(j,other).phase,'held_unsent');assert.equal(holdPendingComposerInputForReview(SCOPE.sessionId),true);await sdk.session.abort();sdk.release.resolve();const expected={ticketId:entry.ticketId,proofSha256:proof.proofSha256,behavior:'followUp',observation:'not_queued',reason:'cancelled'};await assert.rejects(a.operation,e=>{assert.equal(e.code,'owned_queue_not_enqueued');assert.deepEqual(e.queueAdmissionReceipt,expected);return true;});assert.deepEqual(a.receipts,[expected]);assert.equal(a.guardCalls,0);assert.equal(a.claimed,false);assert.equal(a.current(),false);assert.equal(sdk.session.agent.hasQueuedMessages(),false);assert.equal(sdk.faux.state.callCount,0);
 const observe=proofObservation(entry,proof,a.receipts[0].observation,'fixture-stale-not-queued');const held=j.projection;await j.apply(observe,{reject:'stale_owner',override:{generation:proof.binding.generation}});await j.apply(observe,{reject:'transition'});await j.apply({...observe,kind:'reconcile_proven',proofSha256:'0'.repeat(64),evidenceId:'fixture-wrong-proof-review'},{reject:'transition'});await j.apply({...observe,kind:'reconcile_proven',attemptId:'fixture-wrong-attempt',evidenceId:'fixture-wrong-attempt-review'},{reject:'transition'});await j.apply({kind:'reconcile',messageId:entry.messageId,ticketId:entry.ticketId,attemptId:entry.attemptId,evidenceId:'fixture-legacy-review',disposition:'confirmed_unsent'},{reject:'transition'});assert.deepEqual(await j.inspect(),held);assert.equal(row(j,entry).phase,'held_uncertain');
 // Explicit fixture-only review decision, after verifying exact actual native receipt; never automatic replay or execution authorization.
 const reviewed=proofObservation(entry,proof,a.receipts[0].observation,'fixture-explicit-reviewed-not-queued','reconcile_proven');assert.deepEqual(await j.apply(reviewed),{kind:'observed_proven',observation:'not_queued',disposition:'confirmed_unsent'});assert.equal(row(j,entry).phase,'held_unsent');assert.equal(row(j,entry).evidenceId,reviewed.evidenceId);assert.equal(row(j,other).phase,'held_unsent');assert.deepEqual(queue.snapshot(),originals.map(item=>({...item,reviewRequired:true})));await assert.rejects(queue.sendNow(entry.messageId),/Review/);assert.equal(sdk.faux.state.callCount,0);const final=await j.checkpoint();assert.deepEqual(await j.inspect(),final);assert.deepEqual(row(j,entry).original,rustInput(6));assert.deepEqual(row(j,entry).normalized,rustInput(6,true));assert.equal(row(j,entry).admissionProofSha256,proof.proofSha256);assert.equal(j.projection.executionAuthorized,false);
 // A separately explicit SDK fixture prompt proves no hidden stale native queue. No durable old row reviewed into delivery.
 await sdk.session.prompt('fixture fresh manual control');assert.equal(sdk.faux.state.callCount,1);assert.deepEqual(sdk.observed,[[[{type:'text',text:'fixture fresh manual control'}]]]);assert.equal(row(j,entry).phase,'held_unsent');assert.deepEqual(queue.snapshot(),originals.map(item=>({...item,reviewRequired:true})));await j.shutdown();});

for(const normalization of ['altered','altered_image'])test('current committed proof rejects actual SDK normalized payload mismatch before append: '+normalization,real,async t=>{enable(t);const owned=await overlay(t),j=await openJournal(t),queue=localQueue(t),sdk=await sdkFixture(t,undefined,{create:owned.createAgentSession,normalization});const entry=await prepare(j,queue,8,{mode:'steer'}),proof=await beginProven(j,entry),a=startProvenAdmission(j,queue,entry,sdk,proof);await assert.rejects(a.operation,e=>e.code==='owned_queue_not_enqueued'&&e.queueAdmissionReceipt.reason==='guard_denied');assert.equal(a.guardCalls,1);assert.equal(a.claimed,false);if(normalization==='altered'){assert.equal(a.preparedInput.text,text(8)+' altered');assert.deepEqual(a.preparedInput.attachments,rustInput(8,true).attachments);}else{assert.equal(a.preparedInput.text,text(8,true));assert.notEqual(a.preparedInput.attachments[0].sha256,rustInput(8,true).attachments[0].sha256);assert.notDeepEqual(a.preparedInput.attachments[0].bytes,rustInput(8,true).attachments[0].bytes);}assert.notEqual(normalizedDigest(a.preparedInput),proof.binding.normalizedSha256);assert.deepEqual(a.receipts,[{ticketId:entry.ticketId,proofSha256:proof.proofSha256,behavior:'steer',observation:'not_queued',reason:'guard_denied'}]);assert.equal(sdk.session.agent.hasQueuedMessages(),false);assert.equal(sdk.faux.state.callCount,0);assert.deepEqual(await j.apply(proofObservation(entry,proof,a.receipts[0].observation,'fixture-mismatch-evidence')),{kind:'observed_proven',observation:'not_queued',disposition:'confirmed_unsent'});assert.equal(row(j,entry).phase,'held_unsent');assert.equal(holdPendingComposerInputForReview(SCOPE.sessionId),true);assert.deepEqual(queue.snapshot(),[{...entry.item,reviewRequired:true}]);assert.deepEqual(row(j,entry).original,rustInput(8));assert.deepEqual(row(j,entry).normalized,rustInput(8,true));assert.equal(j.projection.executionAuthorized,false);await j.shutdown();});

// Deliberate malformed commands for the Rust negative cases only. The
// successful source mapping/claim/reconciliation uses the app-owned module.
const captureDigest=c=>sha('pi-independent-native-queue-capture-v1\0',JSON.stringify(c));

test('actual complete two-mode SDK source capture/extraction binds Rust retirement and lost reply reconciliation without replay',real,async t=>{
 enable(t);
 const owned=await overlayNativeCapture(t),j=await openJournal(t),queue=localQueue(t),sdk=await sdkFixture(t,undefined,{create:owned.createAgentSession,normalization:'exact'});
 assert.equal(sdk.session instanceof owned.AgentSession,true);assert.equal(sdk.session.agent instanceof owned.Agent,true);
 const registry=new Map(),accepted=[];
 for(const [n,mode] of [[1,'steer'],[2,'follow_up'],[3,'steer']]){
  const entry=await prepare(j,queue,n,{mode}),proof=await beginProven(j,entry);
  const a=startProvenAdmission(j,queue,entry,sdk,proof);
  assert.equal(await a.operation,'queued');assert.equal(a.claimed,true);assert.equal(a.guardCalls,1);
  assert.deepEqual(a.preparedInput,rustInput(n,true));
  assert.deepEqual(a.receipts,[{ticketId:entry.ticketId,proofSha256:proof.proofSha256,behavior:a.behavior,observation:'queued'}]);
  assert.deepEqual(await j.apply(proofObservation(entry,proof,a.receipts[0].observation,'fixture-source-queued-'+n)),{kind:'observed_proven',observation:'queued',disposition:'accepted'});
  assert.deepEqual(queue.take(entry.messageId),entry.item);
  registry.set(proof.proofSha256,{entry,proof});accepted.push(entry);
 }
 // Another app-owned item never enters the SDK. Its exact bytes must survive
 // ownership retirement alongside the extracted native rows.
 const unrelated=await prepare(j,queue,4);
 assert.deepEqual(queue.snapshot(),[unrelated.item]);
 assert.equal(sdk.faux.state.callCount,0);assert.equal(sdk.session.isIdle,true);
 assert.deepEqual(sdk.session.getSteeringMessages(),[text(1,true),text(3,true)]);
 assert.deepEqual(sdk.session.getFollowUpMessages(),[text(2,true)]);
 const retiredCapture=sdk.session.beginOwnedQueueCapture();
 assert.equal(retiredCapture.status,'captured');
 // Cancel only before the durable prepare/any destructive action. The old
 // source token must never acquire a second lease or extract after cancel.
 sdk.session.cancelOwnedQueueCapture(retiredCapture);
 assert.equal(sdk.session.compareExtractOwnedQueue(retiredCapture).status,'blocked');
 const native=sdk.session.beginOwnedQueueCapture();
 assert.equal(native.status,'captured');
 assert.notEqual(native.captureId,retiredCapture.captureId);
 assert.ok(native.revision>retiredCapture.revision);
 assert.ok(Object.isFrozen(native)&&Object.isFrozen(native.steering)&&Object.isFrozen(native.followUp));
 for(const sourceRow of [...native.steering,...native.followUp])assert.ok(Object.isFrozen(sourceRow)&&Object.isFrozen(sourceRow.images)&&sourceRow.images.every(Object.isFrozen));
 const adapter=createExperimentalNativeQueueRetirementV1({sourceIdentity:sdk.session,sourceSessionId:sdk.session.sessionId,projection:j.projection,admissionProofs:[...registry.values()].map(x=>x.proof)});
 assert.equal(adapter.schemaVersion,1);
 const initialProjection=j.projection;
 assert.throws(()=>adapter.prepareCapture({},initialProjection,native,'fixture-owner-2'),e=>e.code==='stale');
 assert.throws(()=>adapter.prepareCapture(sdk.session,{...initialProjection,revision:initialProjection.revision-1},native,'fixture-owner-2'),e=>e.code==='stale');
 const wrongNative={...native,steering:[...native.steering].reverse()};
 assert.throws(()=>adapter.prepareCapture(sdk.session,initialProjection,wrongNative,'fixture-owner-2'),e=>e.code==='invalid');
 const command=adapter.prepareCapture(sdk.session,initialProjection,native,'fixture-owner-2'),capture=command.capture;
 assert.throws(()=>adapter.prepareCapture(sdk.session,initialProjection,native,'fixture-owner-2'),e=>e.code==='duplicate');
 assert.deepEqual(capture.steering.map(r=>r.messageId),[makeId(1),makeId(3)]);
 assert.deepEqual(capture.followUp.map(r=>r.messageId),[makeId(2)]);
 const before=j.projection;
 const partial={...capture,steering:capture.steering.slice(1)};
 const reordered={...capture,steering:[...capture.steering].reverse()};
 for(const invalid of [partial,reordered]){
  await j.apply({kind:'prepare_native_retirement',nextOwnerId:'fixture-owner-2',capture:invalid,captureSha256:captureDigest(invalid)},{reject:'conflict'});
 }
 assert.deepEqual(await j.inspect(),before);
 const preparation=await j.apply(command);
 assert.equal(preparation.kind,'native_retirement_prepared');
 assert.deepEqual(j.projection.nativeRetirement,preparation.proof);
 const preparedCommit=j.lastCommit;
 assert.throws(()=>adapter.confirmPrepared(sdk.session,native,j.projection,preparedCommit.envelope.requestId,{...preparedCommit.receipt,duplicate:true}),e=>e.code==='stale');
 adapter.confirmPrepared(sdk.session,native,j.projection,preparedCommit.envelope.requestId,preparedCommit.receipt);
 // An invented JSON lookalike is not the opaque source token. Its refusal
 // must leave native rows in place and never run the provider.
 const lookalike=structuredClone(native);
 const refused=sdk.session.compareExtractOwnedQueue(lookalike);
 assert.equal(refused.status,'blocked');
 assert.deepEqual(sdk.session.getSteeringMessages(),[text(1,true),text(3,true)]);
 assert.deepEqual(sdk.session.getFollowUpMessages(),[text(2,true)]);
 assert.equal(sdk.faux.state.callCount,0);
 await j.apply({kind:'stop'},{reject:'transition'});
 assert.throws(()=>adapter.claimExtraction(sdk.session,lookalike,j.projection),e=>e.code==='stale');
 adapter.claimExtraction(sdk.session,native,j.projection);
 assert.throws(()=>adapter.claimExtraction(sdk.session,native,j.projection),e=>e.code==='duplicate');
 const actualReceipt=sdk.session.compareExtractOwnedQueue(native);
 assert.throws(()=>adapter.mapExtraction({},native,j.projection,actualReceipt),e=>e.code==='stale');
 const complete=adapter.mapExtraction(sdk.session,native,j.projection,actualReceipt);
 assert.deepEqual(complete.extraction.steering,capture.steering);assert.deepEqual(complete.extraction.followUp,capture.followUp);
 assert.throws(()=>adapter.mapExtraction(sdk.session,native,j.projection,actualReceipt),e=>e.code==='duplicate');
 assert.equal(sdk.session.agent.hasQueuedMessages(),false);assert.deepEqual(sdk.session.getSteeringMessages(),[]);assert.deepEqual(sdk.session.getFollowUpMessages(),[]);
 assert.equal(sdk.session.compareExtractOwnedQueue(native).status,'blocked');
 assert.equal(sdk.session.beginOwnedQueueCapture().status,'blocked');
 const extractionSha256=complete.extractionSha256;
 assert.equal(sdk.faux.state.callCount,0);
 // Simulate lost app acknowledgement AFTER actual native extraction: the old
 // SDK stays fenced; the durable old owner retains original bytes. A new
 // writer connection cannot silently reapply/auto-complete the source receipt.
 await j.apply({kind:'mark_native_retirement_unknown',proofSha256:preparation.proof.proofSha256,evidenceId:'fixture-extraction-reply-held'});
 const unknownCommit=j.lastCommit;
 assert.equal(j.projection.nativeRetirement.state,'uncertain');
 assert.equal(j.projection.ownerId,before.ownerId);
 assert.deepEqual(j.projection.entries,before.entries);
 const uncertain=await j.checkpoint();
 assert.deepEqual(await j.inspect(),uncertain);
 assert.equal(complete.kind,'complete_native_retirement');
 await j.apply(complete,{reject:'transition'});
 await j.apply({...complete,kind:'reconcile_native_retirement',extractionSha256:'0'.repeat(64)},{reject:'conflict'});
 assert.deepEqual(await j.inspect(),uncertain);
 const reconciled=adapter.reconcileAfterUnknown(sdk.session,native,j.projection,unknownCommit.envelope.requestId,unknownCommit.envelope.command.evidenceId,unknownCommit.receipt);
 assert.deepEqual(reconciled,{...complete,kind:'reconcile_native_retirement'});
 assert.throws(()=>adapter.reconcileAfterUnknown(sdk.session,native,j.projection,unknownCommit.envelope.requestId,unknownCommit.envelope.command.evidenceId,unknownCommit.receipt),e=>e.code==='duplicate');
 assert.deepEqual(await j.apply(reconciled),{kind:'native_inventory_transferred',proofSha256:preparation.proof.proofSha256,extractionSha256});
 const after=j.projection;
 assert.equal(after.ownerId,'fixture-owner-2');assert.equal(after.generation,before.generation+1);assert.equal(after.nativeRetirement,undefined);
 for(const entry of accepted){
  const value=row(j,entry);
  assert.equal(value.phase,'held_extracted');assert.deepEqual(value.original,rustInput(entry.n));assert.deepEqual(value.normalized,rustInput(entry.n,true));
  assert.deepEqual(value.nativeQueueMark,{kind:'extracted',sourceReceiptSha256:extractionSha256});
 }
 assert.equal(row(j,unrelated).phase,'held_unsent');
 assert.deepEqual(row(j,unrelated).original,rustInput(4));assert.deepEqual(row(j,unrelated).normalized,rustInput(4,true));
 assert.equal(holdPendingComposerInputForReview(SCOPE.sessionId),true);
 assert.deepEqual(queue.snapshot(),[{...unrelated.item,reviewRequired:true}]);
 assert.equal(after.executionAuthorized,false);assert.equal(sdk.faux.state.callCount,0);
 assert.equal(sdk.session.agent.hasQueuedMessages(),false);
 await assert.rejects(sdk.session.prompt('fixture no old owner execution'),e=>e.code==='owned_queue_fenced');
 assert.equal(sdk.faux.state.callCount,0);
 await j.checkpoint();await j.shutdown();
});

test('actual unmapped native and pending SDK source blockers deny complete retirement without fabricated source receipt',real,async t=>{
 enable(t);
 const owned=await overlayNativeCapture(t),j=await openJournal(t),queue=localQueue(t),sdk=await sdkFixture(t,text(1),{create:owned.createAgentSession,normalization:'exact'});
 // Begin a real asynchronous owned preflight, before actual native append.
 const entry=await prepare(j,queue,1),proof=await beginProven(j,entry),a=startProvenAdmission(j,queue,entry,sdk,proof);
 await Promise.race([sdk.entered.promise,a.operation.then(()=>{throw Error('pending SDK hook not reached');})]);
 const pending=sdk.session.beginOwnedQueueCapture();
 assert.equal(pending.status,'blocked');assert.equal(pending.reason,'pending');assert.ok(pending.pendingCount>0);
 assert.equal(sdk.session.agent.hasQueuedMessages(),false);
 assert.equal(row(j,entry).phase,'handoff_pending');
 assert.equal(j.projection.nativeRetirement,undefined);
 a.controller.abort();sdk.release.resolve();
 await assert.rejects(a.operation,e=>e.code==='owned_queue_not_enqueued'&&e.queueAdmissionReceipt.observation==='not_queued');
 await j.apply(proofObservation(entry,proof,a.receipts[0].observation,'fixture-pending-cancelled'));
 assert.equal(row(j,entry).phase,'held_unsent');
 // Legacy SDK append lacks a durable native row mapping. An empty app
 // inventory is not a complete native source capture; do not extract it.
 assert.equal(await sdk.session.steer('fixture opaque source'), 'queued');
 const opaque=sdk.session.beginOwnedQueueCapture();
 assert.equal(opaque.status,'blocked');assert.equal(opaque.reason,'opaque');assert.ok(opaque.opaqueCount>0);
 assert.equal(sdk.session.agent.hasQueuedMessages(),true);
 assert.deepEqual(sdk.session.getSteeringMessages(),['fixture opaque source']);
 assert.equal(j.projection.nativeRetirement,undefined);
 assert.equal(row(j,entry).phase,'held_unsent');assert.equal(j.projection.executionAuthorized,false);
 assert.equal(sdk.faux.state.callCount,0);
 await j.checkpoint();await j.shutdown();
});

test('actual extraction with corrupted adapter receipt remains unresolved and cannot be remapped or replayed',real,async t=>{
 enable(t);
 const owned=await overlayNativeCapture(t),j=await openJournal(t),queue=localQueue(t),sdk=await sdkFixture(t,undefined,{create:owned.createAgentSession,normalization:'exact'});
 const entry=await prepare(j,queue,1,{mode:'follow_up'}),proof=await beginProven(j,entry),a=startProvenAdmission(j,queue,entry,sdk,proof);
 assert.equal(await a.operation,'queued');assert.equal(a.claimed,true);assert.equal(a.receipts[0].observation,'queued');
 await j.apply(proofObservation(entry,proof,a.receipts[0].observation,'fixture-unknown-source-queued'));
 assert.deepEqual(queue.take(entry.messageId),entry.item);
 const before=j.projection,factory={sourceIdentity:sdk.session,sourceSessionId:sdk.session.sessionId,projection:before,admissionProofs:[proof]};
 assert.throws(()=>createExperimentalNativeQueueRetirementV1({...factory,admissionProofs:[proof,proof]}),e=>e.code==='duplicate');
 assert.throws(()=>createExperimentalNativeQueueRetirementV1({...factory,admissionProofs:[{...proof,proofSha256:'0'.repeat(64)}]}),e=>e.code==='invalid');
 const adapter=createExperimentalNativeQueueRetirementV1(factory),native=sdk.session.beginOwnedQueueCapture();
 assert.equal(native.status,'captured');
 const prepareCommand=adapter.prepareCapture(sdk.session,before,native,'fixture-owner-2');
 const preparation=await j.apply(prepareCommand),preparedCommit=j.lastCommit;
 adapter.confirmPrepared(sdk.session,native,j.projection,preparedCommit.envelope.requestId,preparedCommit.receipt);
 adapter.claimExtraction(sdk.session,native,j.projection);
 const actual=sdk.session.compareExtractOwnedQueue(native);
 assert.equal(actual.status,'extracted');assert.equal(actual.remainingOpaque,0);
 assert.equal(sdk.session.agent.hasQueuedMessages(),false);
 // Inject a corrupted app-side receipt copy AFTER the actual extraction;
 // the real SDK did not emit this corrupted evidence. Never manufacture a
 // durable completion from it or silently retry the native extraction.
 const corrupted={...actual,remainingOpaque:1};
 assert.throws(()=>adapter.mapExtraction(sdk.session,native,j.projection,corrupted),e=>e.code==='uncertain');
 assert.equal(adapter.state,'uncertain');
 assert.throws(()=>adapter.mapExtraction(sdk.session,native,j.projection,actual),e=>e.code==='phase');
 assert.equal(sdk.session.compareExtractOwnedQueue(native).status,'blocked');
 await j.apply({kind:'mark_native_retirement_unknown',proofSha256:preparation.proof.proofSha256,evidenceId:'fixture-invalid-extraction-receipt'});
 const unknownCommit=j.lastCommit,held=await j.checkpoint();
 assert.equal(held.nativeRetirement.state,'uncertain');assert.equal(held.ownerId,before.ownerId);assert.equal(held.generation,before.generation);
 assert.deepEqual(held.entries,before.entries);
 assert.throws(()=>adapter.reconcileAfterUnknown(sdk.session,native,held,unknownCommit.envelope.requestId,unknownCommit.envelope.command.evidenceId,unknownCommit.receipt),e=>e.code==='phase');
 await j.apply({kind:'stop'},{reject:'transition'});
 assert.deepEqual(await j.inspect(),held);
 assert.deepEqual(row(j,entry).original,rustInput(1));assert.deepEqual(row(j,entry).normalized,rustInput(1,true));assert.equal(j.projection.executionAuthorized,false);
 await assert.rejects(sdk.session.prompt('fixture no uncertain owner execution'),e=>e.code==='owned_queue_fenced');
 assert.equal(sdk.faux.state.callCount,0);
 await j.shutdown();
});

async function setupRemoval(t, modes) {
 enable(t); const owned=await overlayNativeCapture(t),j=await openJournal(t,{scale:modes.length>8}),queue=localQueue(t),sdk=await sdkFixture(t,undefined,{create:owned.createAgentSession,normalization:'exact'});
 const entries=[],proofs=[];
 for(const [i,mode] of modes.entries()){
  const entry=await prepare(j,queue,i+1,{mode}),proof=await beginProven(j,entry),a=startProvenAdmission(j,queue,entry,sdk,proof);
  assert.equal(await a.operation,'queued');assert.equal(a.claimed,true);
  await j.apply(proofObservation(entry,proof,'queued','fixture-removal-accepted-'+(i+1)));
  assert.deepEqual(queue.take(entry.messageId),entry.item);entries.push(entry);proofs.push(proof);
 }
 const factory=()=>createExperimentalNativeQueueRemovalV1({sourceIdentity:sdk.session,sourceSessionId:sdk.session.sessionId,projection:j.projection,admissionProofs:proofs});
 return{j,queue,sdk,entries,proofs,factory};
}
for(const steeringMode of ['one-at-a-time','all'])test('actual SDK '+steeringMode+' native dequeue receipts persist delivery, not model completion',real,async t=>{
 const {j,sdk,entries,factory}=await setupRemoval(t,['steer','steer','follow_up']);
 sdk.session.agent.steeringMode=steeringMode;
 // Actual native loop's drain callback, no model invocation at all.
 const native=sdk.session.agent.createLoopConfig();
 const initial=await native.getSteeringMessages();assert.equal(initial.length,steeringMode==='all'?2:1);
 if(steeringMode==='one-at-a-time')assert.equal((await native.getSteeringMessages()).length,1);
 assert.equal((await native.getFollowUpMessages()).length,1);
 assert.equal(sdk.faux.state.callCount,0);
 const observed=sdk.session.inspectOwnedQueueRemovalReceipts();assert.equal(observed.status,'observed');assert.equal(observed.receipts.length,3);
 assert.ok(observed.receipts.every(r=>r.disposition==='dequeued_for_delivery'));
 const adapter=factory(),before=j.projection;
 assert.throws(()=>adapter.mapObservation({},before,observed),e=>e.code==='stale');
 const command=adapter.mapObservation(sdk.session,before,observed);
 assert.throws(()=>adapter.mapObservation(sdk.session,before,observed),e=>e.code==='duplicate');
 const malformed=structuredClone(command);malformed.receipt.rows[1].row.normalizedSha256='0'.repeat(64);
 await j.apply(malformed,{reject:'conflict'});assert.deepEqual(await j.inspect(),before);
 const applied=await j.apply(command);
 assert.equal(applied.kind,'native_removals_observed');
 for(const entry of entries){assert.equal(row(j,entry).phase,'accepted');assert.deepEqual(row(j,entry).nativeQueueMark,{kind:'consumed',sourceReceiptSha256:applied.sourceReceiptSha256});assert.deepEqual(row(j,entry).original,rustInput(entry.n));}
 await j.apply(command,{reject:'conflict'});assert.deepEqual(await j.checkpoint(),j.projection);
 assert.equal(j.projection.executionAuthorized,false);assert.equal(sdk.faux.state.callCount,0);await j.shutdown();
});
test('actual exact compare-recall maps selected native rows to reviewed custody, preserving unselected row',real,async t=>{
 const {j,sdk,entries,proofs,factory}=await setupRemoval(t,['steer','steer','follow_up']);
 const before=j.projection,adapter=factory(),capture=sdk.session.beginOwnedQueueCapture();
 assert.equal(capture.status,'captured');const ids=[capture.steering[1].queueRowId,capture.followUp[0].queueRowId];
 adapter.claimRecall(sdk.session,before,capture,ids);
 const recalled=sdk.session.compareRecallOwnedQueue(capture,ids);assert.equal(recalled.status,'recalled');
 const observed=sdk.session.inspectOwnedQueueRemovalReceipts();assert.equal(observed.status,'observed');
 // Without the exact local capture/selection and direct receipt, historical
 // recall alone is not explicit review authority.
 assert.throws(()=>factory().mapObservation(sdk.session,before,observed),e=>e.code==='uncertain');
 const command=adapter.mapObservation(sdk.session,before,observed,{sourceToken:capture,result:recalled});
 assert.equal(command.receipt.rows.length,2);
 await j.apply(command,{reject:'stale_owner',override:{generation:before.generation+1}});
 const applied=await j.apply(command);assert.equal(applied.kind,'native_removals_observed');
 assert.equal(row(j,entries[0]).phase,'accepted');assert.equal(row(j,entries[0]).nativeQueueMark,undefined);
 for(const entry of entries.slice(1)){assert.equal(row(j,entry).phase,'held_extracted');assert.deepEqual(row(j,entry).nativeQueueMark,{kind:'recalled',sourceReceiptSha256:applied.sourceReceiptSha256});assert.deepEqual(row(j,entry).normalized,rustInput(entry.n,true));}
 assert.deepEqual(await j.checkpoint(),j.projection);
 assert.deepEqual(sdk.session.getSteeringMessages(),[text(1,true)]);assert.deepEqual(sdk.session.getFollowUpMessages(),[]);
 await j.apply(command,{reject:'conflict'});
 const next='fixture-reviewed-recall-ticket';
 assert.deepEqual(await j.apply({kind:'review_extracted',messageId:entries[1].messageId,ticketId:entries[1].ticketId,newTicketId:next}),{kind:'extracted_reviewed'});
 assert.equal(row(j,entries[1]).phase,'queued');assert.equal(row(j,entries[1]).ticketId,next);assert.equal(row(j,entries[1]).admissionProofSha256,undefined);
 assert.equal(sdk.faux.state.callCount,0);assert.equal(j.projection.executionAuthorized,false);
 assert.equal(proofs.length,3);await j.shutdown();
});
test('actual legacy clear is durably uncertain, cannot be reviewed as unsent or overwrite historical receipt',real,async t=>{
 const {j,sdk,entries,proofs,factory}=await setupRemoval(t,['follow_up']);
 const adapter=factory(),before=j.projection;
 assert.deepEqual(sdk.session.clearQueue(),{steering:[],followUp:[text(1,true)]});
 const observed=sdk.session.inspectOwnedQueueRemovalReceipts();assert.equal(observed.status,'observed');
 assert.equal(observed.receipts[0].disposition,'legacy_cleared');
 const command=adapter.mapObservation(sdk.session,before,observed);
 const applied=await j.apply(command),entry=entries[0];
 assert.equal(row(j,entry).phase,'held_uncertain');assert.deepEqual(row(j,entry).nativeQueueMark,{kind:'legacy_cleared',sourceReceiptSha256:applied.sourceReceiptSha256});assert.deepEqual(row(j,entry).normalized,rustInput(1,true));
 await j.apply(proofObservation(entry,proofs[0],'not_queued','fixture-false-unsent','reconcile_proven'),{reject:'transition'});
 await j.apply({kind:'review_unsent',messageId:entry.messageId,ticketId:entry.ticketId,newTicketId:'fixture-unsafe-replay'},{reject:'transition'});
 assert.deepEqual(await j.checkpoint(),j.projection);assert.equal(sdk.faux.state.callCount,0);assert.equal(j.projection.executionAuthorized,false);await j.shutdown();
});

test('actual incremental SDK receipt ledger: reviewed unknown recall, restart, exact suffix with historical prior proof',real,async t=>{
 const {j,sdk,entries,proofs}=await setupRemoval(t,['steer','steer','follow_up']);
 const factory=()=>createExperimentalNativeQueueRemovalLedgerV1({sourceIdentity:sdk.session,sourceSessionId:sdk.session.sessionId,projection:j.projection,admissionProofs:proofs});
 const before=j.projection,adapter=factory(),capture=sdk.session.beginOwnedQueueCapture(),selected=[capture.steering[0].queueRowId];
 assert.equal(capture.status,'captured');adapter.claimRecall(sdk.session,before,capture,selected);
 const actual=sdk.session.compareRecallOwnedQueue(capture,selected);assert.equal(actual.status,'recalled');
 const observed=sdk.session.inspectOwnedQueueRemovalReceipts();assert.equal(observed.status,'observed');assert.equal(observed.receipts.length,1);
 // Simulate corrupted app-side reply after genuine native removal. The old
 // source operation cannot repeat. Exact retained authentic evidence can be
 // manually reviewed once against the same authoritative journal readback.
 const corrupt=structuredClone(actual);corrupt.receipts[0].timestamp++;
 assert.throws(()=>adapter.mapObservation(sdk.session,before,observed,{sourceToken:capture,result:corrupt}),e=>e.code==='uncertain');
 assert.equal(adapter.state,'uncertain');assert.equal(sdk.session.compareRecallOwnedQueue(capture,selected).status,'blocked');
 assert.throws(()=>adapter.mapObservation(sdk.session,before,observed,{sourceToken:capture,result:actual}),e=>e.code==='duplicate');
 assert.deepEqual(await j.checkpoint(),before);
 const command=adapter.recoverRecall(sdk.session,j.projection,observed,{sourceToken:capture,result:actual},'fixture-review-retained-recall');
 assert.equal(command.kind,'observe_native_removal_ledger');assert.equal(command.ledger.recallProof.reviewId,'fixture-review-retained-recall');
 await j.apply({...command,ledger:{...command.ledger,recallProof:null}},{reject:'conflict'});
 await j.apply({...command,ledger:{...command.ledger,recallProof:{...command.ledger.recallProof,selectedRowIds:['fixture-wrong-row']}}},{reject:'conflict'});
 assert.deepEqual(await j.inspect(),before);
 assert.throws(()=>adapter.recoverRecall(sdk.session,j.projection,observed,{sourceToken:capture,result:actual},'fixture-review-duplicate'),e=>e.code==='phase');
 const first=await j.apply(command);assert.equal(first.cursor.count,1);
 assert.equal(row(j,entries[0]).phase,'held_extracted');
 assert.deepEqual(await j.checkpoint(),j.projection);
 // Explicit review changes the live ticket. The durable prefix is still
 // verified from historical proof and timestamp, never current-ticket guess.
 await j.apply({kind:'review_extracted',messageId:entries[0].messageId,ticketId:entries[0].ticketId,newTicketId:'fixture-new-reviewed-recall'});
 assert.equal(row(j,entries[0]).ticketId,'fixture-new-reviewed-recall');
 const loop=sdk.session.agent.createLoopConfig();
 assert.equal((await loop.getSteeringMessages()).length,1);assert.equal((await loop.getFollowUpMessages()).length,1);
 const full=sdk.session.inspectOwnedQueueRemovalReceipts();assert.equal(full.status,'observed');assert.equal(full.receipts.length,3);
 const current=j.projection;
 for(const invalid of [
  {...full,coverageComplete:false},
  {...full,receipts:full.receipts.slice(1)},
  {...full,receipts:[{...full.receipts[0],timestamp:full.receipts[0].timestamp+1},...full.receipts.slice(1)]},
  {...full,receipts:[full.receipts[1],full.receipts[0],full.receipts[2]]},
 ]) assert.throws(()=>factory().mapObservation(sdk.session,current,invalid),e=>e.code==='uncertain');
 const secondCommand=factory().mapObservation(sdk.session,current,full);
 assert.deepEqual(secondCommand.ledger.previousCursor,first.cursor);
 // Rust does not trust the JS prefix check alone.
 for(const invalid of [
  {...secondCommand.ledger,rows:secondCommand.ledger.rows.slice(1)},
  {...secondCommand.ledger,rows:[{...secondCommand.ledger.rows[0],timestamp:secondCommand.ledger.rows[0].timestamp+1},...secondCommand.ledger.rows.slice(1)]},
  {...secondCommand.ledger,previousCursor:{...first.cursor,prefixSha256:'0'.repeat(64)}},
 ]) {await j.apply({...secondCommand,ledger:invalid},{reject:'conflict'});assert.deepEqual(await j.inspect(),current);}
 const second=await j.apply(secondCommand);assert.equal(second.cursor.count,3);
 assert.equal(row(j,entries[0]).phase,'queued');assert.equal(row(j,entries[0]).nativeQueueMark,undefined);
 for(const e of entries.slice(1)){assert.equal(row(j,e).phase,'accepted');assert.equal(row(j,e).nativeQueueMark.kind,'consumed');assert.deepEqual(row(j,e).normalized,rustInput(e.n,true));}
 await j.apply(secondCommand,{reject:'conflict'});assert.deepEqual(await j.checkpoint(),j.projection);
 assert.throws(()=>factory().mapObservation(sdk.session,j.projection,full),e=>e.code==='uncertain');
 assert.equal(j.projection.executionAuthorized,false);assert.equal(sdk.faux.state.callCount,0);await j.shutdown();
});

test('actual 16 native rows across four durable batches, exact legacy migration and rolling suffix through restart',{...real,timeout:120000},async t=>{
 const {j,sdk,entries,proofs}=await setupRemoval(t,Array(16).fill('steer'));
 const options=()=>({sourceIdentity:sdk.session,sourceSessionId:sdk.session.sessionId,projection:j.projection,admissionProofs:proofs});
 const current=()=>createExperimentalNativeQueueRollingLedgerV1(options());
 // Existing R39 full-ledger history must remain exact; first commit four
 // actual recalled rows with the old wire, then explicitly migrate.
 const adapter=createExperimentalNativeQueueRemovalLedgerV1(options()),before=j.projection;
 const capture=sdk.session.beginOwnedQueueCapture(),ids=capture.steering.slice(0,4).map(r=>r.queueRowId);
 assert.equal(capture.status,'captured');assert.equal(capture.steering.length,16);
 adapter.claimRecall(sdk.session,before,capture,ids);
 const recalled=sdk.session.compareRecallOwnedQueue(capture,ids),observed=sdk.session.inspectOwnedQueueRemovalReceipts();
 assert.equal(recalled.status,'recalled');assert.equal(observed.receipts.length,4);
 const first=await j.apply(adapter.mapObservation(sdk.session,before,observed,{sourceToken:capture,result:recalled}));
 assert.equal(first.cursor.count,4);assert.equal(first.cursor.algorithm,undefined);
 assert.deepEqual(await j.checkpoint(),j.projection);
 sdk.session.agent.steeringMode='one-at-a-time';const loop=sdk.session.agent.createLoopConfig();
 for(let batch=1;batch<=3;batch++){
  for(let i=0;i<4;i++)assert.equal((await loop.getSteeringMessages()).length,1);
  const full=sdk.session.inspectOwnedQueueRemovalReceipts();assert.equal(full.status,'observed');assert.equal(full.receipts.length,4*(batch+1));
  const old=j.projection,prior=old.nativeRemovalCursor;
  const changed={...full,receipts:[{...full.receipts[0],timestamp:full.receipts[0].timestamp+1},...full.receipts.slice(1)]};
  assert.throws(()=>current().mapObservation(sdk.session,old,changed),e=>e.code==='uncertain');
  const command=current().mapObservation(sdk.session,old,full);
  assert.equal(command.kind,'observe_native_removal_ledger_chunk');assert.equal(command.chunk.rows.length,4);
  assert.deepEqual(command.chunk.previousCursor,prior);
  if(batch===1){
   assert.equal(command.chunk.legacyPrefix.length,4);
   await j.apply({...command,chunk:{...command.chunk,legacyPrefix:null}},{reject:'conflict'});
   const invalid=structuredClone(command);invalid.chunk.legacyPrefix[0].timestamp++;
   await j.apply(invalid,{reject:'conflict'});
  }else {
   assert.equal(command.chunk.legacyPrefix,null);
   await j.apply({...command,chunk:{...command.chunk,legacyPrefix:command.chunk.rows}},{reject:'conflict'});
  }
  await j.apply({...command,chunk:{...command.chunk,previousCursor:{...prior,prefixSha256:'0'.repeat(64)}}},{reject:'conflict'});
  assert.deepEqual(await j.inspect(),old);
  const accepted=await j.apply(command);
  assert.equal(accepted.cursor.count,4*(batch+1));assert.equal(accepted.cursor.algorithm,'rolling_sha256_v1');
  await j.apply(command,{reject:'conflict'});assert.deepEqual(await j.checkpoint(),j.projection);
 }
 for(const entry of entries.slice(0,4)){assert.equal(row(j,entry).phase,'held_extracted');assert.equal(row(j,entry).nativeQueueMark.kind,'recalled');}
 for(const entry of entries.slice(4)){assert.equal(row(j,entry).phase,'accepted');assert.equal(row(j,entry).nativeQueueMark.kind,'consumed');assert.deepEqual(row(j,entry).normalized,rustInput(entry.n,true));}
 const final=j.projection,full=sdk.session.inspectOwnedQueueRemovalReceipts();
 assert.equal(final.nativeRemovalCursor.count,16);assert.equal(sdk.session.agent.hasQueuedMessages(),false);
 assert.throws(()=>current().mapObservation(sdk.session,final,full),e=>e.code==='uncertain');
 // Bounded mapper refuses oversized source ledger, without inferring any
 // missing or extra receipt or attempting another native removal.
 assert.throws(()=>current().mapObservation(sdk.session,final,{...full,receipts:Array(33).fill(full.receipts[0])}),e=>e.code==='uncertain');
 assert.equal(sdk.faux.state.callCount,0);assert.equal(final.executionAuthorized,false);await j.shutdown();
});
