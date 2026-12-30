// Actual ChatInput slash, file and session completion buttons against synthetic read-only summary/index data. No model or mutation.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const source=`
import React,{useEffect} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ChatInput} from "./components/ChatInput";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 useGlobalKeyboardShortcuts({});useEffect(()=>{registerAbortHandler(()=>window.aborts++);return()=>registerAbortHandler(null);},[]);
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"auto"}}><div data-testid="outside" style={{flex:1}}/>
 <ChatInput draftKey="fixture-draft" cwd="/fixture/project" isStreaming={false} onSend={()=>window.sends++} onAbort={()=>window.aborts++}
 onBuiltinCommand={async()=>{window.builtins++;return {status:"ok"}}}
 slashCommands={[{name:"fixture-command",source:"extension",description:"Synthetic command"}]}
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]} />
 </main>;
}
window.sends=0;window.aborts=0;window.builtins=0;createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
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
const wf=process.env.COMPOSER_SUGGESTION_WIDTH,tf=process.env.COMPOSER_SUGGESTION_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid composer disclosure width");
assert.ok(!tf||themes.includes(tf),"invalid composer disclosure theme");
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:660},hasTouch:width<=390,reducedMotion:"reduce",colorScheme:theme});
  const errors=[],writes=[],reads=[];await pinLocale(page,"en");page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    const r=route.request(),url=new URL(r.url());if(url.origin!==base)return route.abort();
    if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
    if(url.pathname==="/api/tool-approval")return route.fulfill({json:{mode:"dangerous",modes:["off","dangerous","all"],local:false}});
    if(url.pathname==="/api/lean-mode")return route.fulfill({json:{enabled:false}});
    if(url.pathname==="/api/file-index"){reads.push(url.pathname);return route.fulfill({json:{files:["fixture-alpha.txt","fixture-beta.txt"],truncated:false}});}
    if(url.pathname==="/api/sessions"){reads.push(url.pathname);return route.fulfill({json:{sessions:[{id:"fixture-session-alpha",name:"Fixture Alpha",firstMessage:"Synthetic history",modified:"2025-01-01",messageCount:2}]}});}
    return route.continue();
  });
  // The hosted matrix once timed out on focused Enter only in 320/dark.
  // Record bounded event categories (never DOM text, URLs, or input strings)
  // so a subsequent failure distinguishes lost focus from lost activation.
  let phase={locale:"en",kind:"setup",action:"setup",query:"",result:""};
  await page.addInitScript(()=>{
   window.__suggestionTrace=[];
   const describe=target=>{
    if(target===document.body)return "body";
    if(!(target instanceof Element))return "other";
    if(target.matches(".chat-input-textarea"))return "editor";
    if(target.closest(".app-suggestion-menu button"))return "suggestion-button";
    if(target.closest(".app-suggestion-menu"))return "suggestion-menu";
    return "other";
   };
   const allowedKeys=["Enter"," ","Escape","Tab","ArrowUp","ArrowDown","ArrowLeft","ArrowRight"];
   for(const type of ["keydown","keyup","click","focusin","focusout","input","selectionchange"]){
    document.addEventListener(type,event=>{
     const key=event instanceof KeyboardEvent?(allowedKeys.includes(event.key)?event.key:"other"):undefined;
     window.__suggestionTrace.push({type,key,target:describe(event.target),active:describe(document.activeElement),trusted:event.isTrusted});
     if(window.__suggestionTrace.length>20)window.__suggestionTrace.shift();
    },true);
   }
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
   const input=page.locator(".chat-input-textarea");
   const cases=[{kind:"slash",query:"/fixture",name:/fixture-command/,result:"/fixture-command "},{kind:"file",query:"read @fixture-alpha",name:/fixture-alpha.txt/,result:"read @fixture-alpha.txt "},{kind:"session",query:"use #Fixture",name:/Fixture Alpha/,result:'use #"Fixture Alpha" '}];
   const menu=page.locator(".app-suggestion-menu");
   const prepare=async scenario=>{await input.fill("");await input.fill(scenario.query);const row=menu.getByRole("button",{name:scenario.name});await row.waitFor();return row;};
   const verify=async scenario=>{
    await page.waitForFunction(expected=>document.querySelector(".chat-input-textarea").value===expected,scenario.result);
    await menu.waitFor({state:"detached"});
    await page.waitForFunction(expected=>{const el=document.querySelector(".chat-input-textarea");return document.activeElement===el&&el.selectionStart===expected.length&&el.selectionEnd===expected.length;},scenario.result);
    assert.deepEqual(await page.evaluate(()=>[window.sends,window.aborts,window.builtins]),[0,0,0]);
   };
   for(const locale of ["en","zh-CN","zh-TW"]){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    for(const scenario of cases){
     phase={locale,kind:scenario.kind,action:"Enter",query:scenario.query,result:scenario.result};
     // Native keyboard and assistive-target click work from the actual focused button.
     let row=await prepare(scenario);await row.focus();
     assert.equal(await row.evaluate(el=>el===document.activeElement),true,"exact suggestion button focused immediately before native Enter");
     await row.press("Enter");await verify(scenario);
     if(scenario.kind!=="slash"){
      // Hosted @ Enter failure: the unfocused textarea reports a caret two
      // characters earlier than the query captured for the focused option.
      phase.action="unfocused-caret-drift";row=await prepare(scenario);await row.focus();
      await input.evaluate(el=>el.setSelectionRange(el.value.length-2,el.value.length-2));
      assert.equal(await row.evaluate(el=>el===document.activeElement),true);
      await row.press("Enter");await verify(scenario);
     }
     phase.action="Space";row=await prepare(scenario);await row.focus();await row.press("Space");await verify(scenario);
     phase.action="assistive-click";row=await prepare(scenario);await row.focus();await row.evaluate(el=>el.click());await verify(scenario);
     // A press that is released outside must not pick or mutate the draft.
     phase.action="cancelled-pointer";row=await prepare(scenario);const rect=await row.boundingBox();await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);await page.mouse.down();
     assert.equal(await input.inputValue(),scenario.query);await page.mouse.move(4,4);await page.mouse.up();assert.equal(await input.inputValue(),scenario.query);
     // The existing row click and touch action commit exactly once.
     phase.action="pointer-click";if(width<=390)await row.tap();else await row.click();await verify(scenario);
     // IME Escape on a focused row must neither close the palette nor abort;
     // a deliberate ordinary Escape closes only this palette and restores typing.
     phase.action="IME-and-Escape";row=await prepare(scenario);await row.focus();await row.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",keyCode:229,bubbles:true,cancelable:true})));
     assert.ok(await menu.isVisible());assert.equal(await input.inputValue(),scenario.query);
     await row.press("Escape");await menu.waitFor({state:"detached"});assert.equal(await input.evaluate(el=>el===document.activeElement),true);assert.equal(await input.inputValue(),scenario.query);
     // The textarea still owns its pre-existing IME/Tab completion path.
     phase.action="textarea-Tab";row=await prepare(scenario);await input.focus();await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",keyCode:229,isComposing:true,bubbles:true,cancelable:true})));
     assert.equal(await input.inputValue(),scenario.query);assert.ok(await menu.isVisible());
     await input.press("Tab");await verify(scenario);
    }
   }
   // A deliberate interior caret while the editor remains focused must use
   // the newly displayed query, preserving the exact rest of the draft.
   const interiorCases=[
    {kind:"file",query:"read @fixture-alphaTAIL",caret:"read @fixture-alpha".length,name:/fixture-alpha.txt/,result:"read @fixture-alpha.txt TAIL"},
    {kind:"file",query:'read @"fixture-alpha" after',caret:'read @"fixture-alpha'.length,name:/fixture-alpha.txt/,result:'read @"fixture-alpha.txt"  after'},
    {kind:"session",query:"use #FixtureTAIL",caret:"use #Fixture".length,name:/Fixture Alpha/,result:'use #"Fixture Alpha" TAIL'},
    {kind:"session",query:'use #"Fixture Alpha" after',caret:'use #"Fixture Alpha'.length,name:/Fixture Alpha/,result:'use #"Fixture Alpha"  after'},
   ];
   for(const scenario of interiorCases){
    phase={locale:"zh-TW",kind:scenario.kind,action:"intentional-interior-caret",query:scenario.query,result:scenario.result};
    await input.fill("");await input.fill(scenario.query);await input.focus();
    // Use actual editor key movement (and its native onSelect lifecycle),
    // rather than the unfocused synthetic drift used above.
    for(let move=scenario.query.length;move>scenario.caret;move--)await input.press("ArrowLeft");
    const row=menu.getByRole("button",{name:scenario.name});await row.waitFor();
    assert.equal(await input.evaluate(el=>el.selectionStart),scenario.caret);
    // The active editor's existing Tab path consumes only the captured token.
    await input.press("Tab");
    await page.waitForFunction(expected=>document.querySelector(".chat-input-textarea").value===expected,scenario.result);
    await menu.waitFor({state:"detached"});
    const suffix=scenario.result.endsWith("TAIL")?"TAIL":" after";
    const expectedCaret=scenario.result.length-suffix.length;
    await page.waitForFunction(expected=>{const el=document.querySelector(".chat-input-textarea");return document.activeElement===el&&el.selectionStart===expected&&el.selectionEnd===expected;},expectedCaret);
   }
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.ok(reads.includes("/api/file-index")&&reads.includes("/api/sessions"));
   console.log(`PASS ${width}/${theme}: slash/file/session native keyboard and touch completion, drag-cancel unchanged, IME/Escape/Tab/caret, no sends`);
  }catch(error){
   const context={width,theme,locale:phase.locale,kind:phase.kind,action:phase.action};
   try{
    const state=await page.evaluate(({query,result})=>{
     const input=document.querySelector(".chat-input-textarea"),active=document.activeElement;
     return {matchesQuery:input?.value===query,matchesExpected:input?.value===result,inputLength:input?.value.length,expectedLength:result.length,
      selectionStart:input?.selectionStart,selectionEnd:input?.selectionEnd,editorFocused:active===input,
      suggestionFocused:Boolean(active?.closest(".app-suggestion-menu button")),bodyFocused:active===document.body,
      menuCount:document.querySelectorAll(".app-suggestion-menu").length,trace:window.__suggestionTrace??[]};
    },{query:phase.query,result:phase.result});
    console.error("Composer suggestion failure evidence",JSON.stringify({...context,state}));
   }catch{console.error("Composer suggestion failure evidence unavailable",JSON.stringify(context));}
   throw error;
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
