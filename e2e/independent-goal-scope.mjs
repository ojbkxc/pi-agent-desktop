// Actual goal strip + production hook: delayed HTTP responses, no real goals/model calls.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useState} from 'react';
import {createRoot} from 'react-dom/client';
import {I18nProvider,useI18n} from './hooks/useI18n';
import {useGoalState} from './hooks/useGoalState';
import {GoalStrip} from './components/AgentTeams/GoalStrip';
function Context({session}){
 const [refresh,setRefresh]=useState(0);
 const state=useGoalState(session,refresh);
 window.refresh=()=>setRefresh(v=>v+1);
 return <GoalStrip goal={state.goal} compact={innerWidth<=640} isRunning={true} onSetStatus={value=>void state.setStatus(value).then(()=>{window.completed++})} statusPending={state.statusPending} statusError={state.statusError} readError={Boolean(state.error)}/>;
}
function Fixture(){
 const [session,setSession]=useState('A');
 const [key,setKey]=useState(0);const {setLocale}=useI18n();
 window.switchSession=setSession;window.remount=()=>setKey(k=>k+1);window.setLocale=setLocale;
 return <main style={{padding:12,maxWidth:820,margin:'auto'}}>
  <div data-testid="session">{session}</div><Context key={key} session={session}/>
  <textarea aria-label="Draft" defaultValue="Unsaved conversation"/><button onClick={()=>window.stopCalls++}>Stop</button>
 </main>
}
window.stopCalls=0;window.completed=0;
createRoot(document.getElementById('root')).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'jsx'},bundle:true,platform:'browser',format:'iife',write:false,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'}});
const css=(await Promise.all(['app/globals.css','app/native-theme.css'].map(p=>readFile(p,'utf8')))).map(s=>s.replace(/^@import[^;]*;/gm,'')).join('\n');
const server=createServer((req,res)=>{
 if(req.url==='/bundle.js'){res.setHeader('Content-Type','text/javascript');return res.end(bundle.outputFiles[0].contents);}
 if(req.url==='/style.css'){res.setHeader('Content-Type','text/css');return res.end(css);}
 if(req.url!=='/'){res.statusCode=404;return res.end('{}');}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const goal=(sessionId,status)=>({sessionId,status,objective:`Goal ${sessionId}: review a very long conversation with many tasks`,budget:20,continuations:2,maxContinuations:20,startedAt:1000,elapsedMs:100,updatedAt:2000});
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};}
async function bounded(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("fixture gate timeout")),12000);})]);}finally{clearTimeout(timer);}}
const words={en:['Paused','Loop running','Last known status'], 'zh-CN':['已暂停','自循环运行中','上次确认的状态'], 'zh-TW':['已暫停','自迴圈執行中','上次確認的狀態']};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,390,320],themes=['light','dark'];
 const wf=process.env.GOAL_WIDTH,tf=process.env.GOAL_THEME;
 assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const colorScheme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:'reduce'});
  await pinLocale(page,'en');
  const errors=[],patches=[],reads=[];let aStatus='active',patchGate=null,readGate=null,bPollGate=null,forged=false;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
   const req=route.request(),url=req.url();
   if(!url.startsWith(base))return route.abort();
   const match=/\/api\/goals\/([AB])$/.exec(url);
   if(!match)return route.continue();
   const id=match[1];
   try{
    if(req.method()==='PATCH'){
     const body=req.postDataJSON();patches.push({id,body});
     if(patchGate){const gate=patchGate;patchGate=null;gate.entered.resolve();await gate.release.promise;}
     if(forged){forged=false;return await route.fulfill({json:{goal:goal('B',body.status)}});}
     assert.equal(id,'A');aStatus=body.status;
     return await route.fulfill({json:{goal:goal(id,aStatus)}});
    }
    assert.equal(req.method(),'GET');reads.push(id);
    const snapshot=goal(id,id==='A'?aStatus:'paused');
    if(id==='B'&&bPollGate)await bPollGate.promise;
    if(id==='A'&&readGate){const gate=readGate;readGate=null;gate.entered.resolve();await gate.release.promise;}
    await route.fulfill({json:{goal:snapshot}});
   }catch(ex){if(!page.isClosed())throw ex;}
  });
  try{
   await page.goto(base);
   const strip=page.getByTestId('active-goal-strip'),toggle=strip.locator('[data-active-goal-toggle]'),objective=strip.locator('[data-active-goal-objective]'),status=strip.locator('[data-active-goal-status]');
   const expectGoal=async(id,phase)=>{await page.waitForFunction(({id,phase})=>document.querySelector('[data-active-goal-objective]')?.textContent.startsWith('Goal '+id+':')&&document.querySelector('[data-active-goal-toggle]')?.getAttribute('data-goal-status')===phase,{id,phase});};
   const switchTo=id=>page.evaluate(id=>window.switchSession(id),id);
   const action=()=>width<=390?toggle.tap():toggle.click();
   const gate=()=>({entered:deferred(),release:deferred()});
   await expectGoal('A','active');
   // A paused goal is not running even if the conversation's current turn is still live.
   assert.equal(await status.textContent(),words.en[1]);
   let pending=gate();patchGate=pending;await action();await bounded(pending.entered.promise);
   await switchTo('B');await expectGoal('B','paused');
   bPollGate=deferred();const bReads=reads.filter(id=>id==='B').length;
   // Return A's successful receipt while B is visible. It must not replace B's goal.
   const firstReceipt=page.waitForResponse(r=>r.request().method()==='PATCH'&&r.url().endsWith('/A'));pending.release.resolve();await firstReceipt;await page.waitForFunction(()=>window.completed===1);
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   try{
    assert.equal(await objective.getAttribute('title'),goal('B','paused').objective,'late A receipt must not replace B objective');assert.equal(await status.textContent(),words.en[0]);
    assert.equal(reads.filter(id=>id==='B').length,bReads,'old receipt must not refresh the unrelated current session');
   }finally{bPollGate.resolve();bPollGate=null;}
   assert.deepEqual(patches,[{id:'A',body:{status:'paused'}}]);
   await switchTo('A');await expectGoal('A','paused');
   // Same-session A→B→A while a prior visit's request is pending. Only a fresh GET
   // after that request settles may display the current state; no second mutation.
   pending=gate();patchGate=pending;await action();await bounded(pending.entered.promise);
   assert.equal(await toggle.getAttribute('aria-disabled'),'true');
   await toggle.focus();await toggle.press('Enter');assert.equal(patches.length,2);
   await switchTo('B');await expectGoal('B','paused');await switchTo('A');await strip.waitFor({state:'hidden'});await page.evaluate(()=>window.remount());await page.locator('[data-active-goal-awaiting]').waitFor();assert.equal(await strip.count(),0,'remount preserves the pending write lock');
   const fresh=gate();readGate=fresh;const receipt=page.waitForResponse(r=>r.request().method()==='PATCH'&&r.url().endsWith('/A'));pending.release.resolve();await receipt;await bounded(fresh.entered.promise);
   assert.equal(await strip.count(),0,'old visit receipt cannot display before fresh readback');fresh.release.resolve();await expectGoal('A','active');
   assert.equal(patches.length,2);
   // A forged response belonging to B cannot be adopted or re-sent. Read-only
   // recovery after the error must leave a visible stale marker until fresh data.
   forged=true;const recovery=gate();readGate=recovery;await action();await bounded(recovery.entered.promise);
   await page.waitForFunction(()=>document.querySelector('[data-active-goal-stale]')&&document.querySelector('[data-active-goal-toggle]')?.getAttribute('aria-disabled')==='true');
   assert.equal(await objective.getAttribute('title'),goal('A','active').objective);
   assert.equal(await strip.locator('[data-active-goal-status-error]').count(),1);
   for(const [locale,labels] of Object.entries(words)){
    await page.evaluate(l=>window.setLocale(l),locale);
    await page.waitForFunction(w=>document.querySelector('[data-active-goal-stale]')?.textContent===w,labels[2]);
    assert.equal(await status.textContent(),labels[1]);
    const sizes=await strip.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,objective:el.querySelector('[data-active-goal-objective]').getBoundingClientRect().width,button:el.querySelector('button').getBoundingClientRect().height}));
    assert.ok(sizes.scroll<=sizes.width+1,JSON.stringify(sizes));assert.ok(sizes.objective>=90,JSON.stringify(sizes));if(width<=390)assert.ok(sizes.button>=44,JSON.stringify(sizes));
   }
   await toggle.focus();await toggle.press('Enter');assert.equal(patches.length,3);
   recovery.release.resolve();await page.waitForFunction(()=>!document.querySelector('[data-active-goal-stale]'));
   assert.equal(await page.getByLabel('Draft').inputValue(),'Unsaved conversation');assert.equal(await page.evaluate(()=>window.stopCalls),0);
   assert.deepEqual(patches,[{id:'A',body:{status:'paused'}},{id:'A',body:{status:'active'}},{id:'A',body:{status:'paused'}}]);
   assert.deepEqual(errors,[]);
   console.log(`goal scope ${width} ${colorScheme}: PASS (three locales, exact session/visit, ${patches.length} simulated explicit writes, ${reads.length} reads)`);
  }finally{bPollGate?.resolve();await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
