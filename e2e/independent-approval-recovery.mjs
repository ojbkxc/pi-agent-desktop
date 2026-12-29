// Real composer and approval indicator, isolated GET/PUT fixture. Only explicit
// approval clicks may write to the mock endpoint. No model, shell or live data.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){
 const [key,setKey]=useState(0);
 const {setLocale}=useI18n();
 window.setFixtureLocale=setLocale;
 window.remountComposer=()=>setKey(k=>k+1);
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"hidden"}}>
 <div style={{flex:1}}/>
 <ChatInput key={key} draftKey="fixture-approval" cwd="/fixture/project" projectPath="/fixture/project"
 isStreaming={false} onSend={()=>window.__send++} onAbort={()=>window.__abort++}
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model with a longer name",provider:"fixture"}]}
 onModelChange={()=>window.__modelChange++} thinkingLevel="high" onThinkingLevelChange={()=>{}}
 onToolPresetChange={()=>{}}
 toolPreset="configured"/>
 </main>
}
window.__send=0;window.__abort=0;window.__modelChange=0;
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents)}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css)}
 if(req.url!=="/"){res.statusCode=404;res.setHeader("Content-Type","application/json");return res.end("{}")}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/independent-approval-recovery";
await mkdir(out,{recursive:true});
const modes=["off","dangerous","all"];
const copy={
 en:{failed:"Approval unavailable · Retry",uncertain:"Approval unknown · Verify"},
 "zh-CN":{failed:"审批不可用 · 重查",uncertain:"审批未确认 · 核实"},
 "zh-TW":{failed:"審批不可用 · 重查",uncertain:"審批未確認 · 核實"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,390,320])for(const colorScheme of ["light","dark"]){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],calls=[];
  let mode="dangerous",local=true,getState="fail",putState="ok";
  let releaseInitial;
  const initialGate=new Promise(resolve=>{releaseInitial=resolve});
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const request=route.request(),url=request.url();
   if(!url.startsWith(base))return route.abort();
   if(url.endsWith("/api/tool-approval")){
    const method=request.method();
    if(method==="GET"){
     calls.push({method});
     if(calls.length===1)await initialGate;
     if(getState==="fail")return route.fulfill({status:503,json:{}});
     if(getState==="malformed")return route.fulfill({status:200,json:{mode,modes}});
     return route.fulfill({status:200,json:{mode,modes,local}});
    }
    if(method==="PUT"){
     const target=request.postDataJSON().mode;
     calls.push({method,target});
     if(putState==="uncertain"){
      // The server MAY already have applied it when the receipt is lost.
      mode=target;
      return route.fulfill({status:503,json:{}});
     }
     if(putState==="mismatch")return route.fulfill({status:200,json:{mode,modes,local}});
     mode=target;
     return route.fulfill({status:200,json:{mode,modes,local}});
    }
   }
   if(request.method()!=="GET"){writes.push(url);return route.abort()}
   return route.continue();
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const indicator=page.locator(".approval-mode-indicator");
   const button=indicator.locator("button");
   const textarea=page.locator(".chat-input-textarea");
   const waitPhase=phase=>page.locator(`.approval-mode-indicator[data-approval-state="${phase}"]`).waitFor();
   const clickKey=async()=>{await button.focus();await page.keyboard.press("Enter")};
   const verifyLayout=async()=>{
    const approval=await button.boundingBox();
    const controls=await page.locator(".chat-composer-controls").boundingBox();
    assert.ok(approval.x>=0&&approval.x+approval.width<=width,JSON.stringify(approval));
    assert.ok(approval.x>=controls.x&&approval.x+approval.width<=controls.x+controls.width+1,JSON.stringify({approval,controls}));
    if(width<=390){
     assert.ok(approval.height>=44,JSON.stringify(approval));
     const more=page.getByRole("button",{name:"More controls",exact:true});
     if(await more.count()&&await more.isVisible()){
      const other=await more.boundingBox();
      assert.ok(approval.x+approval.width<=other.x||other.x+other.width<=approval.x||approval.y+approval.height<=other.y||other.y+other.height<=approval.y,
       "approval control overlaps the other composer controls");
     }
    }
   };
   await waitPhase("loading");
   assert.ok(await button.isDisabled());
   assert.equal(await button.getAttribute("data-approval-mode"),null);
   releaseInitial();
   await waitPhase("unavailable");
   assert.equal(await button.getAttribute("data-approval-mode"),null);
   assert.equal(await button.getAttribute("aria-busy"),null);
   assert.ok(await button.isEnabled());
   assert.equal(await textarea.inputValue(),"");
   await textarea.fill("unsent draft");
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await page.waitForFunction(label=>document.querySelector(".approval-mode-indicator-label")?.textContent===label,labels.failed);
    await verifyLayout();
    assert.equal(await indicator.getByRole("alert").count(),1);
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}-unavailable.png`});
   }
   assert.deepEqual(calls,[{method:"GET"}],"locale changes and rendering must not reissue approval requests");
   await page.evaluate(()=>window.setFixtureLocale("en"));
   getState="malformed";
   await clickKey();
   await page.waitForFunction(()=>document.querySelector(".approval-mode-indicator")?.dataset.approvalState==="unavailable");
   assert.equal(calls.length,2);
   assert.equal(await button.getAttribute("data-approval-mode"),null);
   getState="ok";local=false;
   await clickKey();await waitPhase("ready");
   assert.equal(await button.getAttribute("data-approval-mode"),"dangerous");
   assert.ok(await button.isDisabled(),"remote status is strictly read-only");
   assert.equal(calls.length,3);
   local=true;
   await page.evaluate(()=>window.remountComposer());
   await page.waitForFunction(()=>document.querySelector(".approval-mode-indicator")?.dataset.approvalState==="ready"&&
     !document.querySelector(".approval-mode-indicator button")?.disabled);
   assert.equal(await textarea.inputValue(),"unsent draft");
   assert.equal(calls.length,4);
   await clickKey();
   const dialog=page.getByRole("dialog",{name:"Approval mode"});
   await dialog.waitFor();
   await dialog.getByRole("button",{name:"Cancel",exact:true}).click();
   await dialog.waitFor({state:"detached"});
   assert.equal(calls.filter(c=>c.method==="PUT").length,0,"cancelling must never apply");
   putState="uncertain";
   await clickKey();await dialog.waitFor();
   await dialog.getByRole("button",{name:"OK",exact:true}).click();
   await waitPhase("uncertain");
   assert.equal(await button.getAttribute("data-approval-mode"),null);
   assert.deepEqual(calls.filter(c=>c.method==="PUT"),[{method:"PUT",target:"all"}]);
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await page.waitForFunction(label=>document.querySelector(".approval-mode-indicator-label")?.textContent===label,labels.uncertain);
    await verifyLayout();
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}-uncertain.png`});
   }
   assert.equal(calls.length,5,"no auto-retry or optimistic readback");
   await page.evaluate(()=>window.setFixtureLocale("en"));
   getState="fail";
   await clickKey();
   await page.waitForFunction(()=>document.querySelector(".approval-mode-indicator")?.dataset.approvalState==="uncertain");
   assert.equal(calls.length,6,"verify makes one GET");
   assert.equal(calls.filter(c=>c.method==="PUT").length,1);
   getState="ok";
   await clickKey();await waitPhase("ready");
   assert.equal(await button.getAttribute("data-approval-mode"),"all","only verified GET establishes the mode after ambiguous PUT");
   assert.equal(calls.length,7);
   putState="ok";
   await clickKey();await waitPhase("ready");
   assert.equal(await button.getAttribute("data-approval-mode"),"off");
   putState="mismatch";
   await clickKey();await waitPhase("uncertain");
   assert.equal(await button.getAttribute("data-approval-mode"),null);
   assert.deepEqual(calls,[
    {method:"GET"},{method:"GET"},{method:"GET"},{method:"GET"},
    {method:"PUT",target:"all"},{method:"GET"},{method:"GET"},
    {method:"PUT",target:"off"},{method:"PUT",target:"dangerous"},
   ]);
   assert.equal(await textarea.inputValue(),"unsent draft");
   assert.deepEqual(await page.evaluate(()=>[window.__send,window.__abort,window.__modelChange]),[0,0,0]);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS: approval recovery ${width}px ${colorScheme}: three locales, bounded status, read-only remote, malformed GET, explicit confirm/cancel, uncertain PUT readback; no unintended writes`);
  }finally{releaseInitial();await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
