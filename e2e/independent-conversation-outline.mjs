// Actual identity slot, outline and navigation rail, synthetic loaded history.
// The fixture scrolls real DOM anchors; no server history/model request.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const source=`
import React,{useRef,useState,useMemo} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SessionTitleStrip} from "./components/AgentTeams/SessionTitleStrip";
import {ConversationNavigator} from "./components/ConversationNavigator";
const session={id:"fixture-session",name:"Fixture conversation",firstMessage:"A retained chat"};
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [enabled,setEnabled]=useState(true),[width,setWidth]=useState(820),[count,setCount]=useState(100);
 window.setFixtureEnabled=setEnabled;window.setFixtureTextWidth=setWidth;window.setFixtureCount=setCount;
 const scrollRef=useRef(null),contentRef=useRef(null),outlineSlotRef=useRef(null);
 const turns=useMemo(()=>Array.from({length:count},(_,index)=>({index,question:index===77?"Needle in loaded history":"Question "+(index+1),answer:"An actual displayed fixture answer"})),[count]);
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0}}>
  <div style={{padding:12}}>
   <SessionTitleStrip session={session} scope="chat" outlineSlotRef={outlineSlotRef}/>
   <button data-testid="fixture-team" onClick={()=>window.teamOpened++}>Existing team workspace action</button>
  </div>
  <div style={{display:"flex",flex:1,minHeight:0,position:"relative"}}>
   <div ref={scrollRef} style={{flex:1,overflowY:"scroll",minWidth:0}} className="chat-scroll-container">
    <div ref={contentRef} style={{maxWidth:width,margin:"auto",padding:16}}>
      {turns.map(turn=><article key={turn.index} data-conversation-turn={turn.index} style={{height:160,marginBottom:28}}><h3>{turn.question}</h3><p>{turn.answer}</p></article>)}
    </div>
   </div>
   <ConversationNavigator turns={turns} scrollContainerRef={scrollRef} contentRef={contentRef} enabled={enabled}
    outlineSlotRef={outlineSlotRef} hasEarlier onSelect={index=>{window.selected.push(index);const anchor=contentRef.current.querySelector('[data-conversation-turn="'+index+'"]');scrollRef.current.scrollTop+=anchor.getBoundingClientRect().top-scrollRef.current.getBoundingClientRect().top-16;}}/>
  </div>
  <label>Fixture draft<textarea defaultValue="Draft is retained"/></label>
 </main>;
}
window.selected=[];window.teamOpened=0;
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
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
const wf=process.env.CONVERSATION_OUTLINE_WIDTH,tf=process.env.CONVERSATION_OUTLINE_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid conversation outline width");
assert.ok(!tf||themes.includes(tf),"invalid conversation outline theme");
const labels={en:{outline:"Conversation outline",rail:"Conversation navigation",next:"Next",previous:"Previous"}, "zh-CN":{outline:"对话提纲",rail:"对话定位",next:"下一页",previous:"上一页"}, "zh-TW":{outline:"對話大綱",rail:"對話定位",next:"下一頁",previous:"上一頁"}};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:760},hasTouch:width<=390,reducedMotion:"reduce",colorScheme:theme});
  const errors=[],writes=[];
  await pinLocale(page,"en");page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{const request=route.request();if(!request.url().startsWith(base))return route.abort();if(request.method()!=="GET"){writes.push(request.url());return route.abort()}return route.continue()});
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.classList.toggle("dark",theme==="dark");document.documentElement.dataset.theme=theme},theme);
   await page.locator("article").first().waitFor();
   // Desktop starts with a wide rail, then a user-wide reading column removes
   // its free gutter. All cases must obtain the same compact outline.
   if(width===1280){await page.getByRole("slider",{name:labels.en.rail}).waitFor();await page.evaluate(()=>window.setFixtureTextWidth(2000));}
   const identity=page.getByTestId("session-title-strip");
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const trigger=identity.getByRole("button",{name:copy.outline,exact:true});
    await trigger.waitFor();assert.equal(await page.getByRole("slider").count(),0);
    const rect=await trigger.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width+1);
    if(width<=390)assert.ok(rect.height>=44);
    await trigger.focus();await page.keyboard.press("Enter");
    const dialog=page.getByRole("dialog",{name:copy.outline}),filter=dialog.getByRole("searchbox");
    await dialog.waitFor();await page.waitForFunction(()=>document.activeElement?.classList.contains("conversation-outline-search"));
    assert.equal(await dialog.locator(".conversation-outline-row").count(),30);
    assert.ok((await dialog.locator(".conversation-outline-note").textContent()).includes("100"));
    const list=dialog.locator(".conversation-outline-list");
    const outerScroll=await page.locator(".chat-scroll-container").evaluate(el=>el.scrollTop);
    const firstVisible=async index=>{
      const target=dialog.locator(`[data-outline-turn="${index}"]`);await target.waitFor();
      const geometry=await list.evaluate((el,index)=>{const r=el.getBoundingClientRect(),f=el.querySelector('[data-outline-turn="'+index+'"]').getBoundingClientRect();return {scrollTop:el.scrollTop,list:r.toJSON(),first:f.toJSON()};},index);
      assert.ok(geometry.scrollTop<=1&&geometry.first.top>=geometry.list.top-1&&geometry.first.bottom<=geometry.list.bottom+1,"explicit paging must reveal first row of new page: "+JSON.stringify(geometry));
      assert.equal(await page.locator(".chat-scroll-container").evaluate(el=>el.scrollTop),outerScroll,"outline paging must not move the conversation");
    };
    await list.evaluate(el=>el.scrollTop=el.scrollHeight);
    const oldPosition=await list.evaluate(el=>el.scrollTop);assert.ok(oldPosition>0);
    // An ordinary append to loaded history preserves current reading position.
    await page.evaluate(()=>window.setFixtureCount(101));await page.waitForFunction(()=>document.querySelector(".conversation-outline-note").textContent.includes("101"));
    assert.equal(await list.evaluate(el=>el.scrollTop),oldPosition);
    await page.evaluate(()=>window.setFixtureCount(100));await page.waitForFunction(()=>document.querySelector(".conversation-outline-note").textContent.includes("100"));
    assert.equal(await list.evaluate(el=>el.scrollTop),oldPosition);
    const next=dialog.getByRole("button",{name:copy.next,exact:true}),previous=dialog.getByRole("button",{name:copy.previous,exact:true});
    await next.focus();await next.press("Enter");await firstVisible(30);assert.equal(await next.evaluate(el=>el===document.activeElement),true);
    await list.evaluate(el=>el.scrollTop=el.scrollHeight);await next.press("Enter");await firstVisible(60);
    await list.evaluate(el=>el.scrollTop=el.scrollHeight);await next.press("Enter");await firstVisible(90);
    assert.equal(await next.isDisabled(),true);assert.equal(await previous.evaluate(el=>el===document.activeElement),true,"last page retains usable keyboard navigation");
    await previous.press("Enter");await firstVisible(60);
    await list.evaluate(el=>el.scrollTop=el.scrollHeight);await previous.press("Enter");await firstVisible(30);
    await list.evaluate(el=>el.scrollTop=el.scrollHeight);await previous.press("Enter");await firstVisible(0);
    assert.equal(await previous.isDisabled(),true);assert.equal(await next.evaluate(el=>el===document.activeElement),true,"first page retains usable keyboard navigation");
    // Search with many matching rows, not just a one-row result (which would
    // clamp scrolling automatically even without an explicit transition).
    await list.evaluate(el=>el.scrollTop=el.scrollHeight);await filter.fill("Question");await firstVisible(0);
    assert.equal(await filter.evaluate(el=>el===document.activeElement),true);
    await list.evaluate(el=>el.scrollTop=el.scrollHeight);await filter.press("Escape");await firstVisible(0);
    assert.equal(await filter.inputValue(),"");
    await filter.fill("Needle");await dialog.locator("[data-outline-turn='77']").waitFor();
    assert.equal(await dialog.locator(".conversation-outline-row").count(),1);
    if(width<=390)assert.ok((await dialog.locator(".conversation-outline-row").boundingBox()).height>=44);
    await filter.press("Escape");assert.equal(await filter.inputValue(),"");
    await filter.press("Escape");await dialog.waitFor({state:"detached"});
    assert.equal(await trigger.evaluate(el=>el===document.activeElement),true);
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   const trigger=identity.getByRole("button",{name:labels.en.outline,exact:true});
   await trigger.click();
   const dialog=page.getByRole("dialog",{name:labels.en.outline}),filter=dialog.getByRole("searchbox");
   await filter.fill("Needle");
   const match=dialog.locator("[data-outline-turn='77']");await match.focus();await page.keyboard.press("Enter");
   await dialog.waitFor({state:"detached"});
   assert.deepEqual(await page.evaluate(()=>window.selected),[77]);
   assert.ok(await page.locator("[data-conversation-turn='77']").evaluate(el=>Math.abs(el.getBoundingClientRect().top-document.querySelector(".chat-scroll-container").getBoundingClientRect().top-16)<3));
   await page.getByTestId("fixture-team").click();assert.equal(await page.evaluate(()=>window.teamOpened),1);
   assert.equal(await page.getByRole("textbox",{name:"Fixture draft"}).inputValue(),"Draft is retained");
   // Resize restores the real rail and closes the compact modal, not a second
   // simultaneous navigator; no scroll/selection side effect.
   await trigger.click();await dialog.waitFor();
   await page.evaluate(()=>window.setFixtureTextWidth(820));
   await page.setViewportSize({width:1600,height:760});
   const rail=page.getByRole("slider",{name:labels.en.rail});await rail.waitFor();
   await dialog.waitFor({state:"detached"});
   assert.equal(await trigger.count(),0);
   assert.deepEqual(await page.evaluate(()=>window.selected),[77]);
   await rail.focus();await page.setViewportSize({width:320,height:760});await trigger.waitFor();
   await page.waitForFunction(()=>document.activeElement?.classList.contains("conversation-outline-trigger"));
   await page.evaluate(()=>window.setFixtureEnabled(false));await trigger.waitFor({state:"detached"});
   assert.equal(await rail.count(),0);
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log(`PASS: loaded conversation outline ${width}px ${theme}, three locales, keyboard, bounded paging/search, exact anchor, rail/modal resize, team and draft retained`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
