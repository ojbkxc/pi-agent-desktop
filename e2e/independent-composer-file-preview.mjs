// Actual local ChatInput text attachments in a constrained draft support rail; no model, external request or write.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const names=["alpha-draft.txt","beta-draft.txt","gamma-draft.txt","delta-draft.txt"];
const contents=names.map((name,index)=>Array.from({length:80},(_,line)=>`${name} / ${index+1} / line ${line+1}`).join("\n"));
const source=`
import React,{useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ChatInput} from "./components/ChatInput";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
const names=${JSON.stringify(names)},contents=${JSON.stringify(contents)};
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const ref=useRef(null),[draftKey,setDraftKey]=useState("fixture-draft-a");
 useGlobalKeyboardShortcuts({});
 useEffect(()=>{registerAbortHandler(()=>window.aborts++);return()=>registerAbortHandler(null);},[]);
 window.addAttachments=()=>ref.current.addTextFiles(names.map((name,i)=>new File([contents[i]],name,{type:"text/plain"})));
 window.switchDraft=()=>setDraftKey(key=>key==="fixture-draft-a"?"fixture-draft-b":"fixture-draft-a");
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"auto"}}>
 <div style={{flex:1}}/>
 <ChatInput ref={ref} draftKey={draftKey} isStreaming={false} chatOnly onSend={()=>window.sends++} onAbort={()=>window.aborts++}
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]} />
 </main>
}
window.sends=0;window.aborts=0;
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.setHeader("Content-Type","application/json");res.statusCode=404;return res.end("{}");}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const widths=[1280,390,320],themes=["light","dark"];
const wf=process.env.COMPOSER_FILE_PREVIEW_WIDTH,tf=process.env.COMPOSER_FILE_PREVIEW_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid composer disclosure width");
assert.ok(!tf||themes.includes(tf),"invalid composer disclosure theme");
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:420},hasTouch:width<=390,reducedMotion:"reduce",colorScheme:theme});
  const errors=[],writes=[];await pinLocale(page,"en");page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    const r=route.request(),url=new URL(r.url());if(url.origin!==base)return route.abort();
    if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
    if(url.pathname==="/api/tool-approval")return route.fulfill({json:{mode:"dangerous",modes:["off","dangerous","all"],local:false}});
    if(url.pathname==="/api/lean-mode")return route.fulfill({json:{enabled:false}});
    return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
   const textarea=page.locator(".chat-input-textarea");await textarea.fill("unsent draft");
   assert.deepEqual(await page.evaluate(()=>window.addAttachments()),[]);
   const rail=page.locator(".composer-support-rail");
   const scrollSnapshot=()=>page.evaluate(()=>({page:scrollY,main:document.querySelector("main").scrollTop,root:document.scrollingElement.scrollTop}));
   const labels={en:"Close","zh-CN":"关闭","zh-TW":"關閉"};
   for(const [locale,closeLabel] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    for(const i of [0,3]){
     const trigger=rail.getByRole("button",{name:names[i],exact:true});await trigger.waitFor();
     await trigger.focus();const outer=await scrollSnapshot();await trigger.press("Enter");
     const preview=rail.getByRole("region",{name:names[i],exact:true});await preview.waitFor();
     const inspector=rail.locator(".composer-file-inspector");const close=inspector.getByRole("button",{name:closeLabel,exact:true});await close.waitFor();
     assert.equal(await preview.textContent(),contents[i]);assert.equal(await trigger.getAttribute("aria-expanded"),"true");assert.equal(await trigger.getAttribute("aria-controls"),await inspector.getAttribute("id"));
     assert.equal(await preview.evaluate(el=>el===document.activeElement),true);
     const geometry=await rail.evaluate(el=>{const r=el.getBoundingClientRect(),p=el.querySelector(".composer-file-preview").getBoundingClientRect(),c=el.querySelector(".composer-file-preview-close").getBoundingClientRect();return {rail:r.toJSON(),preview:p.toJSON(),close:c.toJSON(),railTop:el.scrollTop,railHeight:el.clientHeight,visible:Math.max(0,Math.min(r.bottom,p.bottom)-Math.max(r.top,p.top))};});
     assert.ok(geometry.visible>=Math.min(30,geometry.railHeight-4),"selected attachment preview must reveal actual readable text: "+JSON.stringify(geometry));
     assert.ok(geometry.close.top>=geometry.rail.top-1&&geometry.close.bottom<=geometry.rail.bottom+1,JSON.stringify(geometry));
     if(width<=390)assert.ok(geometry.close.width>=44&&geometry.close.height>=44,JSON.stringify(geometry));
     assert.deepEqual(await scrollSnapshot(),outer,"opening preview must not scroll outside support rail");
     await page.keyboard.press("End");await page.waitForFunction(()=>document.querySelector(".composer-file-preview").scrollTop>0);
     if(i===0){await page.keyboard.press("Shift+Tab");assert.equal(await close.evaluate(el=>el===document.activeElement),true);await close.press("Enter");}
     else await page.keyboard.press("Escape");
     await preview.waitFor({state:"detached"});
     assert.equal(await trigger.evaluate(el=>el===document.activeElement),true);assert.deepEqual(await scrollSnapshot(),outer);
    }
   }
   // Touch/pointer inspection must not summon the text editor; close uses the same genuine action.
   await page.evaluate(()=>window.setFixtureLocale("en"));const target=rail.getByRole("button",{name:names[1],exact:true});
   if(width<=390)await target.tap();else await target.click();
   const preview=rail.getByRole("region",{name:names[1],exact:true});await preview.waitFor();assert.equal(await textarea.evaluate(el=>el===document.activeElement),false);
   const close=rail.locator(".composer-file-inspector").getByRole("button",{name:"Close",exact:true});if(width<=390)await close.tap();else await close.click();await preview.waitFor({state:"detached"});
   assert.equal(await target.evaluate(el=>el===document.activeElement),true);
   // Existing remove and As text remain exact file operations, keeping unrelated draft content.
   const remove=rail.locator(".composer-file-chip").filter({hasText:names[2]}).locator(".composer-file-chip-remove");await remove.focus();await remove.press("Enter");
   await rail.getByRole("button",{name:names[2],exact:true}).waitFor({state:"detached"});assert.equal(await textarea.inputValue(),"unsent draft");
   const asText=rail.locator(".composer-file-chip").filter({hasText:names[1]}).locator(".composer-file-action").nth(1);
   await textarea.evaluate(el=>el.setSelectionRange(el.value.length,el.value.length));await asText.focus();await asText.press("Enter");
   await rail.getByRole("button",{name:names[1],exact:true}).waitFor({state:"detached"});assert.equal(await textarea.inputValue(),"unsent draft"+contents[1]);
   await rail.getByRole("button",{name:names[0],exact:true}).click();await rail.locator(".composer-file-inspector").waitFor();
   await page.evaluate(()=>window.switchDraft());await rail.locator(".composer-file-inspector").waitFor({state:"detached"});
   assert.equal(await textarea.inputValue(),"");await page.evaluate(()=>window.switchDraft());
   await rail.getByRole("button",{name:names[0],exact:true}).waitFor();assert.equal(await textarea.inputValue(),"unsent draft"+contents[1]);assert.equal(await rail.locator(".composer-file-inspector").count(),0);
   assert.deepEqual(await page.evaluate(()=>[window.sends,window.aborts]),[0,0]);assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log(`PASS ${width}/${theme}: selected preview visible, exact filenames/bytes, keyboard/touch close, rail-only scroll, remove/as-text/draft switch`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
