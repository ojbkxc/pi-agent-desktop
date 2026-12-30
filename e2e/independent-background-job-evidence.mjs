// Production Tasks background section against an isolated loopback fixture.
// No real shell command, model invocation, or production data.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React from 'react';import {createRoot} from 'react-dom/client';
import {I18nProvider,useI18n} from './hooks/useI18n';
import {BackgroundJobsSection} from './components/tasks/BackgroundJobsSection';
function Fixture(){const {setLocale}=useI18n();window.setLocale=setLocale;return <main className="scheduled-shell" style={{padding:12,maxWidth:820,margin:'auto'}}><BackgroundJobsSection/><textarea aria-label="Draft" defaultValue="Unsaved message"/><button onClick={()=>window.agentStops++}>Stop agent</button></main>}
window.agentStops=0;createRoot(document.getElementById('root')).render(<I18nProvider><Fixture/></I18nProvider>);`;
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
const ids=Array.from({length:4},(_,i)=>`00000000-0000-4000-8000-00000000000${i+1}`);
const job=(i,status='running',extra={})=>({version:1,id:ids[i],sessionId:`session-${i}`,toolCallId:`call-${i}`,command:'fixture command with a long label and no executable action',cwd:'/fixture',label:`Job ${i+1}`,status,startedAt:'2026-11-22T00:00:00Z',outputPath:'/fixture/output',outputTruncated:false,timeoutSec:7200,...(status==='running'?{}:{finishedAt:'2026-11-22T00:00:01Z',exitCode:status==='completed'?0:null}),...extra});
const words={en:['Launch unconfirmed','Stop unconfirmed','Check status','Last known status','stopped'], 'zh-CN':['启动未确认','停止未确认','查询状态','上次确认的状态','已停止'], 'zh-TW':['啟動未確認','停止未確認','查詢狀態','上次確認的狀態','已停止']};
function gate(){let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,390,320],themes=['light','dark'],wf=process.env.BG_WIDTH,tf=process.env.BG_THEME;
 assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const colorScheme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:'reduce'});
  await pinLocale(page,'en');
  let rows=[job(0,'running',{launchUnconfirmed:true}),job(1),job(2),job(3)],listMode='normal',stopGate=null;
  const posts=[],errors=[];let reads=0;
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
   const req=route.request(),url=new URL(req.url());if(!req.url().startsWith(base))return route.abort();
   if(url.pathname!=='/api/background-jobs')return route.continue();
   if(req.method()==='GET'){
    reads++;
    if(listMode==='failed')return route.fulfill({status:503,json:{}});
    if(listMode==='changed')return route.fulfill({json:{jobs:rows.map((r,i)=>i===1?{...r,toolCallId:'foreign-custody'}:r)}});
    if(listMode==='omitted')return route.fulfill({json:{jobs:rows.filter(r=>r.id!==ids[1])}});
    return route.fulfill({json:{jobs:rows}});
   }
   assert.equal(req.method(),'POST');const id=url.searchParams.get('id');posts.push(id);
   if(id===ids[1]){
    if(stopGate)await stopGate.promise;
    return route.fulfill({status:409,json:{error:'Stop outcome is unconfirmed; do not restart this job. Check the same job ID.'}});
   }
   if(id===ids[2])return route.fulfill({json:{job:job(3,'stopped')}}); // forged foreign terminal receipt
   if(id===ids[3]){rows=rows.map(r=>r.id===id?job(3,'stopped'):r);return route.fulfill({json:{job:job(3,'stopped')}});}
   throw new Error(`Unexpected mutation ${id}`);
  });
  try{
   await page.goto(base);
   const row=i=>page.locator(`[data-background-job-id="${ids[i]}"]`),button=i=>row(i).locator('button');
   const waitText=(i,text)=>page.waitForFunction(({id,text})=>document.querySelector(`[data-background-job-id="${id}"] [data-background-job-status]`)?.textContent.includes(text),{id:ids[i],text});
   await waitText(0,words.en[0]);
   assert.equal(await row(0).locator('.tasks-dot--running').count(),0);assert.equal(await row(0).locator('.tasks-background-stop').count(),0);
   assert.ok((await row(0).textContent()).includes(ids[0]));
   const beforeReads=reads;const rechecked=page.waitForResponse(r=>r.url().endsWith('/api/background-jobs')&&r.request().method()==='GET');if(width<=390)await button(0).tap();else await button(0).click();
   await rechecked;assert.ok(reads>beforeReads,'explicit Check status performs read-only fetch');assert.deepEqual(posts,[]);
   stopGate=gate();await button(1).focus();await button(1).press('Enter');
   await page.waitForFunction(()=>document.querySelector('[aria-busy="true"]'));
   assert.equal(await button(1).getAttribute('aria-disabled'),'true');await button(1).press('Enter');
   stopGate.resolve();await waitText(1,words.en[1]);assert.deepEqual(posts,[ids[1]]);
   assert.equal(await row(1).locator('.tasks-dot--running').count(),0);assert.equal(await button(1).textContent(),words.en[2]);
   assert.equal(await button(1).evaluate(el=>el===document.activeElement),true,'read-only recheck retains focus');
   await button(1).press('Enter');assert.deepEqual(posts,[ids[1]]);
   // An omitted or substituted record is not a terminal receipt or permission to stop.
   listMode='omitted';await button(1).press('Enter');await row(1).locator('[data-background-job-stale]').waitFor();await waitText(1,words.en[1]);
   listMode='changed';await button(1).press('Enter');await page.getByRole('alert').waitFor();assert.equal(await row(1).locator('.tasks-background-stop').count(),0);
   listMode='normal';await button(1).press('Enter');await page.getByRole('alert').waitFor({state:'hidden'});await waitText(1,words.en[1]);
   await page.reload();await waitText(1,words.en[1]);assert.equal(await button(1).textContent(),words.en[2]);assert.deepEqual(posts,[ids[1]]);
   // A 2xx response for a different job cannot settle this job or that other row.
   await button(2).focus();await button(2).press('Enter');await waitText(2,words.en[1]);await waitText(3,'running');assert.deepEqual(posts,[ids[1],ids[2]]);
   // Exact terminal receipt keeps other uncertain rows and returns focus to the confirmed row.
   await button(3).focus();await button(3).press('Enter');await waitText(3,words.en[4]);
   assert.equal(await button(3).count(),0);await page.waitForFunction(id=>document.activeElement?.getAttribute('data-background-job-id')===id,ids[3]);
   assert.deepEqual(posts,[ids[1],ids[2],ids[3]]);
   listMode='failed';await button(0).click();await page.getByRole('alert').waitFor();
   for(const [locale,text] of Object.entries(words)){
    await page.evaluate(l=>window.setLocale(l),locale);await waitText(0,text[0]);await waitText(1,text[1]);await waitText(2,text[1]);
    assert.equal(await button(0).textContent(),text[2]);assert.ok((await row(1).locator('[data-background-job-stale]').textContent()).includes(text[3]));
    const sizes=await row(0).evaluate(el=>({scroll:el.scrollWidth,width:el.clientWidth,button:el.querySelector('button').getBoundingClientRect().height}));
    assert.ok(sizes.scroll<=sizes.width+1,JSON.stringify(sizes));if(width<=390)assert.ok(sizes.button>=44,JSON.stringify(sizes));
   }
   listMode='normal';rows=rows.map(r=>r.id===ids[1]?job(1,'completed'):r);await button(1).click();await button(1).waitFor({state:'detached'});
   assert.equal(await row(1).locator('.tasks-background-unknown').count(),0);
   await page.reload();await page.waitForFunction(id=>document.querySelector(`[data-background-job-id="${id}"]`)&&!document.querySelector(`[data-background-job-id="${id}"] button`),ids[1]);
   assert.deepEqual(posts,[ids[1],ids[2],ids[3]]);assert.equal(await page.getByLabel('Draft').inputValue(),'Unsaved message');assert.equal(await page.evaluate(()=>window.agentStops),0);assert.deepEqual(errors,[]);
   console.log(`background job evidence ${width} ${colorScheme}: PASS (3 locales, ${posts.length} deliberate simulated stops, ${reads} read-only checks)`);
  }finally{stopGate?.resolve();await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
