// Real team workbench reconciliation review + exact scoped journal and
// historical receipt readback. Fixture HTTP only; no real team/worker/model.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {createJiti} from 'jiti';
import {chromium} from 'playwright';
import {pinLocale} from './helpers/locale.mjs';
const {projectTeamWorkbench}=await createJiti(import.meta.url,{tsconfigPaths:true}).import('../lib/agent-teams-swimlane.ts');
const source=`
import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
import {AgentTeamsView} from './components/AgentTeams/AgentTeamsView';import {I18nProvider,useI18n} from './hooks/useI18n';
function Fixture(){const {setLocale}=useI18n();const [team,setTeam]=useState('team-a');window.setLocale=setLocale;window.setTeam=setTeam;return <AgentTeamsView teamName={team} onAbortLead={()=>window.stopCalls++}/>;}
window.stopCalls=0;createRoot(document.getElementById('root')).render(<I18nProvider><Fixture/></I18nProvider>);`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'jsx'},bundle:true,platform:'browser',format:'iife',write:false,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'}});
const css=(await Promise.all(['app/globals.css','app/settings.css','app/native-theme.css'].map(p=>readFile(p,'utf8')))).map(s=>s.replace(/^@import[^;]*;/gm,'')).join('\n');
const server=createServer((req,res)=>{if(req.url==='/bundle.js'){res.setHeader('Content-Type','text/javascript');return res.end(bundle.outputFiles[0].contents);}if(req.url==='/style.css'){res.setHeader('Content-Type','text/css');return res.end(css);}if(req.url!=='/'){res.statusCode=404;return res.end('{}');}res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root" style="display:flex;height:100dvh;overflow:hidden"></div><script src="/bundle.js"></script>');});await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
const identities={'team-a':{incarnationId:'a'.repeat(64),leadSessionId:'lead-a'},'team-b':{incarnationId:'b'.repeat(64),leadSessionId:'lead-b'}};
const marker=(memberId='worker-a',admittedAt=1700000000000,exec='00000000-0000-4000-8000-000000000001',key='f'.repeat(64))=>({name:'Worker',memberId,admittedAt,status:'blocked',reasonCode:'host_observation_confirmed',receipt:{sessionId:`session-${memberId}`,executionId:exec,observedAt:admittedAt+1000},registration:{sessionId:`session-${memberId}`,executionId:exec,generation:1,status:'idle'},hostObservation:{sessionId:`session-${memberId}`,executionId:exec,status:'running'},reconciliationKey:key});
const words={en:['Review reconciliation','Confirm reconciliation','Check exact receipt','Historical reconciliation confirmed','Reconciliation outcome unconfirmed'], 'zh-CN':['核对启动归档','确认核对归档','核对准确回执','历史核对归档已确认','核对归档结果未确认'], 'zh-TW':['核對啟動歸檔','確認核對歸檔','核對準確回執','歷史核對歸檔已確認','核對歸檔結果未確認']};
function gate(){let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};}async function bounded(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture gate timeout')),12000);})]);}finally{clearTimeout(timer);}}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});const widths=[1280,390,320],themes=['light','dark'],wf=process.env.RECONCILE_WIDTH,tf=process.env.RECONCILE_THEME;assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const colorScheme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},colorScheme,hasTouch:width<=390,reducedMotion:'reduce'});await pinLocale(page,'en');
  const scope=JSON.stringify(['team-a',identities['team-a'].incarnationId,identities['team-a'].leadSessionId]);
  await page.addInitScript(scope=>{if(location.origin!=='null'&&!sessionStorage.getItem('fixture-start-seeded')){sessionStorage.setItem('fixture-start-seeded','1');localStorage.setItem('pi-team-member-start-v1:'+scope,JSON.stringify(['worker']));}},scope);
  const posts=[],reads=[],errors=[];let candidate=marker(),receipt=null,receiptMode='unavailable',writeMode='lost',readGate=null,seq=0;
  page.on('pageerror',e=>errors.push(e.message));
  const snapshot=name=>{const identity=identities[name],id=name==='team-a'?(candidate?.memberId||receipt?.target.memberId||'worker-a'):'worker-b';return projectTeamWorkbench({teamName:name,generatedAt:new Date(Date.now()+seq++).toISOString(),team:{name,createdAt:1700000000000,leadAgentId:'lead',leadSessionId:identity.leadSessionId,members:[{agentId:'lead',name:'Lead',cwd:'',joinedAt:1},{agentId:id,name:'Worker',cwd:'',joinedAt:1}]},plan:{incarnationId:identity.incarnationId},lifecycle:{Worker:{name:'Worker',status:'idle',sessionId:`session-${id}`}},runtimeTickets:[]});};
  const runtime=name=>({schemaVersion:1,teamName:name,...identities[name],revision:1,epoch:1,status:'running',updatedAt:Date.now(),resumeEligibleCount:0,members:[{agentId:'lead',sessionId:identities[name].leadSessionId,name:'Lead',status:'running'},{agentId:'worker-a',sessionId:'session-worker-a',name:'Worker',status:'waiting'}]});
  await page.route('**/*',async route=>{
   const req=route.request(),url=new URL(req.url());if(!req.url().startsWith(base))return route.abort();if(!url.pathname.startsWith('/api/'))return route.continue();
   if(url.pathname==='/api/teams')return route.fulfill({json:{teams:Object.keys(identities).map(name=>({name,displayName:name,memberCount:2,createdAt:'2024-01-01'}))}});
   const name=url.pathname.split('/')[3];
   if(url.pathname.endsWith('/workbench'))return route.fulfill({json:snapshot(name)});
   if(url.pathname.endsWith('/workload'))return route.fulfill({json:{members:[{name:'Worker',state:'idle',runningCount:0,pendingCount:0}],quota:{perTeamLimit:12,globalLimit:64,rosterWorkers:1,globalWorkers:1},suggestions:[],orphans:[]}});
   if(url.pathname.endsWith('/runtime-control'))return route.fulfill({json:runtime(name)});
   if(url.pathname.endsWith('/members/start-recovery/receipt')){
    assert.equal(req.method(),'GET');reads.push({name,query:Object.fromEntries(url.searchParams)});
    assert.ok(receipt);const expected={...receipt.identity,...receipt.target,admittedAt:String(receipt.target.admittedAt),observedAt:String(receipt.target.observedAt),generation:String(receipt.target.generation),reconciliationKey:receipt.reconciliationKey};assert.deepEqual(Object.fromEntries(url.searchParams),expected);
    if(receiptMode==='foreign')return route.fulfill({json:{...receipt,target:{...receipt.target,executionId:'00000000-0000-4000-8000-000000000009'}}});
    return receiptMode==='exact'?route.fulfill({json:receipt}):route.fulfill({status:409,json:{code:'start_recovery_receipt_unconfirmed',status:'uncertain'}});
   }
   if(url.pathname.endsWith('/members/start-recovery')){
    if(req.method()==='GET'){
     const current={team:name,identity:identities[name],candidates:name==='team-a'&&candidate?[structuredClone(candidate)]:[]};
     assert.equal(url.searchParams.get('incarnationId'),identities[name].incarnationId);assert.equal(url.searchParams.get('leadSessionId'),identities[name].leadSessionId);
     if(readGate&&name==='team-a'){const held=readGate;readGate=null;held.entered.resolve();await held.release.promise;}
     return route.fulfill({json:current});
    }
    assert.equal(req.method(),'POST');assert.equal(name,'team-a');const data=req.postDataJSON();posts.push(data);
    assert.equal(data.action,'reconcile-start');assert.deepEqual(data.identity,identities[name]);assert.equal(data.reconciliationKey,candidate.reconciliationKey);
    const c=candidate;assert.deepEqual(data.target,{name:c.name,memberId:c.memberId,admittedAt:c.admittedAt,sessionId:c.receipt.sessionId,executionId:c.receipt.executionId,observedAt:c.receipt.observedAt,generation:c.registration.generation,status:c.registration.status});
    // The user is shown an unknown response despite a hidden synthetic durable receipt.
    receipt={team:name,...data,status:'reconciled',reconciledAt:c.receipt.observedAt+1000};candidate=null;
    return writeMode==='lost'?route.fulfill({status:409,json:{code:'start_recovery_conflict',status:'uncertain'}}):route.fulfill({json:receipt});
   }
   if(req.method()!=='GET')throw Error(`Unexpected write ${url.pathname}`);return route.fulfill({status:503,json:{}});
  });
  try{
   await page.goto(base);const nav=page.getByTestId('agent-teams-workspace-navigation');await nav.locator('[data-team-workspace-link="members"]').click();
   const panel=page.getByTestId('team-member-start-recovery'),check=panel.getByTestId('team-check-member-start'),row=panel.locator('[data-start-recovery-name="Worker"]');
   let review=row.getByRole('button',{name:words.en[0],exact:true}),confirm=row.getByRole('button',{name:words.en[1],exact:true});
   await check.waitFor();await check.click();await row.waitFor();await review.waitFor();
   for(const [locale,labels] of Object.entries(words)){
    await page.evaluate(l=>window.setLocale(l),locale);const button=row.getByRole('button',{name:labels[0],exact:true});await button.waitFor();
    if(width<=390)assert.ok((await button.boundingBox()).height>=44);
   }
   await page.evaluate(()=>window.setLocale('en'));
   await review.focus();await review.press('Enter');await confirm.waitFor();assert.equal(await confirm.evaluate(el=>el===document.activeElement),true);assert.deepEqual(posts,[]);
   await confirm.press('Escape');await confirm.waitFor({state:'detached'});assert.equal(await review.evaluate(el=>el===document.activeElement),true);
   // Changed CAS key after review is not an authorization to submit the new key.
   await review.click();await confirm.waitFor();candidate={...candidate,reconciliationKey:'e'.repeat(64)};await confirm.click();await panel.getByText('The reviewed start evidence has changed',{exact:false}).first().waitFor();assert.deepEqual(posts,[]);await confirm.waitFor({state:"detached"});
   // Exact user-reviewed contract, one POST. Loss/409 remains held.
   await review.click();await confirm.waitFor();await confirm.focus();await confirm.press('Enter');const journal=panel.locator('[data-start-reconciliation-name="Worker"]');await journal.waitFor();await page.waitForFunction(()=>document.querySelector('[data-start-reconciliation-phase="unknown"]'));assert.equal(posts.length,1);
   const readback=journal.getByRole('button',{name:words.en[2]});await readback.waitFor();await page.waitForFunction(()=>document.activeElement?.textContent==='Check exact receipt');
   // Marker disappeared, but no read-only proof yet: unknown not auto-settled.
   await check.click();await page.waitForFunction(()=>document.querySelector('[data-start-recovery-name="Worker"]')?.getAttribute('data-start-recovery-observed')==='false');assert.equal(await journal.getAttribute('data-start-reconciliation-phase'),'unknown');
   // Same attempt with rotated key must not expose another reconciliation.
   candidate=marker('worker-a',1700000000000,'00000000-0000-4000-8000-000000000001','d'.repeat(64));await check.click();await page.waitForFunction(()=>document.querySelector('[data-start-recovery-observed="true"]'));await review.waitFor();assert.equal(await review.getAttribute('aria-disabled'),'true');await review.focus();await review.press('Enter');assert.equal(posts.length,1);
   await page.reload();await nav.locator('[data-team-workspace-link="members"]').click();await journal.waitFor();assert.equal(await journal.getAttribute('data-start-reconciliation-phase'),'unknown');assert.equal(posts.length,1);
   // Both absent and foreign historical receipts preserve the exact unknown ledger.
   receiptMode='unavailable';await readback.focus();let reply=page.waitForResponse(r=>r.url().includes('/start-recovery/receipt?'));await readback.press('Enter');await reply;await page.waitForFunction(()=>document.querySelector('[data-start-reconciliation-phase="unknown"] button')?.getAttribute('aria-disabled')!=='true');assert.equal(await journal.getAttribute('data-start-reconciliation-phase'),'unknown');
   receiptMode='foreign';reply=page.waitForResponse(r=>r.url().includes('/start-recovery/receipt?'));await readback.press('Enter');await reply;await page.waitForFunction(()=>document.querySelector('[data-start-reconciliation-phase="unknown"] button')?.getAttribute('aria-disabled')!=='true');assert.equal(await journal.getAttribute('data-start-reconciliation-phase'),'unknown');
   receiptMode='exact';candidate=null;await readback.press('Enter');await page.waitForFunction(()=>document.querySelector('[data-start-reconciliation-phase="reconciled"]'));await page.waitForFunction(()=>document.activeElement?.getAttribute('data-start-reconciliation-phase')==='reconciled');
   assert.ok((await journal.textContent()).includes(words.en[3]));assert.equal(await page.evaluate(scope=>localStorage.getItem('pi-team-member-start-v1:'+scope),scope),'["worker"]','name-only local start hold untouched');assert.equal(await row.count(),0);
   for(const [locale,labels] of Object.entries(words)){
    await page.evaluate(l=>window.setLocale(l),locale);await journal.getByText(labels[3],{exact:false}).first().waitFor();const box=await panel.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));assert.ok(box.scroll<=box.width+1,JSON.stringify(box));
   }
   await page.evaluate(()=>window.setLocale('en'));
   // A newer same-name marker is a different exact attempt; prior receipt cannot settle it.
   candidate=marker('worker-new',1700000010000,'00000000-0000-4000-8000-000000000002','c'.repeat(64));await check.click();await row.waitFor();await review.waitFor();assert.notEqual(await review.getAttribute('aria-disabled'),'true');assert.equal(await panel.locator('[data-start-reconciliation-phase="reconciled"]').count(),1);
   // Delayed preflight after selection changes cannot POST the previously reviewed operation.
   await review.click();await confirm.waitFor();const held={entered:gate(),release:gate()};readGate=held;await confirm.focus();await confirm.press('Enter');await bounded(held.entered.promise);await page.evaluate(()=>window.setTeam('team-b'));await page.waitForFunction(()=>document.querySelector('[data-reconciliation-scope]')?.getAttribute('data-reconciliation-scope')?.includes('team-b'));held.release.resolve();assert.equal(posts.length,1);
   await page.evaluate(()=>window.setTeam('team-a'));await page.waitForFunction(()=>document.querySelector('[data-reconciliation-scope]')?.getAttribute('data-reconciliation-scope')?.includes('team-a'));await check.click();await row.waitFor();
   writeMode='exact';await review.click();await confirm.waitFor();await confirm.press('Enter');await page.waitForFunction(()=>document.querySelectorAll('[data-start-reconciliation-phase="reconciled"]').length===2);assert.equal(posts.length,2);assert.equal(reads.length,3);
   assert.equal(await page.evaluate(()=>window.stopCalls),0);assert.deepEqual(errors,[]);assert.equal(await page.evaluate(scope=>localStorage.getItem('pi-team-member-start-v1:'+scope),scope),'["worker"]');
   console.log(`member reconciliation ${width} ${colorScheme}: PASS (three locales, two deliberate reconciliation POSTs, ${reads.length} exact read-only receipt checks, no member starts)`);
  }finally{readGate?.release.resolve();await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
