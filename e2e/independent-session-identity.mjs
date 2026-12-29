// Actual persisted-session title strip with intercepted existing PATCH only.
// Synthetic title/session identity; no file, model or real session mutation.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const firstTitle="Plan the project with a clear conversation title that is intentionally long enough to exercise the reading column without hiding the rename action";
const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SessionTitleStrip} from "./components/AgentTeams/SessionTitleStrip";
const first={id:"fixture-chat",firstMessage:${JSON.stringify(firstTitle)},name:""};
const second={id:"fixture-project",firstMessage:"Project history stays intact",name:"Real project history"};
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [scope,setScope]=useState("chat"),[catalog,setCatalog]=useState([first,second]);
 const onRenamed=(id,name)=>{window.receipts.push({id,name});setCatalog(rows=>rows.map(row=>row.id===id?{...row,name}:row))};
 return <main style={{maxWidth:820,padding:16,margin:"auto"}}>
 <SessionTitleStrip session={catalog[scope==="chat"?0:1]} compact={innerWidth<=390} scope={scope} onRenamed={onRenamed}/>
 <button data-testid="fixture-outside" onClick={()=>{}}>History focus target</button>
 <button data-testid="fixture-switch" onClick={()=>setScope(s=>s==="chat"?"project":"chat")}>Switch fixture history</button>
 <p>Existing conversation history is retained.</p>
 </main>;
}
window.receipts=[];
createRoot(document.querySelector("#root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const widths=[1280,390,320],themes=["light","dark"];
const wf=process.env.SESSION_IDENTITY_WIDTH,tf=process.env.SESSION_IDENTITY_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid identity width");
assert.ok(!tf||themes.includes(tf),"invalid identity theme");
const labels={en:{chat:"Conversation",project:"Project session",rename:"Rename session"}, "zh-CN":{chat:"对话",project:"项目会话",rename:"重命名会话"}, "zh-TW":{chat:"對話",project:"專案會話",rename:"重新命名會話"}};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:700},hasTouch:width<=390,reducedMotion:"reduce",colorScheme:theme});
  const requests=[],held=[],errors=[],unexpected=[];
  page.on("pageerror",e=>errors.push(e.message));await pinLocale(page,"en");
  await page.route("**/*",route=>{
   const r=route.request(),url=new URL(r.url());
   if(url.origin!==base)return route.abort();
   if(r.method()==="GET")return route.continue();
   if(r.method()!=="PATCH"||!url.pathname.startsWith("/api/sessions/")){unexpected.push(r.url());return route.abort();}
   requests.push({id:url.pathname.split("/").pop(),...r.postDataJSON()});
   if(requests.length===2)return route.fulfill({status:503,json:{error:"Fixture rename unavailable"}});
   if(requests.length===1||requests.length===4){held.push(route);return;}
   return route.fulfill({json:{ok:true}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.classList.toggle("dark",theme==="dark");document.documentElement.dataset.theme=theme},theme);
   const strip=page.getByTestId("session-title-strip"),rename=page.getByTestId("session-title-rename"),input=page.getByTestId("session-title-input"),save=page.getByTestId("session-title-save");
   const outside=page.getByTestId("fixture-outside"),switcher=page.getByTestId("fixture-switch");
   await rename.waitFor();
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await page.getByText(copy.chat,{exact:true}).waitFor();
    assert.equal(await strip.getAttribute("data-scope"),"chat");
    assert.match(await rename.getAttribute("aria-label"),new RegExp(copy.rename));
    const rect=await rename.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width+1);
    if(width<=390)assert.ok(rect.height>=44);
    const title=rename.locator(".conversation-identity-title");
    assert.ok(await title.evaluate(el=>el.scrollWidth<=el.clientWidth+1),"long title wraps rather than overflowing");
    assert.equal(await rename.getAttribute("title"),firstTitle);
    await rename.focus();await page.keyboard.press("Enter");await input.waitFor();
    assert.equal(await input.inputValue(),firstTitle);
    assert.equal(await input.getAttribute("maxlength"),"200");
    await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true})));
    await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",isComposing:true,bubbles:true})));
    assert.equal(await input.isVisible(),true);
    assert.deepEqual(requests,[]);
    await input.press("Escape");await rename.waitFor();
    assert.equal(await rename.evaluate(el=>el===document.activeElement),true,"cancel restores exact rename focus");
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   // The old cancelRef discarded this next first Save. Tab must also not
   // commit when moving to Save/Cancel, and a pending intent is singleflight.
   await rename.click();await input.fill("Verified new title");
   await input.press("Tab");assert.equal(await save.evaluate(el=>el===document.activeElement),true);
   assert.deepEqual(requests,[]);
   await page.keyboard.press("Enter");
   await page.waitForFunction(()=>document.querySelector('[data-testid="session-title-save"]')?.getAttribute("aria-disabled")==="true");
   await save.dispatchEvent("click");await outside.focus();
   const waitHeld=async n=>{for(let i=0;i<100&&held.length<n;i++)await new Promise(resolve=>setTimeout(resolve,25));assert.equal(held.length,n);};
   await waitHeld(1);
   assert.deepEqual(requests,[{id:"fixture-chat",name:"Verified new title"}]);
   await held[0].fulfill({json:{ok:true}});
   await page.waitForFunction(()=>document.querySelector('[data-testid="session-title-rename"]')?.title==="Verified new title");
   assert.equal(await outside.evaluate(el=>el===document.activeElement),true,"late success must not steal history focus");
   // Failed explicit rename retains its draft; blur does not silently retry.
   await rename.click();await input.fill("Retryable draft");await input.press("Enter");
   await strip.getByRole("alert").waitFor();
   assert.equal(await input.inputValue(),"Retryable draft");
   await outside.focus();assert.equal(requests.length,2);
   await save.click();
   await page.waitForFunction(()=>document.querySelector('[data-testid="session-title-rename"]')?.title==="Retryable draft");
   assert.equal(requests.length,3);
   // A real in-flight old-id reply may update its catalog row, never the
   // newly selected project editor or its displayed title.
   await rename.click();await input.fill("Original chat after switch");await input.press("Enter");
   await waitHeld(2);
   await switcher.click();
   await page.waitForFunction(()=>document.querySelector('[data-testid="session-title-strip"]')?.dataset.scope==="project");
   await held[1].fulfill({json:{ok:true}});
   assert.equal(await rename.getAttribute("title"),"Real project history");
   assert.equal(await input.count(),0);
   await switcher.click();
   await page.waitForFunction(()=>document.querySelector('[data-testid="session-title-rename"]')?.title==="Original chat after switch");
   assert.deepEqual(requests,[
    {id:"fixture-chat",name:"Verified new title"},{id:"fixture-chat",name:"Retryable draft"},
    {id:"fixture-chat",name:"Retryable draft"},{id:"fixture-chat",name:"Original chat after switch"},
   ]);
   assert.deepEqual(await page.evaluate(()=>window.receipts),[requests[0],requests[2],requests[3]]);
   assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
   console.log(`PASS: conversation identity ${width}px ${theme} (three locales, bounded title, IME, cancel/reopen, explicit retry, singleflight and scope)`);
  }finally{for(const route of held)await route.abort().catch(()=>{});await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
