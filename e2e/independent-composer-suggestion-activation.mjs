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
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
   const input=page.locator(".chat-input-textarea");
   const cases=[{query:"/fixture",name:/fixture-command/,result:"/fixture-command "},{query:"read @fixture-alpha",name:/fixture-alpha.txt/,result:"read @fixture-alpha.txt "},{query:"use #Fixture",name:/Fixture Alpha/,result:'use #"Fixture Alpha" '}];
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
     // Native keyboard and assistive-target click work from the actual focused button.
     let row=await prepare(scenario);await row.focus();await row.press("Enter");await verify(scenario);
     row=await prepare(scenario);await row.focus();await row.press("Space");await verify(scenario);
     row=await prepare(scenario);await row.focus();await row.evaluate(el=>el.click());await verify(scenario);
     // A press that is released outside must not pick or mutate the draft.
     row=await prepare(scenario);const rect=await row.boundingBox();await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2);await page.mouse.down();
     assert.equal(await input.inputValue(),scenario.query);await page.mouse.move(4,4);await page.mouse.up();assert.equal(await input.inputValue(),scenario.query);
     // The existing row click and touch action commit exactly once.
     if(width<=390)await row.tap();else await row.click();await verify(scenario);
     // IME Escape on a focused row must neither close the palette nor abort;
     // a deliberate ordinary Escape closes only this palette and restores typing.
     row=await prepare(scenario);await row.focus();await row.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",keyCode:229,bubbles:true,cancelable:true})));
     assert.ok(await menu.isVisible());assert.equal(await input.inputValue(),scenario.query);
     await row.press("Escape");await menu.waitFor({state:"detached"});assert.equal(await input.evaluate(el=>el===document.activeElement),true);assert.equal(await input.inputValue(),scenario.query);
     // The textarea still owns its pre-existing IME/Tab completion path.
     row=await prepare(scenario);await input.focus();await input.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",keyCode:229,isComposing:true,bubbles:true,cancelable:true})));
     assert.equal(await input.inputValue(),scenario.query);assert.ok(await menu.isVisible());
     await input.press("Tab");await verify(scenario);
    }
   }
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.ok(reads.includes("/api/file-index")&&reads.includes("/api/sessions"));
   console.log(`PASS ${width}/${theme}: slash/file/session native keyboard and touch completion, drag-cancel unchanged, IME/Escape/Tab/caret, no sends`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
