// Actual ChatWindow + useAgentSession. All requests terminate in a synthetic
// loopback fixture: no real session, model, provider, or file access.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const fixtureSession={id:"fixture-session",cwd:"/fixture/project",path:"",name:"Fixture saved session",workspaceKind:"project",firstMessage:"Fixture history",created:"2026-01-01T00:00:00Z",modified:"2026-01-01T00:00:00Z",messageCount:1};
const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ChatWindow} from "./components/ChatWindow";
function Fixture(){
 const [scope,setScope]=useState("chat");
 const {setLocale}=useI18n();window.setScope=setScope;window.setLocale=setLocale;
 const session=${JSON.stringify(fixtureSession)};
 return <main style={{height:"100dvh",width:"100%",minWidth:0}}>
 <ChatWindow session={scope==="saved"?session:scope==="history"?{...session,id:"fixture-history"}:scope==="missing"?{...session,id:"fixture-missing"}:null}
  workspaceKind={scope==="chat"?"chat":"project"}
  newSessionCwd={scope==="saved"||scope==="missing"||scope==="history"?null:scope==="chat"?"/fixture/private-chat":"/fixture/project"}
  newSessionDraftKey={scope==="saved"||scope==="missing"||scope==="history"?null:"draft-"+scope} soundEnabled={false}/>
 </main>
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"',"process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV":'"1"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n")+"\n/* The production Tailwind layout utilities (no Next build in this fixture). */\n.chat-window {position:relative;display:flex;flex-direction:column;height:100%;min-width:0;overflow:hidden;}.chat-window > .relative.flex.min-h-0.min-w-0.flex-1 {display:flex;flex:1 1 0%;min-height:0;min-width:0;overflow:hidden;}.chat-scroll-container {flex:1 1 0%;min-height:0;overflow-x:hidden;overflow-y:scroll;}.chat-window > .absolute {position:absolute;}.chat-composer-overlay {left:0;right:0;bottom:0;}";
const json=(res,data,status=200)=>{res.writeHead(status,{"Content-Type":"application/json"});res.end(JSON.stringify(data))};
const writes=[],reads=[],leases=[],historyRequests=[];
const historyContext=(first,last,hasMore)=>({messages:Array.from({length:last-first+1},(_,i)=>({role:"user",content:[{type:"text",text:"Fixture historical user message "+(first+i)+" with enough content to exercise scrolling. ".repeat(8)}],timestamp:i+1})),entryIds:Array.from({length:last-first+1},(_,i)=>"e"+(first+i)),oldestEntryId:"e"+first,hasMore,thinkingLevel:"off",model:null});
const server=createServer(async(req,res)=>{
 const path=new URL(req.url,"http://localhost").pathname;
 if(req.method!=="GET"){
   let body="";for await(const part of req)body+=part;
   if(req.method==="POST"&&["/api/agent/fixture-session/lease","/api/agent/fixture-missing/lease","/api/agent/fixture-history/lease"].includes(path)&&!body){leases.push(path);return json(res,{success:true,running:false,awaitingInput:false,subagentsActive:false})}
   writes.push({path,method:req.method,body:JSON.parse(body||"null")});
   if(path==="/api/agent/fixture-session"&&req.method==="POST"&&writes.at(-1).body?.type==="compact")return json(res,{success:true,data:{tokensBefore:1000,estimatedTokensAfter:500}});
   return json(res,{error:"Fixture denied unexpected write"},403);
 }
 if(path==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents)}
 if(path==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css)}
 if(path==="/")return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
 reads.push(path);
 if(path==="/api/models")return json(res,{models:{},modelList:[]});
 if(path==="/api/sessions/fixture-session")return json(res,{sessionId:"fixture-session",filePath:"",totalActiveMs:0,tree:[],leafId:null,context:{messages:[],entryIds:[],oldestEntryId:null,hasMore:false,thinkingLevel:"off",model:null}});
 if(path==="/api/sessions/fixture-session/state"||path==="/api/agent/fixture-session")return json(res,{running:false,state:{contextUsage:null,isCompacting:false}});
 if(path==="/api/sessions/fixture-missing")return json(res,{},404);
 if(path==="/api/sessions/fixture-history")return json(res,{sessionId:"fixture-history",filePath:"",totalActiveMs:0,tree:[],leafId:"e149",context:historyContext(100,149,true)});
 if(path==="/api/sessions/fixture-history/state"||path==="/api/agent/fixture-history")return json(res,{running:false,state:{contextUsage:null,isCompacting:false}});
 if(path==="/api/sessions/fixture-history/context"){
   const before=new URL(req.url,"http://localhost").searchParams.get("before");historyRequests.push(before);
   // A deliberately overlapping stale page, including e100 already on screen.
   // This must merge without duplicating identities, regardless of retry timing.
   if(before==="e100")return json(res,{context:historyContext(50,100,false)});
   return json(res,{error:"Unexpected history cursor"},409);
 }
 return json(res,{},404);
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const widths=[1280,390,320],themes=["light","dark"];
const widthFilter=process.env.COMPACTION_WIDTH,themeFilter=process.env.COMPACTION_THEME;
assert.ok(!widthFilter||widths.includes(Number(widthFilter)),"invalid compaction viewport");
assert.ok(!themeFilter||themes.includes(themeFilter),"invalid compaction theme");
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!widthFilter||w===Number(widthFilter)))for(const theme of themes.filter(t=>!themeFilter||t===themeFilter)){
  const page=await browser.newPage({viewport:{width,height:720},hasTouch:width<=390,colorScheme:theme,reducedMotion:"reduce"});
  const errors=[];writes.length=0;reads.length=0;leases.length=0;historyRequests.length=0;page.on("pageerror",e=>errors.push(e.message));
  await pinLocale(page,"en");
  await page.route("**/*",r=>r.request().url().startsWith(base)?r.continue():r.abort());
  try{
   await page.goto(base);await page.locator(".new-session-welcome[data-mode=chat]").waitFor();
   const compact=page.locator(".composer-manual-compaction");
   assert.equal(await compact.count(),0,"a provisional new chat must not offer a no-op Compact action");
   await page.evaluate(()=>window.setScope("project"));await page.locator(".new-session-welcome[data-mode=project]").waitFor();
   assert.equal(await compact.count(),0,"a provisional project draft must not offer Compact");
   const textarea=page.locator(".chat-input-textarea");await textarea.fill("unsent project draft");
   await page.evaluate(()=>window.setScope("saved"));await compact.waitFor({timeout:12000});
   assert.ok(reads.includes("/api/sessions/fixture-session"));
   assert.equal(await compact.isEnabled(),true);
   // Only the real current-session command is accepted by this synthetic server.
   const receipt=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/agent/fixture-session"&&r.request().method()==="POST"&&r.status()===200);
   await compact.focus();await page.keyboard.press("Enter");await receipt;
   await page.waitForFunction(()=>!!document.querySelector(".composer-manual-compaction"));
   await page.waitForFunction(()=>!document.querySelector(".composer-active-compaction-stop"));
   assert.deepEqual(writes,[{path:"/api/agent/fixture-session",method:"POST",body:{type:"compact"}}]);
   const missing=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/sessions/fixture-missing"&&r.status()===404);
   await page.evaluate(()=>window.setScope("missing"));await missing;
   await page.waitForFunction(()=>document.querySelector(".chat-window")&&!document.querySelector(".composer-manual-compaction"));
   await page.evaluate(()=>window.setScope("project"));await page.locator(".new-session-welcome[data-mode=project]").waitFor();
   assert.equal(await compact.count(),0);assert.equal(await textarea.inputValue(),"unsent project draft");
   await page.evaluate(()=>window.setScope("history"));
   const last=page.locator('[data-entry-id="e149"]:not([data-message-role])');await last.waitFor();
   const first=page.locator('[data-entry-id="e100"]:not([data-message-role])');await first.waitFor();
   assert.ok(await page.locator(".chat-scroll-container").evaluate(el=>el.scrollHeight>el.clientHeight),"history fixture has a genuine scrolling viewport");
   if(!historyRequests.length){
    const older=page.waitForResponse(r=>new URL(r.url()).pathname==="/api/sessions/fixture-history/context");
    await page.getByText("Scroll up to load earlier messages",{exact:true}).evaluate(el=>el.scrollIntoView({block:"start",behavior:"instant"}));await older;
   }
   await page.locator('[data-entry-id="e50"]:not([data-message-role])').waitFor({state:"attached"});
   assert.equal(await first.count(),1,"an overlapping history page must never duplicate the same persisted entry identity");
   assert.equal(await last.count(),1);
   assert.deepEqual(historyRequests,["e100"]);
   assert.deepEqual(errors,[]);assert.equal(writes.length,1);assert.ok(leases.every(path=>path.endsWith("/lease")));
   console.log(`PASS: compaction scope ${width}px ${theme}; drafts have no inert action, one scoped synthetic compact, missing session hidden, draft retained, overlapping history identity once`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
