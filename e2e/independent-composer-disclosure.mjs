// Actual ChatInput, its model/team/approval/advanced controls and existing
// callbacks against local synthetic state. No model, command or permission write.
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
 onToolPresetChange={next=>{window.tools.push(next);setTools(next)}} toolPreset={tools}
 isCompacting={compacting} onCompact={()=>window.compacts++} onAbortCompaction={()=>{window.compactionStops++;setCompacting(false)}}
 automation={{autoCompactionEnabled:true,autoRetryEnabled:false,steeringMode:"all",followUpMode:"one-at-a-time"}}
 onSetAutomation={next=>window.automation.push(next)}
 />
 </main>
}
window.sends=0;window.aborts=0;window.modelChanges=0;window.compacts=0;window.compactionStops=0;window.thinking=[];window.tools=[];window.automation=[];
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
const wf=process.env.COMPOSER_DISCLOSURE_WIDTH,tf=process.env.COMPOSER_DISCLOSURE_THEME;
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
  const page=await browser.newPage({viewport:{width,height:760},hasTouch:width<=390,reducedMotion:"reduce",colorScheme:theme});
  const errors=[],writes=[];await pinLocale(page,"en");page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    const r=route.request(),url=new URL(r.url());if(url.origin!==base)return route.abort();
    if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
    if(url.pathname==="/api/tool-approval")return route.fulfill({json:{mode:"dangerous",modes:["off","dangerous","all"],local:false}});
    if(url.pathname==="/api/lean-mode")return route.fulfill({json:{enabled:false}});
    return route.continue();
  });
  const bounded=async locator=>{
    const box=await locator.boundingBox();const viewport=page.viewportSize();
    assert.ok(box.x>=-1&&box.x+box.width<=viewport.width+1&&box.y>=-1&&box.y+box.height<=viewport.height+1,JSON.stringify(box));
    return box;
  };
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
   const textarea=page.locator(".chat-input-textarea");await textarea.fill("unsent draft");
   await page.locator('[data-approval-state="ready"]').waitFor();
   const primary=page.locator(".composer-context-controls"),stop=primary.locator(".composer-active-compaction-stop");
   const row=page.locator(".chat-composer-controls"),panel=row.locator(".composer-advanced-panel");
   await stop.waitFor();assert.equal(await stop.count(),1);
   // Desktop retains inline controls; exercise the very same composer in a
   // narrow split/phone without creating a second model/team control set.
   if(width===1280){await panel.waitFor();assert.equal(await row.locator(".composer-advanced-trigger").count(),0);await page.setViewportSize({width:320,height:760});}
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const trigger=row.getByRole("button",{name:copy.more,exact:true});
    const reason=panel.getByRole("button",{name:copy.reason,exact:true});
    await trigger.waitFor();
    assert.ok((await bounded(trigger)).height>=44);
    assert.equal(await panel.isVisible(),false);
    await trigger.focus();await page.keyboard.press("Enter");
    await panel.waitFor();
    assert.equal(await trigger.getAttribute("aria-expanded"),"true");
    assert.equal(await trigger.evaluate(el=>el===document.activeElement),true);
    const [p,a]=await Promise.all([primary.boundingBox(),bounded(panel)]);
    assert.ok(a.y>=p.y+p.height-1,"advanced controls must not cover the primary model/team/approval row");
    // Primary actions should have the same genuine touch target sizing as
    // the existing More/approval controls; nested popover rows are separate.
    for(const selector of [".composer-goal-button","[data-agent-team-toggle]",".model-selector > button",".chat-project-context",".approval-mode-indicator > button",".composer-active-compaction-stop"]){
      const control=primary.locator(selector);
      const box=await bounded(control);assert.ok(box.height>=44&&box.width>=44,JSON.stringify({selector,box}));
    }
    const model=primary.locator(".model-selector > button");
    await model.locator("[data-model-selector-chevron]").waitFor();
    assert.equal(await model.evaluate(el=>getComputedStyle(el).textAlign),"start");
    assert.ok(await model.evaluate(el=>getComputedStyle(el).borderTopWidth!=="0px"),"mobile model picker has an actual visible boundary");
    for(const selector of [".model-selector","[data-agent-team-toggle]",".approval-mode-indicator",".composer-active-compaction-stop"]){
      const control=primary.locator(selector);await control.waitFor();await bounded(control);
    }
    assert.ok((await bounded(reason)).height>=44);
    await page.keyboard.press("Tab");assert.equal(await reason.evaluate(el=>el===document.activeElement),true);
    await reason.press("Enter");const menu=page.locator(".composer-run-menu");await menu.waitFor();await bounded(menu);
    await page.keyboard.press("Escape");await menu.waitFor({state:"detached"});
    assert.equal(await trigger.getAttribute("aria-expanded"),"true","nested Escape closes only nested menu");
    await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-haspopup")==="listbox");
    await page.keyboard.press("Escape");await panel.waitFor({state:"hidden"});
    assert.equal(await trigger.evaluate(el=>el===document.activeElement),true);
    assert.equal(await page.evaluate(()=>window.aborts),0);
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   const trigger=row.getByRole("button",{name:labels.en.more,exact:true});await trigger.click();
   const reason=panel.getByRole("button",{name:labels.en.reason,exact:true});
   await reason.click();const reasoning=page.locator(".composer-run-menu");await reasoning.waitFor();
   await reasoning.getByRole("option").first().click();await reasoning.waitFor({state:"detached"});
   assert.equal((await page.evaluate(()=>window.thinking)).length,1);
   const tool=panel.getByRole("button",{name:labels.en.tool,exact:true});
   await tool.click();const toolMenu=page.locator(".composer-tool-menu");await toolMenu.waitFor();await bounded(toolMenu);
   await toolMenu.getByRole("option").nth(1).click();await toolMenu.waitFor({state:"detached"});
   assert.equal((await page.evaluate(()=>window.tools)).length,1);
   const gear=panel.getByRole("button",{name:labels.en.automation,exact:true});await gear.click();
   const automationMenu=gear.locator("..").locator(".app-menu");await automationMenu.waitFor();await bounded(automationMenu);
   await automationMenu.getByRole("checkbox").first().focus();await page.keyboard.press("Escape");
   await automationMenu.waitFor({state:"detached"});assert.equal(await trigger.getAttribute("aria-expanded"),"true");
   assert.equal(await gear.evaluate(el=>el===document.activeElement),true);
   await page.keyboard.press("Escape");await panel.waitFor({state:"hidden"});
   await stop.click();await stop.waitFor({state:"detached"});assert.equal(await page.evaluate(()=>window.compactionStops),1);
   assert.equal(await textarea.inputValue(),"unsent draft");
   const compact=primary.locator(".composer-manual-compaction");await compact.waitFor();await bounded(compact);await compact.click();
   assert.deepEqual(await page.evaluate(()=>[window.sends,window.aborts,window.modelChanges,window.compacts,window.automation.length]),[0,0,0,1,0]);
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log(`PASS: composer disclosure ${width}px ${theme}, three locales, real reasoning/tool actions, active compaction, nested Escape, primary controls and draft retained`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
