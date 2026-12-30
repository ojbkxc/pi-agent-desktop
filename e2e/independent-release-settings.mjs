// Actual version/update settings in both compile-time editions; all HTTP and
// native updater responses are isolated fixtures. No signed bundle is fetched,
// installed or relaunched. Native marker here only exercises existing UI gating.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const metadata=JSON.parse(await readFile('src-tauri/pi-agent-desktop-package.json','utf8'));
const independent=JSON.parse(await readFile('src-tauri/tauri.independent.dev.conf.json','utf8'));
const [major,minor,patch]=metadata.version.split('.').map(Number),newer=`${major}.${minor}.${patch+1}`,older=patch>0?`${major}.${minor}.${patch-1}`:minor>0?`${major}.${minor-1}.0`:`${major-1}.0.0`,repo='ojbkxc/pi-agent-desktop';
const source=`
import React from 'react';import {createRoot} from 'react-dom/client';import {I18nProvider,useI18n} from './hooks/useI18n';import {AppUpdatesSection} from './components/AppUpdatesSection';
window.nativeChecks=0;window.relaunches=0;window.busy=[];
function Fixture(){const {setLocale}=useI18n();window.setLocale=setLocale;return <main style={{padding:12,maxWidth:820,margin:'auto'}}><AppUpdatesSection onBusyChange={value=>window.busy.push(value)}/></main>}
createRoot(document.getElementById('root')).render(<I18nProvider><Fixture/></I18nProvider>);`;
const mocks={name:'synthetic-native-check',setup(build){build.onResolve({filter:/^@tauri-apps\/plugin-(updater|process)$/},args=>({path:args.path,namespace:'native-fixture'}));build.onLoad({filter:/.*/,namespace:'native-fixture'},args=>({loader:'js',contents:args.path.endsWith('updater')?'export async function check(){window.nativeChecks++;return null;}':'export async function relaunch(){window.relaunches++;throw Error("fixture must not relaunch");}'}));}};
const bundles={};for(const edition of ['compatible','independent'])bundles[edition]=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'jsx'},bundle:true,platform:'browser',format:'iife',write:false,jsx:'automatic',plugins:[mocks],define:{'process.env.NODE_ENV':'"production"','process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV':edition==='independent'?'"1"':'"0"','process.env.PI_AGENT_INDEPENDENT_DEV':'"0"'}});
const css=(await Promise.all(['app/globals.css','app/settings.css','app/native-theme.css'].map(p=>readFile(p,'utf8')))).map(s=>s.replace(/^@import[^;]*;/gm,'')).join('\n');
const server=createServer((req,res)=>{const url=new URL(req.url,'http://fixture');if(url.pathname==='/compatible.js'||url.pathname==='/independent.js'){res.setHeader('Content-Type','text/javascript');return res.end(bundles[url.pathname.slice(1,-3)].outputFiles[0].contents);}if(url.pathname==='/style.css'){res.setHeader('Content-Type','text/css');return res.end(css);}if(url.pathname!=='/'){res.statusCode=404;return res.end('{}');}const edition=url.searchParams.get('edition')==='independent'?'independent':'compatible';res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div>${url.searchParams.get('desktop')==='1'?'<script>window.__TAURI_INTERNALS__={}</script>':''}<script src="/${edition}.js"></script>`);});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
const words={en:{base:'Package base version',channel:'Not configured',retry:'Check again',unknown:'Latest release has not been verified.',listed:'A newer compatible release is listed.'},'zh-CN':{base:'软件包基础版本',channel:'未配置',retry:'重新检查',unknown:'最新发布尚未核实。',listed:'检测到更新的兼容版发布。'},'zh-TW':{base:'套件基礎版本',channel:'未配置',retry:'重新檢查',unknown:'最新發布尚未核實。',listed:'檢測到更新的相容版發布。'}};
const component=(status='available',version=newer,extra={})=>({project:'pi-agent-desktop',name:'pi-agent-desktop',repository:repo,repositoryUrl:`https://github.com/${repo}`,currentVersion:metadata.version,releaseStatus:status,latestVersion:status==='available'?version:null,releaseUrl:status==='available'?`https://github.com/${repo}/releases/tag/v${version}`:null,updateAvailable:status==='available'&&version===newer,...extra});
function gate(){let resolve;const promise=new Promise(r=>resolve=r);return {resolve,promise};}
async function bounded(promise){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('fixture gate timeout')),12000);})]);}finally{clearTimeout(timer);}}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});const widths=[1280,390,320],themes=['light','dark'],wf=process.env.RELEASE_WIDTH,tf=process.env.RELEASE_THEME;assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const colorScheme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},colorScheme,hasTouch:width<=390,reducedMotion:'reduce'});await pinLocale(page,'en');
  let response={components:[component('unknown')]},hold=null;const reads=[],errors=[],external=[];
  page.on('pageerror',e=>errors.push(e.message));await page.route('**/*',async route=>{const req=route.request();if(!req.url().startsWith(base)){external.push(req.url());return route.abort();}const url=new URL(req.url());assert.equal(req.method(),'GET');if(url.pathname==='/api/updates'){assert.equal(url.searchParams.get('refresh'),'1');reads.push(url.pathname);const result=structuredClone(response);if(hold){const waiting=hold;hold=null;waiting.entered.resolve();await waiting.release.promise;}return route.fulfill({json:result});}if(url.pathname==='/api/network-proxy')return route.fulfill({json:{activeProxy:null}});if(url.pathname.startsWith('/api/'))return route.fulfill({status:404,json:{}});return route.continue();});
  try{
   const card=page.getByTestId('app-version-updates'),status=card.locator('[data-release-evidence]');
   const waitKind=async(kind)=>page.waitForFunction(kind=>document.querySelector('[data-release-evidence]')?.getAttribute('data-release-evidence')===kind,kind);
   const locale=async(l)=>{await page.evaluate(l=>window.setLocale(l),l);};
   const noOverflow=async()=>{const geometry=await card.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,buttons:[...el.querySelectorAll('button')].map(b=>b.getBoundingClientRect().height)}));assert.ok(geometry.scroll<=geometry.width+1,JSON.stringify(geometry));if(width<=390)for(const height of geometry.buttons)assert.ok(height>=44,JSON.stringify(geometry));};
   await page.goto(base+'/?edition=independent&desktop=1');await card.waitFor();
   assert.equal(await card.getAttribute('data-edition'),'independent-dev');
   assert.ok((await card.textContent()).includes(independent.productName));assert.ok((await card.textContent()).includes(independent.identifier));assert.ok((await card.textContent()).includes(`v${metadata.version}`));
   for(const [l,w] of Object.entries(words)){await locale(l);await card.getByText(w.base,{exact:true}).waitFor();await card.getByText(w.channel,{exact:true}).waitFor();await noOverflow();}
   assert.equal(await card.locator('button,a').count(),0);assert.deepEqual(reads,[]);assert.equal(await page.evaluate(()=>window.nativeChecks),0);
   // Plain browser: absence/unknown is not "latest", and installing is not offered.
   await page.goto(base+'/?edition=compatible');await waitKind('unverified');assert.equal(await status.textContent(),words.en.unknown);assert.equal(await card.locator('a').count(),0);
   let check=card.getByRole('button',{name:words.en.retry});response={components:[component('unpublished')]};await check.focus();await check.press('Enter');await waitKind('unpublished');assert.equal(await status.textContent(),'No releases');assert.equal(await check.evaluate(el=>document.activeElement===el),true);
   response={components:[component()]};await check.press('Enter');await waitKind('available');assert.equal(await card.locator('a').getAttribute('href'),`https://github.com/${repo}/releases/tag/v${newer}`);assert.equal(await card.locator('button').count(),1,'web browser must not pretend to install a native bundle');assert.ok((await card.textContent()).includes('Install signed updates in the packaged desktop app.'));
   // Synthetic packaged desktop: cached error never exposes an install action.
   response={components:[component()],errors:[{project:'pi-agent-desktop',message:'fixture offline'}]};await page.goto(base+'/?edition=compatible&desktop=1');await waitKind('failed');assert.equal(await card.locator('a').count(),0);assert.equal(await card.locator('button').count(),1);
   check=card.getByRole('button',{name:words.en.retry});response={components:[component()]};await check.focus();await check.press('Enter');await waitKind('available');
   await page.waitForFunction(()=>document.querySelectorAll('.settings-updates button').length===2);const install=card.locator('button.config-button-primary');assert.equal(await install.isEnabled(),true);
   // A fresh read invalidates the previous action immediately and never allows a duplicate check.
   const delayed={entered:gate(),release:gate()};hold=delayed;response={components:[component('available',newer,{releaseUrl:`https://github.com/foreign/repo/releases/tag/v${newer}`})]};const oldReads=reads.length;
   await check.focus();await check.press('Enter');await bounded(delayed.entered.promise);await waitKind('checking');assert.equal(await install.count(),0);assert.equal(await card.locator('a').count(),0);assert.equal(await check.getAttribute('aria-disabled'),'true');await check.press('Enter');assert.equal(reads.length,oldReads+1);delayed.release.resolve();await waitKind('unverified');assert.equal(await card.locator('a').count(),0);assert.equal(await install.count(),0);
   response={components:[component()]};await check.press('Enter');await waitKind('available');await install.waitFor();await install.focus();await install.press('Enter');await card.getByRole('alert').waitFor();assert.equal(await page.evaluate(()=>window.nativeChecks),1);assert.equal(await page.evaluate(()=>window.relaunches),0);assert.equal(await install.isDisabled(),true,'no signed platform bundle requires explicit recheck, not a repeated updater call');
   for(const [l,w] of Object.entries(words)){await locale(l);await card.getByRole('button',{name:w.retry}).waitFor();assert.equal(await status.textContent(),w.listed);await noOverflow();}
   await locale('en');check=card.getByRole('button',{name:words.en.retry});response={components:[component('available',older)]};await check.focus();await check.press('Enter');await waitKind('ahead');assert.equal(await install.count(),0);assert.equal(await status.textContent(),'This build is newer than the latest published release.');
   response={components:[component('available',metadata.version)]};await check.press('Enter');await waitKind('latest');assert.equal(await status.textContent(),"You're on the latest version.");assert.equal(await install.count(),0);await noOverflow();
   assert.equal(await page.evaluate(()=>window.nativeChecks),1);assert.equal(await page.evaluate(()=>window.relaunches),0);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   console.log(`release settings ${width} ${colorScheme}: PASS (both editions, three locales, ${reads.length} fixture metadata reads, one synthetic signed-bundle check, no release/install)`);
  }finally{hold?.release.resolve();await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
