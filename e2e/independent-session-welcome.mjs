// Real welcome and composer components in the empty ChatWindow layout. The
// scope controls are fixture-only; no user workspace, network model or send.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const longProject="Design-system-workspace-with-an-extraordinarily-long-directory-name";
const fixturePath=`/fixture/projects/${longProject}`;
const hiddenChat="/fixture/private-chat-location";
const north="/fixture/north/workshop",south="/fixture/south/workshop";
const projectOptions=[fixturePath,north,south];
const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {NewSessionWelcome} from "./components/NewSessionWelcome";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){
 const [chat,setChat]=useState(true);
 const [project,setProject]=useState(${JSON.stringify(fixturePath)});
 const {setLocale}=useI18n();
 window.setFixtureLocale=setLocale;
 window.setFixtureScope=setChat;window.setFixtureProject=setProject;
 const cwd=chat?${JSON.stringify(hiddenChat)}:project;
 return <main className="chat-window chat-content relative flex h-full min-w-0 flex-col overflow-hidden chat-window--empty"
 style={{display:"flex",flexDirection:"column",height:"100dvh",minWidth:0,position:"relative"}}>
 <div style={{flex:"1 1 0",minHeight:0}}/>
 <div style={{flexShrink:0}}>
 <NewSessionWelcome cwd={cwd} isChat={chat} projectOptions={${JSON.stringify(projectOptions)}}/>
 <ChatInput draftKey={chat?"fixture-chat":"fixture-project"} chatOnly={chat}
  cwd={chat?undefined:cwd} isStreaming={false} model={{provider:"fixture",modelId:"fixture"}}
  modelList={[{id:"fixture",name:"Fixture model",provider:"fixture",input:["text","image"]}]}
  onSend={()=>window.__send++} onAbort={()=>window.__abort++}
  thinkingLevel="high" onThinkingLevelChange={()=>{}} onToolPresetChange={()=>{}} toolPreset="configured"/>
 </div>
 <div style={{flex:"1 1 0",minHeight:0}}/>
 </main>;
}
window.__send=0;window.__abort=0;createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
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
const out="test-results/independent-session-welcome";
await mkdir(out,{recursive:true});
const text={
 en:{chat:"Start with a question",project:"Start with an outcome",modeChat:"Conversation",modeProject:"Project session",send:"Send"},
 "zh-CN":{chat:"从一个问题开始",project:"从一个目标开始",modeChat:"对话",modeProject:"项目会话",send:"发送"},
 "zh-TW":{chat:"從一個問題開始",project:"從一個目標開始",modeChat:"對話",modeProject:"專案會話",send:"傳送"},
};
const widths=[1280,390,320],themes=["light","dark"];
const widthFilter=process.env.WELCOME_WIDTH,themeFilter=process.env.WELCOME_THEME;
assert.ok(!widthFilter||widths.includes(Number(widthFilter)),"invalid welcome width");
assert.ok(!themeFilter||themes.includes(themeFilter),"invalid welcome theme");
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!widthFilter||w===Number(widthFilter)))for(const colorScheme of themes.filter(t=>!themeFilter||t===themeFilter)){
  const height=width===1280?800:720;
  const page=await browser.newPage({viewport:{width,height},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
   const request=route.request();
   if(!request.url().startsWith(base))return route.abort();
   if(request.method()!=="GET"){writes.push(request.url());return route.abort()}
   return route.continue();
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const welcome=page.locator(".new-session-welcome");
   const textarea=page.locator(".chat-input-textarea");
   const mode=welcome.locator(".new-session-welcome-mode");
   const scope=welcome.locator(".new-session-welcome-context");
   const projectName=welcome.locator(".new-session-welcome-project");
   for(const [locale,copy] of Object.entries(text)){
    await page.evaluate(locale=>{window.setFixtureLocale(locale);window.setFixtureScope(true)},locale);
    await page.getByRole("heading",{name:copy.chat,exact:true}).waitFor();
    assert.equal(await mode.textContent(),copy.modeChat);
    assert.equal(await projectName.count(),0,"chat must never expose the hidden chat path");
    assert.equal(await welcome.locator(`[title*="${hiddenChat}"]`).count(),0);
    assert.ok(!(await welcome.textContent()).includes(hiddenChat));
    assert.equal(await welcome.locator("button").count(),0,"no inert placeholder or fake action");
    await page.evaluate(()=>window.setFixtureScope(false));
    await page.getByRole("heading",{name:copy.project,exact:true}).waitFor();
    await page.waitForFunction(()=>document.querySelector(".new-session-welcome")?.dataset.mode==="project");
    assert.equal(await mode.textContent(),copy.modeProject);
    assert.equal(await projectName.textContent(),longProject);
    assert.equal(await projectName.getAttribute("title"),fixturePath);
    const box=await scope.boundingBox(), heading=await welcome.locator("h1").boundingBox();
    assert.ok(box.x>=0&&box.x+box.width<=width&&heading.x>=0&&heading.x+heading.width<=width,JSON.stringify({box,heading}));
    const composer=await page.locator(".chat-composer").boundingBox();
    assert.ok(composer.x>=0&&composer.x+composer.width<=width,JSON.stringify(composer));
    assert.ok(Math.abs((heading.x+heading.width/2)-(composer.x+composer.width/2))<2,"welcome and composer share a center axis");
    if(width<=390)assert.ok(await projectName.evaluate(el=>el.scrollWidth>el.clientWidth),"long path should truncate before clipping other controls");
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}-project.png`});
   }
   // Identical basenames in separate projects must remain visibly distinct,
   // not rely on a hover-only tooltip to communicate the active project.
   for(const [path,label] of [[north,"north/workshop"],[south,"south/workshop"]]){
    await page.evaluate(path=>window.setFixtureProject(path),path);
    await page.waitForFunction(path=>document.querySelector(".new-session-welcome-project")?.title===path,path);
    assert.equal(await projectName.textContent(),label,"welcome identity must use the same disambiguated project label as the project picker");
    assert.equal(await projectName.getAttribute("title"),path,"label never changes the exact project path");
   }
   await page.evaluate(path=>window.setFixtureProject(path),fixturePath);
   await page.waitForFunction(path=>document.querySelector(".new-session-welcome-project")?.title===path,fixturePath);
   assert.equal(await projectName.textContent(),longProject);
   // Distinct provisional drafts still survive changing project/chat.
   await textarea.fill("project draft");
   await page.evaluate(()=>window.setFixtureScope(true));
   await page.waitForFunction(()=>document.querySelector(".chat-input-textarea")?.value==="");
   await textarea.fill("chat draft");
   await page.evaluate(()=>window.setFixtureScope(false));
   await page.waitForFunction(()=>document.querySelector(".chat-input-textarea")?.value==="project draft");
   await page.evaluate(()=>window.setFixtureScope(true));
   await page.waitForFunction(()=>document.querySelector(".chat-input-textarea")?.value==="chat draft");
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await page.getByRole("heading",{name:text.en.chat,exact:true}).waitFor();
   await page.screenshot({path:`${out}/${width}-${colorScheme}-chat.png`});
   // A keyboard/short-window height plus a tall restored draft used to leave
   // lower composer controls outside the hidden scrollport. Test actual
   // keyboard focus and browser scrolling without pressing Send.
   await page.setViewportSize({width,height:320});
   const tallDraft=Array.from({length:30},(_,i)=>`unsent line ${i}`).join("\n");
   await textarea.fill(tallDraft);
   const send=page.getByRole("button",{name:text.en.send,exact:true});
   await send.waitFor();
   assert.ok(await send.isEnabled());
   const region=page.locator(".chat-window--empty");
   assert.equal(await region.evaluate(el=>getComputedStyle(el).overflowY),"auto");
   // The bounded editor can now fit entirely within this short viewport.
   // Verify the tall draft's *actual* inner scrolling and focusable Send,
   // regardless of whether an outer scrollbar is necessary at 320px height.
   await page.waitForFunction(draft=>{
    const el=document.querySelector(".chat-input-textarea");
    const max=el&&parseFloat(getComputedStyle(el).maxHeight);
    return el?.value===draft&&Number.isFinite(max)&&el.clientHeight>=Math.min(max,180)-2&&el.scrollHeight>el.clientHeight;
   },tallDraft,{timeout:5000});
   assert.ok(await textarea.evaluate(el=>{el.scrollTop=el.scrollHeight;return el.scrollTop>0}),"long draft must remain internally scrollable");
   await send.focus();
   await page.waitForFunction(()=>{const e=document.activeElement,r=e?.getBoundingClientRect();return e?.classList.contains("composer-send-button")&&r.top>=0&&r.bottom<=innerHeight});
   // Exercise the outer scrollport separately where content legitimately
   // exceeds the remaining keyboard-height region, retaining the original
   // overflow and scroll-position assertions without forcing fake content.
   await page.setViewportSize({width,height:160});
   await page.waitForFunction(()=>innerHeight===160&&document.querySelector(".chat-window--empty")?.clientHeight===160,undefined,{timeout:5000});
   assert.equal(await textarea.inputValue(),tallDraft);
   assert.ok(await region.evaluate(el=>el.scrollHeight>el.clientHeight),"short empty session must have a usable scrollport");
   assert.ok(await region.evaluate(el=>{el.scrollTop=el.scrollHeight;return el.scrollTop>0}),"overflowed controls must be scrollable");
   // Give Send a real new focus transition: it was already focused at the
   // taller height, and focusing an already-active offscreen node need not
   // ask the browser to scroll it back into view.
   await textarea.focus();
   await region.evaluate(el=>el.scrollTop=0);
   await send.focus();
   await page.waitForFunction(()=>{const e=document.activeElement,r=e?.getBoundingClientRect();return e?.classList.contains("composer-send-button")&&r.top>=0&&r.bottom<=innerHeight});
   assert.ok(await send.evaluate(el=>el.matches(":focus-visible")||el===document.activeElement));
   await page.screenshot({path:`${out}/${width}-${colorScheme}-short.png`});
   assert.deepEqual(await page.evaluate(()=>[window.__send,window.__abort]),[0,0]);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS: welcome ${width}px ${colorScheme}: all three locales, scoped privacy, long project, composer axis, short-height keyboard access, draft isolation`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
