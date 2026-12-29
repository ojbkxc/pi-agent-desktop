// Actual ChatInput controller, local read-only fixture. Stress the editor
// with runtime notices, attachments, two distinct queues and a short viewport.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useState,useRef} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider} from "./hooks/useI18n";
import {ChatInput} from "./components/ChatInput";
function Fixture(){
 const ref=useRef(null),[streaming,setStreaming]=useState(true),[retry,setRetry]=useState(true),[branch,setBranch]=useState(true);
 const [compactError,setCompactError]=useState("Fixture compaction failure");
 const [remoteQueue,setRemoteQueue]=useState(true),[pending,setPending]=useState(Array.from({length:9},(_,i)=>({id:"fixture-"+i,message:"Pending message "+i})));
 window.changeError=()=>setCompactError("New synthetic runtime error");
 window.addText=()=>ref.current.addTextFiles([new File(["local attachment body"],"fixture-notes.txt",{type:"text/plain"})]);
 const mark=(name,value)=>window.__events.push([name,value]);
 return <I18nProvider><main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"hidden"}}>
   <div style={{flex:1,minHeight:0}}/>
   <ChatInput ref={ref} draftKey="fixture-support" chatOnly isStreaming={streaming}
     onAbort={()=>{mark("abort",true);setStreaming(false);}} onSend={message=>mark("send",message)}
     onFollowUp={()=>mark("followUp",true)} onSteer={()=>mark("steer",true)}
     queuedMessages={{steering:remoteQueue?["Acknowledged steering ".repeat(20),"Second steering"]:[],followUp:remoteQueue?["Acknowledged followup"]:[],pending}}
     onRecallQueue={()=>{mark("recall",true);setRemoteQueue(false);}}
     onQueuedMessageAction={async(id,action)=>{mark("outbox",id+":"+action);setPending(items=>items.filter(item=>item.id!==id));}}
     retryInfo={retry?{attempt:2,maxAttempts:4,errorMessage:"Fixture retry reason ".repeat(80)}:null}
     onAbortRetry={()=>{mark("retry",true);setRetry(false);}}
     branchSummaryPending={branch} onAbortBranchSummary={()=>{mark("branch",true);setBranch(false);}}
     compactNotice="Fixture informational result" compactError={compactError}
     thinkingLevel="high" onThinkingLevelChange={level=>mark("thinking",level)} onToolPresetChange={()=>{}} toolPreset="configured"
     model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture",input:["text","image"]}]}
     onModelChange={(provider,id)=>mark("model",provider+":"+id)}
   />
 </main></I18nProvider>
}
window.__events=[];
createRoot(document.getElementById("root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8"))))
  .map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
  if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
  if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
  if(req.url!=="/"){res.statusCode=404;res.setHeader("Content-Type","application/json");return res.end("{}");}
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/composer-support-shelf";
await mkdir(out,{recursive:true});
const labels={
  en:{details:"Draft details and status",retry:"Cancel retry",branch:"Stop",insert:"Insert as text"},
  "zh-CN":{details:"草稿详情与状态",retry:"取消重试",branch:"停止",insert:"改为正文"},
  "zh-TW":{details:"草稿詳情與狀態",retry:"取消重試",branch:"停止",insert:"改為正文"},
};
let browser,casesRun=0;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  for(const width of [1280,390])for(const theme of ["light","dark"])for(const locale of Object.keys(labels)){
    if(process.env.E2E_COMPOSER_CASE && process.env.E2E_COMPOSER_CASE!==`${width}-${theme}-${locale}`)continue;
    casesRun++;
    const label=labels[locale],page=await browser.newPage({viewport:{width,height:440},hasTouch:width===390,colorScheme:theme,reducedMotion:"reduce"});
    if(process.env.E2E_ACTION_TIMEOUT_MS)page.setDefaultTimeout(Number(process.env.E2E_ACTION_TIMEOUT_MS));
    const errors=[],writes=[];
    await pinLocale(page,locale);
    page.on("pageerror",error=>errors.push(error.message));
    await page.route("**/*",route=>{
      const request=route.request();
      if(!request.url().startsWith(base))return route.abort();
      if(request.method()!=="GET"){writes.push(request.url());return route.abort();}
      return route.continue();
    });
    try{
      await page.goto(base);
      await page.evaluate(theme=>{document.documentElement.classList.toggle("dark",theme==="dark");document.documentElement.dataset.theme=theme;},theme);
      const textarea=page.locator(".chat-input-textarea");
      await textarea.fill("draft line\n".repeat(60));
      await page.evaluate(()=>window.addText());
      const rail=page.getByRole("region",{name:label.details});
      const stop=page.locator('button[data-action="stop"]');
      await rail.waitFor();await stop.waitFor();
      const fileChip=page.locator(".composer-file-chip");
      await fileChip.waitFor();
      const rb=await rail.boundingBox(),sb=await stop.boundingBox(),ib=await textarea.boundingBox();
      assert.ok(rb.height<=120,JSON.stringify(rb));
      assert.ok(sb.x>=0&&sb.x+sb.width<=width&&sb.y>=0&&sb.y+sb.height<=440,JSON.stringify({rb,sb,ib}));
      assert.ok(ib.y>=0&&ib.y+ib.height<=440,JSON.stringify(ib));
      assert.ok(await rail.evaluate(el=>el.scrollHeight>el.clientHeight));
      await rail.focus();
      await page.keyboard.press("End");
      await page.waitForFunction(()=>document.querySelector(".composer-support-rail").scrollTop>0);
      await page.screenshot({path:`${out}/${width}-${theme}-${locale}-short.png`});
      await page.evaluate(()=>window.changeError());
      try{
        await page.waitForFunction(()=>document.querySelector(".composer-support-rail").scrollTop===0);
      }catch(error){
        console.error("changed-error scroll evidence",await rail.evaluate(el=>({top:el.scrollTop,height:el.clientHeight,content:el.scrollHeight,alert:el.querySelector('[role="alert"]')?.textContent})));
        await page.screenshot({path:`${out}/${width}-${theme}-${locale}-error-scroll.png`});
        throw error;
      }
      assert.equal(await rail.locator('[role="alert"]').first().textContent(),"New synthetic runtime error");
      await fileChip.getByRole("button",{name:"fixture-notes.txt",exact:true}).click();
      await page.locator(".composer-file-preview").waitFor();
      await fileChip.getByRole("button",{name:label.insert,exact:true}).click();
      assert.ok((await textarea.inputValue()).includes("local attachment body"));
      assert.equal(await fileChip.count(),0);
      const retry=rail.getByRole("button",{name:label.retry,exact:true});
      await retry.focus();
      // A deferred attachment-to-editor focus restoration must not steal
      // this later explicit action. Cover fast/slow browser scheduling.
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      assert.equal(await retry.evaluate(el=>document.activeElement===el),true,"later retry focus must survive attachment restoration");
      await page.keyboard.press("Enter");
      const branch=rail.getByRole("button",{name:label.branch,exact:true});
      await branch.focus();await page.keyboard.press("Enter");
      await rail.locator(".composer-queue-recall").click();
      assert.equal(await page.locator(".composer-delivered-queue").count(),0);
      const outbox=page.locator(".composer-outbox");
      await outbox.waitFor();
      await outbox.locator(".composer-outbox-row").first().locator(".composer-outbox-actions button").last().click();
      assert.equal(await outbox.locator(".composer-outbox-row").count(),8);
      await stop.click();
      assert.equal(await stop.count(),0);
      await textarea.fill("final synthetic draft");
      const before=await page.evaluate(()=>window.__events);
      await textarea.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true})));
      assert.deepEqual(await page.evaluate(()=>window.__events),before);
      await page.locator('button[data-action="send"]').click();
      assert.deepEqual(await page.evaluate(()=>window.__events),[["retry",true],["branch",true],["recall",true],["outbox","fixture-0:delete"],["abort",true],["send","final synthetic draft"]]);
      assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
      console.log(`PASS: composer support shelf ${width}px ${theme} ${locale}, short viewport, keyboard notices, attachment, distinct queues, stop/send/IME`);
    }finally{await page.close();}
  }
  assert.ok(casesRun>0,"E2E_COMPOSER_CASE did not select a case");
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
