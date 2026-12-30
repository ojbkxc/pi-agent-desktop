// Actual ChatInput runtime notices with synthetic acknowledged cancellation and completion. No model or mutation.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const source=`
import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ChatInput} from "./components/ChatInput";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [retry,setRetry]=useState(true),[branch,setBranch]=useState(true),[key,setKey]=useState("fixture-a");
 window.setRetry=setRetry;window.setBranch=setBranch;window.switchDraft=()=>{setKey(k=>k==="fixture-a"?"fixture-b":"fixture-a");setRetry(false);setBranch(false);};
 useGlobalKeyboardShortcuts({});useEffect(()=>{registerAbortHandler(()=>window.events.push("abort"));return()=>registerAbortHandler(null);},[]);
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"auto"}}><button data-testid="outside">Unrelated control</button><div data-testid="outside-gap" style={{flex:1}}/>
 <ChatInput draftKey={key} isStreaming={true} chatOnly onSend={()=>window.events.push("send")} onAbort={()=>window.events.push("abort")}
 retryInfo={retry?{attempt:2,maxAttempts:4,errorMessage:"Synthetic retry detail"}:null} onAbortRetry={()=>{window.events.push("cancel-retry");setRetry(false)}}
 branchSummaryPending={branch} onAbortBranchSummary={()=>{window.events.push("cancel-branch");setBranch(false)}}
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]} />
 </main>;
}
window.events=[];createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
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
const wf=process.env.NOTICE_FOCUS_WIDTH,tf=process.env.NOTICE_FOCUS_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid composer disclosure width");
assert.ok(!tf||themes.includes(tf),"invalid composer disclosure theme");
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:440},hasTouch:width<=390,reducedMotion:"reduce",colorScheme:theme});
  const errors=[],writes=[],reads=[];await pinLocale(page,"en");page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    const r=route.request(),url=new URL(r.url());if(url.origin!==base)return route.abort();
    if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
    if(url.pathname==="/api/tool-approval")return route.fulfill({json:{mode:"dangerous",modes:["off","dangerous","all"],local:false}});
    if(url.pathname==="/api/lean-mode")return route.fulfill({json:{enabled:false}});

    return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
   const textarea=page.locator(".chat-input-textarea"),rail=page.locator(".composer-support-rail"),outside=page.getByTestId("outside");await textarea.fill("unsent draft");
   const labels={en:{retry:"Cancel retry",branch:"Stop",editor:"Message composer"},"zh-CN":{retry:"取消重试",branch:"停止",editor:"消息输入区"},"zh-TW":{retry:"取消重試",branch:"停止",editor:"訊息輸入區"}};
   const expectFocus=async locator=>{assert.equal(await locator.evaluate(el=>el===document.activeElement),true);assert.equal(await textarea.evaluate(el=>el===document.activeElement),false,"notice restoration must not summon mobile editor keyboard");};
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const retry=rail.getByRole("button",{name:copy.retry,exact:true}),branch=rail.getByRole("button",{name:copy.branch,exact:true}),editor=page.getByRole("group",{name:copy.editor,exact:true});
    await page.evaluate(()=>{window.setRetry(true);window.setBranch(true);});await retry.waitFor();
    await retry.focus();await retry.press("Enter");await retry.waitFor({state:"detached"});await expectFocus(rail);
    await branch.focus();await branch.press("Enter");await branch.waitFor({state:"detached"});await expectFocus(editor);
    // A focused action may also disappear after an acknowledged passive update.
    await page.evaluate(()=>window.setRetry(true));await retry.waitFor();await editor.focus();await retry.focus();
    await page.keyboard.press("ArrowDown");await page.evaluate(()=>window.setRetry(false));await retry.waitFor({state:"detached"});await expectFocus(editor);
    // A later intentional focus wins and no detached old notice may steal it.
    await page.evaluate(()=>window.setRetry(true));await retry.waitFor();await retry.focus();await page.keyboard.press("ArrowDown");await outside.focus();
    await page.evaluate(()=>window.setRetry(false));await retry.waitFor({state:"detached"});await expectFocus(outside);
    // Deliberate click-away to a non-focusable surface is also not a lost
    // keyboard focus; a later acknowledgement must not recapture it.
    await page.evaluate(()=>window.setRetry(true));await retry.waitFor();await retry.focus();await page.keyboard.press("ArrowDown");await page.getByTestId("outside-gap").click();
    assert.equal(await page.evaluate(()=>document.activeElement===document.body),true);
    await page.evaluate(()=>window.setRetry(false));await retry.waitFor({state:"detached"});assert.equal(await page.evaluate(()=>document.activeElement===document.body),true);
    // Pointer/phone taps must not move focus to the composer or trigger a new action.
    await page.evaluate(()=>window.setRetry(true));await retry.waitFor();if(width<=390)await retry.tap();else await retry.click();await retry.waitFor({state:"detached"});
    assert.equal(await textarea.evaluate(el=>el===document.activeElement),false);assert.equal(await editor.evaluate(el=>el===document.activeElement),false);
    assert.equal(await textarea.inputValue(),"unsent draft");
   }
   // Reused ChatInput instances may change exact draft identity while a notice
   // is focused. That old notice is not permission to move focus into the new draft.
   await page.evaluate(()=>{window.setFixtureLocale("en");window.setRetry(true);window.setBranch(true);});
   const retry=rail.getByRole("button",{name:"Cancel retry",exact:true});await retry.waitFor();await retry.focus();await page.keyboard.press("ArrowDown");
   await page.evaluate(()=>window.switchDraft());await retry.waitFor({state:"detached"});
   // ChatInput applies the incoming draft in its own effect after the notice
   // unmounts; verify the actual committed incoming value before reading focus.
   await page.waitForFunction(()=>document.querySelector(".chat-input-textarea").value==="");assert.equal(await textarea.inputValue(),"");assert.equal(await page.locator(".chat-composer").evaluate(el=>el===document.activeElement),false);
   assert.equal(await rail.evaluate(el=>el===document.activeElement),false);await page.evaluate(()=>window.switchDraft());await page.waitForFunction(()=>document.querySelector(".chat-input-textarea").value==="unsent draft");
   assert.deepEqual(await page.evaluate(()=>window.events),Array.from({length:3},()=>["cancel-retry","cancel-branch","cancel-retry"]).flat());
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.deepEqual(reads,[]);
   console.log(`PASS ${width}/${theme}: exact same-draft keyboard receipt focus, passive completion, pointer/no keyboard, deliberate external focus and scope change`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
