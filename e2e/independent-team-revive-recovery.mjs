// Actual workbench/Needs You/Inspector, isolated projected snapshots and
// explicit POST receipts. No real team, worker, model or command execution.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { createJiti } from "jiti";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const { projectTeamWorkbench }=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-swimlane.ts");

const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {AgentTeamsView} from "./components/AgentTeams/AgentTeamsView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;return <AgentTeamsView teamName="red" onAbortLead={()=>window.__abort++}/>;}
window.__abort=0;
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents)}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css)}
 if(req.url!=="/"){res.statusCode=404;return res.end()}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root" style="height:100dvh;display:flex;overflow:hidden"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/independent-team-revive-recovery";
await mkdir(out,{recursive:true});
const copy={
 en:{inspect:"Inspect",revive:"Reset & revive",check:"Check status",unknown:"The action result could not be confirmed.",openTicket:"Open ticket"},
 "zh-CN":{inspect:"查看成员",revive:"重置熔断并复活",check:"检查状态",unknown:"无法确认操作结果。",openTicket:"打开工单"},
 "zh-TW":{inspect:"檢視成員",revive:"重置熔斷並復活",check:"檢查狀態",unknown:"無法確認操作結果，",openTicket:"開啟工單"},
};
function snapshot(seq,healthy=false,failure="Fixture failure",incarnation="first",leadSessionId="leader-session"){
 const when=Date.now()+seq;
 return projectTeamWorkbench({teamName:"red",generatedAt:new Date(when).toISOString(),team:{
  name:"red",description:"Fixture outcome",createdAt:when-60000,leadAgentId:"lead",leadSessionId,members:[
   {agentId:"lead",name:"Lead",cwd:"",joinedAt:when-60000},{agentId:"qa",name:"QA",cwd:"",joinedAt:when-60000}
  ]},plan:{incarnationId:incarnation},lifecycle:{QA:healthy
   ? {name:"QA",status:"running",sessionId:"observed-recovered",circuitBroken:false}
   : {name:"QA",status:"aborted",lastError:failure,circuitBroken:true,consecutiveFailures:3}},
  runtimeTickets:[{id:"task",subject:"Fixture task has a missing dependency",status:"open",createdBy:"Lead",createdAt:when-5000,updatedAt:when,dependsOn:["missing"],assignments:[]}]});
}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,390,320])for(const colorScheme of ["light","dark"]){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const writes=[],errors=[];
  let seq=0,healthy=false,failure="Fixture failure",incarnation="red",leadSessionId="leader-session",ack=false,getCount=0,hold=false,release;
  const held=new Promise(resolve=>{release=resolve;});
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base)return route.abort();
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(req.method()!=="GET"){
    writes.push({method:req.method(),path:url.pathname,body:req.postDataJSON()});
    if(req.method()==="POST"&&url.pathname==="/api/teams/red/members"){
     const sent=req.postDataJSON();
     if(hold)await held;
     // A forged identity echo is uncertain even though the receipt looks successful.
     return route.fulfill({status:200,json:{ok:true,team:"red",action:"revive",
      identity:ack?sent.identity:{...sent.identity,leadSessionId:"foreign-lead"},
      results:[{...sent.targets[0],status:"revived",sessionId:"revived-session"}]}});
    }
    return route.abort();
   }
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2}]}});
   if(url.pathname.endsWith("/workbench")){
    getCount++;
    return route.fulfill({json:snapshot(++seq,healthy,failure,incarnation,leadSessionId)});
   }
   return route.fulfill({status:503,json:{error:"Unavailable in fixture"}});
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const queue=page.getByTestId("agent-teams-needs-you");
   const issue=queue.locator('[data-attention-kind="circuit_broken"]');
   const inspect=()=>issue.getByRole("button",{name:copy.en.inspect,exact:true});
   const revive=()=>issue.getByRole("button",{name:copy.en.revive,exact:true});
   await revive().waitFor();
   // A directory slug in place of the true incarnation cannot authorize a write.
   assert.equal(await revive().getAttribute("aria-disabled"),"true");
   await issue.getByText("Team or member identity cannot be verified;",{exact:false}).waitFor();
   await revive().focus();await page.keyboard.press("Enter");
   assert.equal(writes.length,0);
   await inspect().focus();await page.keyboard.press("Enter");
   const legacyInspector=page.getByTestId("agent-teams-member-inspector");
   await legacyInspector.waitFor();
   const legacyRevive=legacyInspector.getByTestId("agent-teams-member-revive");
   assert.equal(await legacyRevive.getAttribute("aria-disabled"),"true");
   await legacyRevive.focus();await page.keyboard.press("Enter");
   assert.equal(writes.length,0);
   await page.keyboard.press("Escape");await legacyInspector.waitFor({state:"detached"});
   incarnation="first";
   await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] button[aria-disabled]')?.getAttribute("aria-disabled")==="false");
   await revive().focus();await page.keyboard.press("Enter");
   await issue.getByRole("alert").waitFor();
   assert.equal(await revive().getAttribute("aria-disabled"),"true");
   assert.equal(writes.length,1);
   const root=await issue.boundingBox();
   assert.ok(root.x>=0&&root.x+root.width<=width+1,JSON.stringify(root));
   // All three locales keep the real uncertainty and affordance for a GET.
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const action=issue.getByRole("button",{name:labels.check,exact:true});
    await action.waitFor();
    assert.ok((await issue.getByRole("alert").textContent()).startsWith(labels.unknown.slice(0,-1)));
    const rect=await action.boundingBox();
    assert.ok(rect.x>=0&&rect.x+rect.width<=width+1,JSON.stringify(rect));
    if(width<=390)assert.ok(rect.height>=44,JSON.stringify(rect));
    await action.scrollIntoViewIfNeeded();
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await revive().waitFor();
   await revive().focus();await page.keyboard.press("Enter");
   assert.equal(writes.length,1);
   // Inspect is read-only navigation, and the SECOND entry point shares the lock.
   await inspect().focus();await page.keyboard.press("Enter");
   const inspector=page.getByTestId("agent-teams-member-inspector");
   await inspector.waitFor();
   const inspectorRevive=inspector.getByTestId("agent-teams-member-revive");
   assert.equal(await inspectorRevive.getAttribute("aria-disabled"),"true");
   await inspectorRevive.focus();await page.keyboard.press("Enter");
   assert.equal(writes.length,1);
   await page.keyboard.press("Escape");
   await inspector.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.activeElement?.textContent==="Inspect");
   assert.equal(await page.getByTestId("agent-teams-communication-pane").count(),0);
   // A dangling ticket is independently inspectable and returns to its own action.
   const ticket=queue.getByRole("button",{name:"Open ticket",exact:true});
   await ticket.waitFor();
   {
    await ticket.focus();await page.keyboard.press("Enter");
    const detail=page.getByTestId("agent-teams-task-detail");
    await detail.waitFor();
    await page.keyboard.press("Escape");await detail.waitFor({state:"detached"});
    await page.waitForFunction(()=>document.activeElement?.textContent==="Open ticket");
   }
   const before=getCount;
   failure="Updated diagnostic, same stopped member";
   await issue.getByRole("button",{name:"Check status",exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] .agent-teams-needs-you-text')?.title==="Updated diagnostic, same stopped member");
   await issue.getByRole("alert").waitFor();
   assert.ok(getCount>before);
   assert.equal(await revive().getAttribute("aria-disabled"),"true");
   assert.equal(writes.length,1);
   // Replay must not present a current mutation receipt in a historical snapshot.
   await page.getByRole("button",{name:"Review history",exact:true}).click();
   await page.getByText("Replay is read-only.",{exact:false}).waitFor();
   assert.equal(await issue.getByRole("alert").count(),0);
   assert.equal(await revive().count(),0);
   await page.getByRole("button",{name:"Back to live",exact:true}).click();
   await issue.getByRole("alert").waitFor();
   assert.equal(await revive().getAttribute("aria-disabled"),"true");
   healthy=true;
   await issue.waitFor({state:"detached"});
   healthy=false;
   await revive().waitFor();
   assert.equal(await revive().getAttribute("aria-disabled"),"false");
   ack=true;
   await revive().focus();await page.keyboard.press("Enter");
   await issue.getByText("Revive acknowledged;",{exact:false}).waitFor();
   assert.equal(await revive().getAttribute("aria-disabled"),"true");
   await revive().focus();await page.keyboard.press("Enter");
   const firstBody={action:"revive",names:["QA"],resetCircuit:true,identity:{incarnationId:"first",leadSessionId:"leader-session"},
     targets:[{name:"QA",memberId:"qa",expectedSessionId:null}]};
   assert.deepEqual(writes,Array.from({length:2},()=>({method:"POST",path:"/api/teams/red/members",body:firstBody})));
   // Hold a receipt for an old scope while the live lead identity changes.
   // The new workbench must not display the old result, disable its action,
   // or receive a stale action-completion focus/refresh callback.
   incarnation="second";
   await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] button[aria-disabled]')?.getAttribute("aria-disabled")==="false");
   hold=true;
   await revive().focus();await page.keyboard.press("Enter");
   await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] button[aria-disabled]')?.getAttribute("aria-disabled")==="true");
   leadSessionId="leader-replaced";
   await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] button[aria-disabled]')?.getAttribute("aria-disabled")==="false");
   await inspect().focus();
   const mockResponse=page.waitForResponse(response=>response.url().endsWith("/api/teams/red/members")&&response.request().method()==="POST");
   release();
   await mockResponse;
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   assert.equal(await issue.getByRole("alert").count(),0);
   assert.equal(await issue.getByText("Revive acknowledged;",{exact:false}).count(),0);
   assert.equal(await revive().getAttribute("aria-disabled"),"false");
   assert.ok(await inspect().evaluate(el=>document.activeElement===el));
   assert.deepEqual(writes,[...Array.from({length:2},()=>({method:"POST",path:"/api/teams/red/members",body:firstBody})),
     {method:"POST",path:"/api/teams/red/members",body:{...firstBody,identity:{incarnationId:"second",leadSessionId:"leader-session"}}}]);
   assert.equal(await page.evaluate(()=>window.__abort),0);
   assert.deepEqual(errors,[]);
   console.log(`PASS: revive recovery ${width}px ${colorScheme}: three locales, shared lock, explicit readback/recovery, exact return focus and read-only replay; three explicit scoped fixture writes, no stale receipt`);
  }finally{release();await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
