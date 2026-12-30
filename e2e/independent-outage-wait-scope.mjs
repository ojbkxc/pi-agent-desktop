// Actual provider waiting banner and Tasks controls in a loopback fixture.
// No model request or real provider outage is generated.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const source=`
import React,{useState,useRef} from 'react';import {createRoot} from 'react-dom/client';
import {I18nProvider,useI18n} from './hooks/useI18n';
import {OutageBanner} from './components/OutageBanner';import {TasksView} from './components/tasks/TasksView';
function Fixture(){
 const [session,setSession]=useState('A'),[cover,setCover]=useState(null);const {setLocale}=useI18n();const draft=useRef(null);
 window.switchSession=setSession;window.setCover=setCover;window.setLocale=setLocale;
 const sessions=['A','B'].map(id=>({id,path:'/fixture/'+id,cwd:'/fixture',created:'2026-11-01',modified:'2026-11-01',messageCount:1,firstMessage:'Conversation '+id,name:'Conversation '+id,workspaceKind:'chat'}));
 return <main style={{height:'100dvh',display:'flex',flexDirection:'column',padding:12,maxWidth:820,margin:'auto'}}>
  <section inert={cover!==null} aria-hidden={cover!==null||undefined} style={{minWidth:0}}>
   <div data-testid="session">{session}</div><OutageBanner sessionId={session} visibleInConversation={cover===null} onReturnFocus={()=>draft.current?.focus()}/>
   <textarea aria-label="Draft" ref={draft} defaultValue="Unsaved conversation"/><button onClick={()=>window.agentStops++}>Stop agent</button>
  </section>
  {cover==='tasks'?<TasksView sessions={sessions} runningSessionIds={new Set()} onOpenSession={()=>{}} onOpenScheduledTask={()=>{}}/>:cover&&<div>Covered workspace</div>}
 </main>
}
window.agentStops=0;createRoot(document.getElementById('root')).render(<I18nProvider><Fixture/></I18nProvider>);`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'jsx'},bundle:true,platform:'browser',format:'iife',write:false,jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'}});
const css=(await Promise.all(['app/globals.css','app/settings.css','app/native-theme.css'].map(p=>readFile(p,'utf8')))).map(s=>s.replace(/^@import[^;]*;/gm,'')).join('\n');
const server=createServer((req,res)=>{if(req.url==='/bundle.js'){res.setHeader('Content-Type','text/javascript');return res.end(bundle.outputFiles[0].contents);}if(req.url==='/style.css'){res.setHeader('Content-Type','text/css');return res.end(css);}if(req.url!=='/'){res.statusCode=404;return res.end('{}');}res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
const rec=(sessionId,kind,attempts=1)=>({sessionId,kind,scope:'chat',status:'waiting',reason:'synthetic',attempts,maxAttempts:8,nextAttemptAt:1700000100000,deadlineAt:1700100000000,updatedAt:1700000000000});
const words={en:['Provider unavailable','Quota exhausted','Retry requested','Action outcome unconfirmed','Check status'], 'zh-CN':['模型服务不可用','额度耗尽','已请求重试','操作结果未确认','查询状态'], 'zh-TW':['模型服務不可用','額度耗盡','已請求重試','操作結果未確認','查詢狀態']};
function gate(){let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};}
async function bounded(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("fixture gate timeout")),12000);})]);}finally{clearTimeout(timer);}}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,390,320],themes=['light','dark'],wf=process.env.OUTAGE_WIDTH,tf=process.env.OUTAGE_THEME;assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const colorScheme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},colorScheme,hasTouch:width<=390,reducedMotion:'reduce'});await pinLocale(page,'en');
  let records=[rec('A','outage'),rec('B','quota')],local=true,mode='denied',readGate=null,postGate=null,reads=0;
  const posts=[],errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
   const request=route.request(),url=new URL(request.url());if(!request.url().startsWith(base))return route.abort();
   if(url.pathname==='/api/outage'){
    if(request.method()==='GET'){reads++;const snapshot={local,records:structuredClone(records)};if(readGate){const held=readGate;readGate=null;held.entered.resolve();await held.release.promise;}return route.fulfill({json:snapshot});}
    const data=request.postDataJSON();posts.push(data);
    if(postGate){const held=postGate;postGate=null;held.entered.resolve();await held.release.promise;}
    if(mode==='denied')return route.fulfill({status:403,json:{error:'local only'}});
    if(mode==='accepted')return route.fulfill({json:{ok:true,waiting:records.length}});
    if(mode==='unknown')return route.fulfill({status:500,json:{error:'unknown'}});
    throw new Error('unexpected provider action');
   }
   if(url.pathname==='/api/agent/tasks')return route.fulfill({json:{tasks:['A','B'].map(sessionId=>({sessionId,running:false,runStartedAt:null,activity:null,waiting:[],lastRun:null,waitingForProvider:records.some(r=>r.sessionId===sessionId)}))}});
   if(url.pathname==='/api/background-jobs')return route.fulfill({json:{jobs:[]}});
   if(url.pathname.startsWith('/api/'))return route.fulfill({status:404,json:{}});
   return route.continue();
  });
  try{
   await page.goto(base);
   const banner=page.getByTestId('conversation-outage-banner'),retry=banner.getByRole('button',{name:'Retry now',exact:true}),cancel=banner.getByRole('button',{name:'Stop waiting',exact:true});
   const waitCopy=async(text)=>page.waitForFunction(text=>document.querySelector('.outage-banner-text')?.textContent.includes(text),text);
   const choose=id=>page.evaluate(id=>window.switchSession(id),id),cover=value=>page.evaluate(value=>window.setCover(value),value);
   await waitCopy(words.en[0]);
   // Selecting B while its first read is delayed may never expose A's banner or actions.
   const delayed={entered:gate(),release:gate()};readGate=delayed;await choose('B');await bounded(delayed.entered.promise);
   assert.equal(await banner.count(),0,'old A suspension cannot appear under B');delayed.release.resolve();await waitCopy(words.en[1]);
   local=false;await choose('A');await banner.locator('[data-outage-remote]').waitFor();
   await retry.focus();await retry.press('Enter');assert.deepEqual(posts,[]);assert.equal(await retry.getAttribute('aria-disabled'),'true');
   local=true;await cover('cover');const coveredReads=reads;await page.waitForTimeout(5200);assert.equal(reads,coveredReads,'covered conversation owns zero polling');
   await cover(null);await page.waitForFunction(()=>document.querySelector('.outage-banner')&&!document.querySelector('[data-outage-remote]')&&!document.querySelector('[data-outage-stale]'));
   // Observation changed before explicit action: no POST to a newly changed record.
   records=records.map(r=>r.sessionId==='A'?{...r,nextAttemptAt:r.nextAttemptAt+1}:r);await retry.focus();await retry.press('Enter');
   await banner.getByText('Waiting state changed.',{exact:false}).waitFor();assert.deepEqual(posts,[]);
   await page.waitForFunction(()=>document.querySelector('.outage-banner button')?.getAttribute('aria-disabled')!=='true');
   // HTTP 403 never hides a waiting banner; the server explicitly denied the action.
   await retry.press('Enter');await banner.getByText('The requested action was not applied.',{exact:false}).waitFor();
   assert.deepEqual(posts,[{action:'retry',sessionId:'A'}]);await waitCopy(words.en[0]);
   await page.waitForFunction(()=>document.querySelector('.outage-banner button')?.getAttribute('aria-disabled')!=='true');
   mode='accepted';await retry.press('Enter');await banner.locator('[data-outage-action-phase="accepted"]').waitFor();
   assert.ok((await banner.textContent()).includes(words.en[2]));assert.equal(await retry.getAttribute('aria-disabled'),'true');
   await retry.press('Enter');assert.equal(posts.length,2);await page.waitForFunction(()=>document.querySelector('.outage-banner button:nth-child(2)')?.getAttribute('aria-disabled')!=='true');
   // Same action receipt is shared with actual Tasks; a cancel is still a deliberate escape.
   await cover('tasks');const task=page.locator('.tasks-view li').filter({hasText:'Conversation A'}).first();await task.waitFor();
   const taskRetry=task.getByRole('button',{name:'Retry now',exact:true}),taskCancel=task.getByRole('button',{name:'Stop waiting',exact:true});
   await task.locator('[data-outage-action-phase="accepted"]').waitFor();assert.equal(await taskRetry.getAttribute('aria-disabled'),'true');
   await taskRetry.focus();await taskRetry.press('Enter');assert.equal(posts.length,2);
   mode='unknown';await taskCancel.focus();await taskCancel.press('Enter');await task.locator('[data-outage-action-phase="unknown"]').waitFor();
   assert.equal(await taskCancel.getAttribute('aria-disabled'),'true');assert.deepEqual(posts,[{action:'retry',sessionId:'A'},{action:'retry',sessionId:'A'},{action:'cancel',sessionId:'A'}]);
   await cover(null);await banner.locator('[data-outage-action-phase="unknown"]').waitFor();await page.reload();await banner.locator('[data-outage-action-phase="unknown"]').waitFor();
   for(const [locale,labels] of Object.entries(words)){
    await page.evaluate(locale=>window.setLocale(locale),locale);await waitCopy(labels[0]);assert.ok((await banner.textContent()).includes(labels[3]));
    const check=banner.getByRole('button',{name:labels[4]});await check.waitFor();
    const sizes=await banner.evaluate(el=>({scroll:el.scrollWidth,width:el.clientWidth,height:el.querySelector('button').getBoundingClientRect().height}));assert.ok(sizes.scroll<=sizes.width+1,JSON.stringify(sizes));if(width<=390)assert.ok(sizes.height>=44);
   }
   await page.evaluate(()=>window.setLocale('en'));const check=banner.getByRole('button',{name:'Check status'});await check.focus();
   records=records.filter(r=>r.sessionId!=='A');await check.press('Enter');await banner.waitFor({state:'detached'});await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-label')==='Draft');
   // A late action receipt cannot paint another conversation. B's request is
   // held while selecting A (which has no waiting record) then confirmed.
   await choose('B');await waitCopy(words.en[1]);mode='accepted';const delayedPost={entered:gate(),release:gate()};postGate=delayedPost;
   await cancel.focus();await cancel.press('Enter');await bounded(delayedPost.entered.promise);await choose('A');await banner.waitFor({state:'detached'});
   const lateReceipt=page.waitForResponse(r=>r.url().endsWith('/api/outage')&&r.request().method()==='POST');delayedPost.release.resolve();await lateReceipt;
   assert.equal(await banner.count(),0);await choose('B');await banner.locator('[data-outage-action-phase="accepted"]').waitFor();assert.ok((await banner.textContent()).includes('Stop waiting requested'));
   assert.equal(await page.getByLabel('Draft').inputValue(),'Unsaved conversation');assert.equal(await page.evaluate(()=>window.agentStops),0);assert.deepEqual(posts,[{action:"retry",sessionId:"A"},{action:"retry",sessionId:"A"},{action:"cancel",sessionId:"A"},{action:"cancel",sessionId:"B"}]);assert.deepEqual(errors,[]);
   console.log(`outage wait ${width} ${colorScheme}: PASS (three locales, exact visit & shared receipt, ${posts.length} deliberate fixture actions, ${reads} GETs)`);
  }finally{readGate?.release.resolve();postGate?.release.resolve();await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
