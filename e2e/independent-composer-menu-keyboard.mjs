// Actual ChatInput keyboard traversal of constrained reasoning/tool menus. Synthetic state, no model or writes.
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
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [compacting,setCompacting]=useState(true);
 const [thinking,setThinking]=useState("high"),[tools,setTools]=useState("configured");
 useGlobalKeyboardShortcuts({});
 useEffect(()=>{registerAbortHandler(()=>window.aborts++);return()=>registerAbortHandler(null)},[]);
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"auto"}}>
 <div style={{flex:1}}/>
 <ChatInput draftKey="fixture-controls" cwd="/fixture/project" projectPath="/fixture/project-with-long-name"
 isStreaming={false} onSend={()=>window.sends++} onAbort={()=>window.aborts++}
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model with a longer name",provider:"fixture"}]}
 onModelChange={()=>window.modelChanges++} thinkingLevel={thinking} onThinkingLevelChange={next=>{window.thinking.push(next);setThinking(next)}}
 savedDefaultThinkingLevel="high" onSetDefaultThinkingLevel={next=>window.defaults.push(next)}
 onToolPresetChange={next=>{window.tools.push(next);setTools(next)}} toolPreset={tools}
 isCompacting={compacting} onCompact={()=>window.compacts++} onAbortCompaction={()=>{window.compactionStops++;setCompacting(false)}}
 automation={{autoCompactionEnabled:true,autoRetryEnabled:false,steeringMode:"all",followUpMode:"one-at-a-time"}}
 onSetAutomation={next=>window.automation.push(next)}
 />
 </main>
}
window.sends=0;window.aborts=0;window.modelChanges=0;window.compacts=0;window.compactionStops=0;window.thinking=[];window.tools=[];window.automation=[];window.defaults=[];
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
const wf=process.env.COMPOSER_MENU_KEYBOARD_WIDTH,tf=process.env.COMPOSER_MENU_KEYBOARD_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid composer disclosure width");
assert.ok(!tf||themes.includes(tf),"invalid composer disclosure theme");
const labels={
 en:{more:"More controls",reason:"Change reasoning level",tool:"Change tool preset",automation:"Session automation"},
 "zh-CN":{more:"更多控件",reason:"更改推理级别",tool:"更改工具预设",automation:"会话自动化"},
 "zh-TW":{more:"更多控制項",reason:"變更推理層級",tool:"更改工具預設",automation:"會話自動化"},
};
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
   await page.locator('[data-approval-state="ready"]').waitFor();
   const row=page.locator(".chat-composer-controls"),panel=row.locator(".composer-advanced-panel");
   const scrollSnapshot=()=>page.evaluate(()=>({page:scrollY,main:document.querySelector("main").scrollTop,root:document.scrollingElement.scrollTop}));
   const measure=menu=>menu.evaluate(el=>{const list=el.querySelector(".app-menu-list"),active=document.activeElement,rect=active.getBoundingClientRect(),viewport=list.getBoundingClientRect();return {active:active.textContent,activeRect:rect.toJSON(),viewport:viewport.toJSON(),scrollTop:list.scrollTop,scrollHeight:list.scrollHeight,clientHeight:list.clientHeight};});
   const visible=async (menu,outer)=>{
    const geometry=await measure(menu);assert.ok(geometry.activeRect.top>=geometry.viewport.top-1&&geometry.activeRect.bottom<=geometry.viewport.bottom+1,"focused option must be inside scrollport: "+JSON.stringify(geometry));
    assert.deepEqual(await scrollSnapshot(),outer,"menu keyboard must not scroll the surrounding conversation/composer");return geometry;
   };
   let constrained=0;
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const more=row.getByRole("button",{name:copy.more,exact:true});
    if(width<=390){await more.waitFor();if(await more.getAttribute("aria-expanded")==="false")await more.click();}
    const reason=panel.getByRole("button",{name:copy.reason,exact:true}),tool=panel.getByRole("button",{name:copy.tool,exact:true});
    for(const [control,selector,kind] of [[reason,".composer-run-menu","thinking"],[tool,".composer-tool-menu","tools"]]){
     await control.focus();await control.press("Enter");const menu=page.locator(selector);await menu.waitFor();
     const options=menu.getByRole("option");await page.waitForFunction(selector=>document.activeElement?.closest(selector)!==null,selector);
     const outer=await scrollSnapshot();const first=options.first(),last=options.last();
     const opened=await visible(menu,outer);if(opened.scrollHeight>opened.clientHeight)constrained++;
     await page.keyboard.press("End");assert.equal(await last.evaluate(el=>el===document.activeElement),true);await visible(menu,outer);
     await page.keyboard.press("ArrowDown");assert.equal(await first.evaluate(el=>el===document.activeElement),true);await visible(menu,outer);
     await page.keyboard.press("ArrowUp");assert.equal(await last.evaluate(el=>el===document.activeElement),true);await visible(menu,outer);
     // Existing save-default star is a distinct reachable button, not an option selection.
     if(kind==="thinking"){
      const star=last.locator("..").locator("button.app-default-star");await star.waitFor();
      await page.keyboard.press("ArrowRight");assert.equal(await star.evaluate(el=>el===document.activeElement),true);await visible(menu,outer);
      await page.keyboard.press("ArrowLeft");assert.equal(await last.evaluate(el=>el===document.activeElement),true);await visible(menu,outer);
      assert.equal(await page.evaluate(()=>window.defaults.length),0);
     }
     // Escape is a cancel: no selection and no abort/stop, nested focus returns.
     const before=await page.evaluate(kind=>window[kind].length,kind);
     await page.keyboard.press("Escape");await menu.waitFor({state:"detached"});assert.equal(await control.evaluate(el=>el===document.activeElement),true);
     assert.equal(await page.evaluate(kind=>window[kind].length,kind),before);
     await control.press("Enter");await menu.waitFor();await page.waitForFunction(selector=>document.activeElement?.closest(selector)!==null,selector);
     const outer2=await scrollSnapshot();
     await page.keyboard.press("End");if(await last.getAttribute("aria-selected")==="true")await page.keyboard.press("Home");
     await visible(menu,outer2);await page.keyboard.press("Enter");await menu.waitFor({state:"detached"});
     assert.equal(await page.evaluate(kind=>window[kind].length,kind),before+1,"one explicit Enter selects one genuine setting");
     assert.equal(await control.evaluate(el=>el===document.activeElement),true);
    }
    if(width<=390){await page.keyboard.press("Escape");await panel.waitFor({state:"hidden"});assert.equal(await more.evaluate(el=>el===document.activeElement),true);}
   }
   assert.ok(constrained>0,"fixture must exercise genuinely scrolling options");
   assert.equal(await textarea.inputValue(),"unsent draft");
   assert.deepEqual(await page.evaluate(()=>[window.sends,window.aborts,window.modelChanges,window.compacts,window.automation.length,window.defaults.length]),[0,0,0,0,0,0]);
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log(`PASS ${width}/${theme}: actual constrained menus ${constrained}, exact keyboard reveal, selection and draft retained, three locales`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
