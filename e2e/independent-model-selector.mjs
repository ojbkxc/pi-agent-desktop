// Actual ChatInput and field ModelSelector, against synthetic state. The only
// accepted operations are local callback records; no model requests or writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const source=`
import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ChatInput} from "./components/ChatInput";
import {ModelSelector} from "./components/ModelSelector";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
const models=Array.from({length:10},(_,i)=>({provider:i===9?"other-fixture":"fixture",providerName:i===9?"Other Fixture":"Fixture",id:"model-"+i,name:"Fixture Model "+(i===9?4:i)}));
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [model,setModel]=useState({provider:"fixture",modelId:"model-4"});
 const [defaultModel,setDefaultModel]=useState(model),[busy,setBusy]=useState(false),[streaming,setStreaming]=useState(false);
 const [field,setField]=useState({provider:"fixture",modelId:"model-0"});
 window.setStreaming=setStreaming;
 useGlobalKeyboardShortcuts({});useEffect(()=>{registerAbortHandler(()=>window.aborts++);return()=>registerAbortHandler(null)},[]);
 const switchModel=(provider,modelId)=>{window.switches.push({provider,modelId});setBusy(true);setModel({provider,modelId});setTimeout(()=>setBusy(false),150)};
 const saveDefault=(provider,modelId)=>{window.defaults.push({provider,modelId});setDefaultModel({provider,modelId})};
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"auto"}}>
  <div data-testid="fixture-field" style={{width:"min(220px,80%)",marginLeft:"auto",transform:"translateX(0px)",padding:8}}>
   <ModelSelector options={models.slice(0,2).map(m=>({provider:m.provider,providerName:m.providerName,modelId:m.id,name:m.name}))}
    value={field} onChange={(provider,modelId)=>{window.fields.push({provider,modelId});setField({provider,modelId})}} onClear={()=>{window.clears++;setField(null)}} emptyLabel="Inherit" ariaLabel="Fixture agent model" variant="field" placement="auto" />
  </div>
  <div style={{flex:1}}/>
  <ChatInput draftKey="fixture-model-picker" cwd="/fixture/project" isStreaming={streaming} onSend={()=>window.sends++} onAbort={()=>window.aborts++} onFollowUp={()=>window.sends++}
   model={model} modelList={models} onModelChange={switchModel} modelSwitching={busy} defaultModel={defaultModel} onSetDefaultModel={saveDefault}
   thinkingLevel="high" onThinkingLevelChange={()=>{}} toolPreset="configured" onToolPresetChange={()=>{}} />
 </main>
}
window.switches=[];window.defaults=[];window.fields=[];window.clears=0;window.aborts=0;window.sends=0;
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
const widths=[1280,390,320],themes=["light","dark"];
const wf=process.env.MODEL_SELECTOR_WIDTH,tf=process.env.MODEL_SELECTOR_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid model selector width");assert.ok(!tf||themes.includes(tf),"invalid theme");
const copy={en:{change:"Change model",filter:"Filter models…",popup:"Select model"},"zh-CN":{change:"更换模型",filter:"筛选模型…",popup:"选择模型"},"zh-TW":{change:"更換模型",filter:"篩選模型…",popup:"選擇模型"}};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:760},hasTouch:width<=390,reducedMotion:"reduce",colorScheme:theme});
  await pinLocale(page,"en");const errors=[],writes=[];page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",r=>{if(!r.request().url().startsWith(base))return r.abort();if(r.request().method()!=="GET"){writes.push(r.request().url());return r.abort()}return r.continue()});
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const trigger=page.locator(".model-selector.is-toolbar > button"),field=page.getByRole("button",{name:"Fixture agent model",exact:true});
   const popup=page.locator("[data-model-selector-popup]"),filter=popup.locator("input"),selected=popup.locator('[role="option"][aria-selected="true"]');
   const inside=async()=>{
    await page.waitForFunction(()=>{const p=document.querySelector('[data-model-selector-popup]')?.getBoundingClientRect(),v=window.visualViewport;return !!p&&p.width>0&&p.height>0&&p.left>=(v?.offsetLeft??0)-1&&p.right<=(v?.offsetLeft??0)+(v?.width??innerWidth)+1&&p.top>=(v?.offsetTop??0)-1&&p.bottom<=(v?.offsetTop??0)+(v?.height??innerHeight)+1});
   };
   const close=async()=>{await page.keyboard.press("Escape");await popup.waitFor({state:"detached"});};
   const textarea=page.locator("textarea.chat-input-textarea");await textarea.fill("unsent fixture draft");
   await trigger.focus();await page.keyboard.press("ArrowDown");await page.getByRole("listbox").waitFor({timeout:5000});await popup.waitFor();
   await selected.waitFor();
   if(width<=390)assert.equal(await selected.evaluate(el=>document.activeElement===el),true,"keyboard opens with actual choice focused without a phone text keyboard");
   else assert.equal(await filter.evaluate(el=>document.activeElement===el),true);
   await inside();await close();assert.equal(await trigger.evaluate(el=>document.activeElement===el),true);
   for(const [locale,label] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await page.waitForFunction(label=>document.querySelector('.model-selector.is-toolbar > button')?.getAttribute("aria-label")===label,label.change);
    if(width<=390)await trigger.tap();else await trigger.click();
    await popup.waitFor();assert.equal(await popup.getAttribute("aria-label"),label.popup);assert.equal(await filter.getAttribute("aria-label"),label.filter);
    if(width<=390)assert.equal(await selected.evaluate(el=>document.activeElement===el),true,"touch opening focuses a real model, not the text keyboard");
    await inside();await trigger.focus();await close();
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await trigger.focus();await page.keyboard.press("ArrowDown");await popup.waitFor();
   await filter.fill("other-fixture/model-9");await filter.press("ArrowDown");
   const option=popup.locator('[role="option"]');assert.equal(await option.count(),1);assert.equal(await option.evaluate(el=>document.activeElement===el),true);
   await page.keyboard.press("Tab");const star=popup.locator("button.app-default-star");assert.equal(await star.evaluate(el=>document.activeElement===el),true);
   await page.keyboard.press("Enter");await popup.locator(".app-default-star.is-default").waitFor();
   assert.deepEqual(await page.evaluate(()=>window.defaults),[{provider:"other-fixture",modelId:"model-9"}]);assert.equal(await option.evaluate(el=>document.activeElement===el),true);
   assert.deepEqual(await page.evaluate(()=>window.switches),[],"saving default is separate from switching current model");
   await page.keyboard.press("Enter");await popup.waitFor({state:"detached"});
   await page.waitForFunction(()=>{const e=document.querySelector('.model-selector.is-toolbar > button');return e&&!e.disabled&&document.activeElement===e});
   assert.deepEqual(await page.evaluate(()=>window.switches),[{provider:"other-fixture",modelId:"model-9"}]);
   assert.match(await trigger.innerText(),/Other Fixture/,"same-name model switch changes the visible provider context");
   assert.equal(await textarea.inputValue(),"unsent fixture draft");
   // Actual viewport resize while the menu remains open must re-fit instead of
   // using the old click-time anchor. The draft/control row cannot move it offscreen.
   await trigger.press("ArrowDown");await popup.waitFor();
   await page.setViewportSize({width,height:260});await inside();
   await page.setViewportSize({width,height:760});await inside();
   await close();
   await field.focus();await page.keyboard.press("ArrowDown");await popup.waitFor();await inside();
   assert.equal(await popup.getAttribute("aria-label"),"Fixture agent model");
   assert.equal(await selected.evaluate(el=>document.activeElement===el),true,"small field list focuses current choice");
   await page.keyboard.press("End");assert.equal(await popup.locator('[role="option"]').last().evaluate(el=>document.activeElement===el),true);
   await page.keyboard.press("Enter");await popup.waitFor({state:"detached"});
   assert.deepEqual(await page.evaluate(()=>window.fields),[{provider:"fixture",modelId:"model-1"}]);
   assert.equal(await field.evaluate(el=>document.activeElement===el),true);
   await field.press("ArrowDown");await popup.waitFor();await page.keyboard.press("Home");await page.keyboard.press("Enter");await popup.waitFor({state:"detached"});
   assert.equal(await page.evaluate(()=>window.clears),1);
   await page.evaluate(()=>window.setStreaming(true));
   await trigger.press("ArrowDown");await popup.waitFor();await close();
   assert.equal(await trigger.evaluate(el=>document.activeElement===el),true);
   assert.equal(await textarea.inputValue(),"unsent fixture draft");
   assert.deepEqual(await page.evaluate(()=>[window.aborts,window.sends]),[0,0]);assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log(`PASS: model selection ${width}px ${theme}; three locales, keyboard/mobile focus, default vs active identity, live viewport fit, field and streaming Escape`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
