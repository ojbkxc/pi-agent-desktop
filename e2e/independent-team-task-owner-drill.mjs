// Real workbench task-owner drill navigation using isolated projected snapshots.
// All non-GET routes are denied; no real team, user session or model access.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { createJiti } from "jiti";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const {projectTeamWorkbench}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-swimlane.ts");
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {AgentTeamsView} from "./components/AgentTeams/AgentTeamsView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 return <AgentTeamsView teamName="red" onAbortLead={()=>window.__escaped++}/>;
}
window.__escaped=0;
window.addEventListener("keydown",event=>{if(event.key==="Escape"&&!event.defaultPrevented)window.__escaped++;});
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root" style="height:100dvh;display:flex;overflow:hidden"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/independent-team-task-owner-drill";
await mkdir(out,{recursive:true});
function snapshot(seq,incarnation,assignee){
 const when=Date.now()+seq*1000;
 const projected=projectTeamWorkbench({teamName:"red",generatedAt:new Date(when).toISOString(),team:{
  name:"red",description:`Fixture workspace ${incarnation}`,createdAt:when-60000,leadAgentId:"lead",leadSessionId:"lead-session",members:[
   {agentId:"lead",name:"Lead",cwd:"",joinedAt:when-60000},{agentId:"qa",name:"QA",cwd:"",joinedAt:when-60000},
  ]},plan:{incarnationId:incarnation},lifecycle:{QA:{name:"QA",status:"running",sessionId:`qa-${incarnation}`}},
  runtimeTickets:[
   {id:"task",subject:`Fixture task ${incarnation}`,description:`Review detail ${incarnation}. `.repeat(350),status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[{id:"assignment",assignee,status:"running",createdAt:when,updatedAt:when}]},
   {id:"next",subject:"Dependent task",description:"Another task",status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,dependsOn:["task"],assignments:[]}
  ]});
 return {...projected,messages:[{id:"linked",from:"QA",to:"Lead",recipients:["Lead"],kind:"direct",taskId:"task",text:"Retained task report",timestamp:new Date(when).toISOString()}]};
}
const labels={
 en:{back:"Back to task",detail:"Task",close:"Close"},
 "zh-CN":{back:"返回任务",detail:"任务详情",close:"关闭"},
 "zh-TW":{back:"返回任務",detail:"任務詳情",close:"關閉"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,384,320])for(const colorScheme of ["light","dark"]){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const writes=[],errors=[],external=[];let seq=0,incarnation="first",assignee="QA";
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(req.method()+" "+url.pathname);return route.abort();}
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot(++seq,incarnation,assignee)});
   return route.fulfill({status:503,json:{error:"Unavailable in fixture"}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const communicationTrigger=width<=640?"agent-teams-workspace-communication":"agent-teams-communication-rail";
   const rail=page.getByTestId(communicationTrigger),pane=page.getByTestId("agent-teams-communication-pane");
   const card=page.locator('[data-ticket-id="task"][role="button"]'),detail=page.getByTestId("agent-teams-task-detail");
   const owner=detail.locator('[data-task-owner-id="qa"]'),body=detail.locator("[data-task-detail-body]");
   const inspector=page.getByTestId("agent-teams-member-inspector");
   const activate=async locator=>{await locator.scrollIntoViewIfNeeded();await locator.focus();await page.keyboard.press("Enter");};
   const focusOwner=async()=>{await owner.scrollIntoViewIfNeeded();await owner.focus();};
   const currentFocus=locator=>locator.evaluate(el=>el===document.activeElement);
   await rail.waitFor();await card.waitFor();await activate(card);await detail.waitFor();
   assert.equal(await detail.getAttribute("data-task-id"),"task");
   await focusOwner();
   const scroll=await body.evaluate(el=>el.scrollTop);
   assert.ok(scroll>100,"fixture actually scrolls to owner in long task detail");
   await owner.evaluate(el=>{el.dataset.fixtureOwner="true";});
   await page.keyboard.press("Enter");await inspector.waitFor();
   assert.equal(await inspector.getAttribute("data-member-id"),"qa");
   // Old implementation unmounts the task and creates an unrelated
   // communication return. The new drawer is retained but completely inert.
   assert.equal(await detail.count(),1,"task drawer must remain retained while drilling into its owner");
   assert.deepEqual(await detail.evaluate(el=>({hidden:el.hidden,inert:el.inert,display:getComputedStyle(el).display})),{hidden:true,inert:true,display:"none"});
   await owner.evaluate(el=>el.focus());assert.equal(await currentFocus(owner),false);
   assert.equal(await pane.count(),0,"board-origin owner drill does not open unrelated communication");
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const back=inspector.getByRole("button",{name:`← ${copy.back}`,exact:true});
    await back.waitFor();
    if(width<=384){const box=await back.boundingBox();assert.ok(box.height>=44);}
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}-owner.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   const back=inspector.getByRole("button",{name:"← Back to task",exact:true});
   await back.focus();await page.keyboard.press("Enter");
   await inspector.waitFor({state:"detached"});await detail.waitFor();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("data-fixture-owner")==="true");
   assert.equal(await detail.getAttribute("data-task-id"),"task");
   assert.ok(Math.abs(await body.evaluate(el=>el.scrollTop)-scroll)<=2,"exact original task scroll restored");
   if(width<=384){const box=await owner.boundingBox();assert.ok(box.height>=44&&box.width>=44);}
   await page.keyboard.press("Escape");await detail.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-ticket-id="task"][role="button"]'));
   assert.equal(await pane.count(),0);assert.equal(await currentFocus(card),true);
   // Open from communication and retain that exact task link as original
   // return target. A changed owner during the drill must not receive old focus.
   await activate(rail);await pane.waitFor();
   const messageTask=pane.getByRole("button",{name:"Inspect task task",exact:true});
   await messageTask.evaluate(el=>{el.dataset.fixtureMessageTrigger="true";});
   await activate(messageTask);await detail.waitFor();await focusOwner();await page.keyboard.press("Enter");await inspector.waitFor();
   assert.equal(await pane.isVisible(),false);
   assignee="Lead";
   await detail.locator('[data-task-owner-id="lead"]').waitFor({state:"attached"});
   await inspector.getByRole("button",{name:"← Back to task",exact:true}).focus();await page.keyboard.press("Escape");
   await detail.waitFor();await inspector.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-testid="agent-teams-task-detail"]'));
   assert.equal(await detail.locator('[data-task-owner-id="lead"]').evaluate(el=>el===document.activeElement),false);
   assert.equal(await pane.isVisible(),true);
   await detail.getByRole("button",{name:labels.en.close,exact:true}).focus();await page.keyboard.press("Enter");
   await detail.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.activeElement?.getAttribute("data-fixture-message-trigger")==="true");
   // In replay, task→member inspection is still strictly read only.
   await pane.getByRole("button",{name:"Close communication feed"}).click();await pane.waitFor({state:"detached"});
   const review=page.getByRole("button",{name:"Review history",exact:true});
   await review.click();await page.getByText("Historical snapshot",{exact:true}).waitFor();
   await activate(card);await detail.waitFor();
   const lead=detail.locator('[data-task-owner-id="lead"]');
   await activate(lead);await inspector.waitFor();
   assert.equal(await inspector.getByTestId("agent-teams-member-composer").count(),0);
   await inspector.getByRole("button",{name:"← Back to task",exact:true}).focus();await page.keyboard.press("Escape");
   await detail.waitFor();await inspector.waitFor({state:"detached"});
   await page.keyboard.press("Escape");await detail.waitFor({state:"detached"});
   await page.getByRole("button",{name:"Back to live",exact:true}).click();
   await page.getByText("Current snapshot",{exact:true}).waitFor();
   // Same IDs, different incarnation while the old task is suspended.
   await activate(card);await detail.waitFor();await activate(lead);await inspector.waitFor();
   await inspector.getByRole("button",{name:"← Back to task",exact:true}).focus();
   incarnation="second";assignee="QA";
   await page.getByText("Fixture workspace second",{exact:true}).waitFor();
   await inspector.waitFor({state:"detached"});await detail.waitFor({state:"detached"});
   await rail.waitFor();
   assert.equal(await currentFocus(card),false,"old suspended task cannot restore focus into same-id card of new incarnation");
   await activate(card);await detail.waitFor();
   await detail.getByRole("heading",{name:"Fixture task second",exact:true}).waitFor();
   assert.equal(await owner.getAttribute("data-fixture-owner"),null);
   await detail.getByRole("button",{name:"Close",exact:true}).click();await detail.waitFor({state:"detached"});
   assert.equal(await pane.count(),0);
   assert.equal(await page.evaluate(()=>window.__escaped),0);
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: retained task-owner back + exact scroll, board/message opener, changed owner fallback, replay, new incarnation, three locales, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
