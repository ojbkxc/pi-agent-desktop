// Actual team workbench, with read-only loopback snapshots. No live credentials,
// model calls, or persisted writes. The fixture deliberately interleaves
// medium-priority roster issues with urgent/long diagnostic evidence.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {createJiti} from "jiti";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";

const {projectTeamWorkbench}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-swimlane.ts");
const src=`
import React from "react";
import {createRoot} from "react-dom/client";
import {AgentTeamsView} from "./components/AgentTeams/AgentTeamsView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;return <AgentTeamsView teamName="red"/>;}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:src,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents)}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css)}
 if(req.url!=="/"){res.statusCode=404;return res.end()}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root" style="height:100dvh;display:flex;overflow:hidden"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base="http://127.0.0.1:"+server.address().port;
const when=1700000000000;
const diag="<not-html> fixture diagnostic\n"+"very-long-provider-detail-".repeat(40);
function snapshot(incarnationId,revision){
 const runtimeTickets=Array.from({length:12},(_,i)=>({id:"ticket-"+i,subject:"Ticket "+i,status:"open",dependsOn:["missing-"+i],assignments:[],createdBy:"Lead",createdAt:when,updatedAt:when}));
 return projectTeamWorkbench({teamName:"red",generatedAt:new Date(when+revision*1000).toISOString(),team:{
   name:"red",description:"Priority review fixture",createdAt:when,leadAgentId:"lead",leadSessionId:"lead-session",members:[
     {agentId:"lead",name:"Lead",cwd:"",joinedAt:when},
     {agentId:"dev",name:"Dev",cwd:"",joinedAt:when},
     {agentId:"qa",name:"QA",cwd:"",joinedAt:when}
   ]},plan:{incarnationId},lifecycle:{
      Dev:{name:"Dev",status:"aborted",sessionId:"dev-session",lastError:"Background interruption"},
      QA:{name:"QA",status:"aborted",sessionId:"qa-session",circuitBroken:true,consecutiveFailures:3,lastError:incarnationId==="first"?diag:"Replacement diagnostic"},
   },runtimeTickets});
}
const words={
 en:{priority:"High priority: 1 · Medium priority: 13",detail:"Recorded diagnostic",inspect:"Inspect",ticket:"Open ticket"},
 "zh-CN":{priority:"高优先级：1 · 中优先级：13",detail:"已记录的诊断",inspect:"查看成员",ticket:"打开工单"},
 "zh-TW":{priority:"高優先級：1 · 中優先級：13",detail:"已記錄的診斷",inspect:"查看成員",ticket:"開啟工單"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,390,320],themes=["light","dark"],wf=process.env.ATTENTION_WIDTH,tf=process.env.ATTENTION_THEME;
 assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
   let incarnation="first",rev=0;
   const page=await browser.newPage({viewport:{width,height:760},hasTouch:width<=390,colorScheme:theme,reducedMotion:"reduce"});
   await pinLocale(page,"en");
   const writes=[],external=[],errors=[];page.on("pageerror",e=>errors.push(e.message));
   await page.route("**/*",route=>{
     const req=route.request(),url=new URL(req.url());
     if(url.origin!==base){external.push(url.origin);return route.abort()}
     if(req.method()!=="GET"){writes.push(req.method()+" "+url.pathname);return route.abort()}
     if(!url.pathname.startsWith("/api/"))return route.continue();
     if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:3}]}});
     if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot(incarnation,++rev)});
     return route.fulfill({status:503,json:{}});
   });
   try{
    await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
    const queue=page.getByTestId("agent-teams-needs-you"),rows=queue.locator("[data-attention-kind]");
    await rows.first().waitFor();
    assert.equal(await rows.count(),14);
    assert.equal(await rows.first().getAttribute("data-attention-kind"),"circuit_broken","urgent circuit breaker must precede medium roster interruption");
    const list=queue.locator("ul"),high=rows.first(),detail=high.locator("details");
    await queue.getByText(words.en.priority,{exact:true}).waitFor();
    for(const [locale,text] of Object.entries(words)){
      await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
      await queue.getByText(text.priority,{exact:true}).waitFor();
      const summary=detail.locator("summary");
      assert.equal(await summary.textContent(),text.detail);
      if(width<=390)await summary.tap();else{await summary.focus();await summary.press("Enter")}
      assert.equal(await detail.evaluate(el=>el.open),true);
      assert.equal(await detail.locator(".agent-teams-needs-you-diagnostic").textContent(),diag);
      assert.equal(await detail.locator("not-html").count(),0);
      const sizes=await list.evaluate(el=>({height:el.clientHeight,total:el.scrollHeight,width:el.clientWidth,scrollWidth:el.scrollWidth,left:el.getBoundingClientRect().left,right:el.getBoundingClientRect().right}));
      assert.ok(sizes.height>0&&sizes.height<=Math.min(320,760*.45)&&sizes.total>sizes.height,JSON.stringify(sizes));
      assert.ok(sizes.scrollWidth<=sizes.width+1&&sizes.left>=0&&sizes.right<=width+1,JSON.stringify(sizes));
      await summary.focus();await summary.press("Enter");assert.equal(await detail.evaluate(el=>el.open),false);
    }
    // The last lower-priority entry remains keyboard-reachable despite bounded
    // scrolling; exact task selection and focus return reuse the real inspector.
    const last=rows.last().getByRole("button",{name:words.en.ticket,exact:true});
    await page.evaluate(()=>window.setFixtureLocale("en"));
    await last.focus();assert.equal(await last.evaluate(el=>el===document.activeElement),true);
    assert.ok(await list.evaluate(el=>el.scrollTop>0));
    const taskId=await rows.last().getAttribute("data-attention-ticket-id");
    await last.press("Enter");
    const task=page.getByTestId("agent-teams-task-detail");
    await task.waitFor();assert.equal(await task.getAttribute("data-task-id"),taskId);
    await page.keyboard.press("Escape");await task.waitFor({state:"detached"});
    assert.equal(await last.evaluate(el=>el===document.activeElement),true);
    const summary=detail.locator("summary");
    await summary.focus();await summary.press("Enter");assert.equal(await detail.evaluate(el=>el.open),true);
    incarnation="second";
    await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] .agent-teams-needs-you-text')?.title==="Replacement diagnostic");
    assert.equal(await detail.evaluate(el=>el.open),false,"new incarnation cannot retain old expanded evidence");
    assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
    console.log(`${width}/${theme}: actual severity order, all 14 entries, localized diagnostics, bounded scroll, exact task + focus, incarnation reset, zero writes`);
   }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
