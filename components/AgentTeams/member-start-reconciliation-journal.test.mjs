import assert from 'node:assert/strict';import test from 'node:test';import { createJiti } from 'jiti';
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});const j=await jiti.import('./member-start-reconciliation-journal.ts');
const request={team:'team-a',identity:{incarnationId:'a'.repeat(64),leadSessionId:'lead'},reconciliationKey:'f'.repeat(64),target:{name:'Worker',memberId:'worker-a',admittedAt:10,sessionId:'session-a',executionId:'00000000-0000-4000-8000-000000000001',observedAt:11,generation:1,status:'running'}};
const receipt={...request,action:'reconcile-start',status:'reconciled',reconciledAt:12};
test('local reconciliation admission survives unknown receipt and rotating key; only exact historical receipt settles',t=>{
 const storage=new Map(),prior=globalThis.localStorage;globalThis.localStorage={getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)};t.after(()=>{if(prior===undefined)delete globalThis.localStorage;else globalThis.localStorage=prior;});
 const scope=j.reconciliationScope(request);assert.equal(j.beginReconciliation(request),true);assert.equal(j.beginReconciliation(request),false);assert.equal(j.readReconciliationJournal(scope)[0].phase,'pending');
 assert.equal(j.settleReconciliation(request,{...receipt,target:{...request.target,memberId:'foreign'}}),false);assert.equal(j.readReconciliationJournal(scope)[0].phase,'unknown');
 assert.equal(j.beginReconciliation({...request,reconciliationKey:'b'.repeat(64),target:{...request.target,generation:2}}),false);
 assert.equal(j.settleReconciliation(request,receipt),true);assert.deepEqual(j.readReconciliationJournal(scope)[0].receipt,receipt);
 assert.equal(j.beginReconciliation(request),false);assert.equal(j.beginReconciliation({...request,target:{...request.target,memberId:'worker-new',admittedAt:20,observedAt:21}}),true);
 assert.deepEqual(j.readReconciliationJournal(JSON.stringify(['team-a','b'.repeat(64),'lead'])),[]);
 storage.set(j.MEMBER_START_RECONCILIATION_PREFIX+scope,'{');assert.equal(j.readReconciliationJournal(scope),null);assert.equal(j.beginReconciliation(request),false);
});
