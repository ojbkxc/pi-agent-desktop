// Real workbench dock navigation using isolated projected snapshots.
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
const out="test-results/independent-team-dock-context";
await mkdir(out,{recursive:true});
function snapshot(seq,incarnation){
 const when=Date.now()+seq*1000;
 const projected=projectTeamWorkbench({teamName:"red",generatedAt:new Date(when).toISOString(),team:{
  name:"red",description:`Fixture workspace ${incarnation}`,createdAt:when-60000,leadAgentId:"lead",leadSessionId:"lead-session",members:[
   {agentId:"lead",name:"Lead",cwd:"",joinedAt:when-60000},
   {agentId:"qa",name:"QA",cwd:"",joinedAt:when-60000},
  ]},plan:{incarnationId:incarnation},lifecycle:{QA:{name:"QA",status:"running",sessionId:`qa-${incarnation}`}},
  runtimeTickets:[{id:"task",subject:"Fixture task",status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[]}]});
 return {...projected,messages:[
  {id:"linked",from:"QA",to:"Lead",recipients:["Lead"],kind:"direct",taskId:"task",text:`Report for ${incarnation}. `.repeat(100),timestamp:new Date(when).toISOString()},
  {id:"other",from:"Lead",to:"QA",recipients:["QA"],kind:"direct",text:"Unrelated update",timestamp:new Date(when).toISOString()},
 ]};
}
const labels={
 en:{open:"Open communication feed",close:"Close communication feed",inspector:"Member details",filter:"Filter communication by task",collapse:"Show less"},
 "zh-CN":{open:"展开通信流",close:"收起通信流",inspector:"成员详情",filter:"按任务筛选通信",collapse:"收起"},
 "zh-TW":{open:"展開通訊流",close:"收合通訊流",inspector:"成員詳情",filter:"依任務篩選通訊",collapse:"收合"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,384,320])for(const colorScheme of ["light","dark"]){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const writes=[],errors=[],external=[];let seq=0,incarnation="first";
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(req.method()+" "+url.pathname);return route.abort();}
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot(++seq,incarnation)});
   return route.fulfill({status:503,json:{error:"Unavailable in fixture"}});
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const communicationTrigger=width<=640?"agent-teams-workspace-communication":"agent-teams-communication-rail";
   const rail=page.getByTestId(communicationTrigger),pane=page.getByTestId("agent-teams-communication-pane");
   const feed=pane.getByTestId("agent-teams-communication"),inspector=page.getByTestId("agent-teams-member-inspector");
   const participant=feed.getByTestId("agent-teams-message-linked-from");
   const category=feed.getByTestId("agent-teams-filter-report"),body=feed.getByTestId("agent-teams-message-linked-body");
   const toggle=feed.getByTestId("agent-teams-message-linked-toggle");
   const activate=async locator=>{await locator.focus();await page.keyboard.press("Enter");};
   const focused=locator=>locator.evaluate(el=>el===document.activeElement);
   await rail.waitFor();
   await activate(rail);await pane.waitFor();
   await pane.getByRole("button",{name:labels.en.close}).focus();
   await page.keyboard.press("Escape");await pane.waitFor({state:"detached"});
   await rail.waitFor();
   // Exact renewed rail, not workbench root or body.
   await page.waitForFunction(id=>document.activeElement===document.querySelector(`[data-testid="${id}"]`),communicationTrigger);
   assert.ok(await focused(rail),"closing communication must focus its renewed rail");
   await activate(rail);await pane.waitFor();
   const filter=feed.getByRole("combobox",{name:labels.en.filter});
   await filter.click();
   await page.getByRole("option",{name:"Fixture task · #task",exact:true}).click();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Filter communication by task");
   await category.click();assert.equal(await category.getAttribute("aria-pressed"),"true");
   await toggle.click();assert.equal(await body.getAttribute("data-collapsed"),"false");
   assert.equal(await feed.getByTestId("agent-teams-message-other").count(),0);
   await participant.evaluate(el=>{el.dataset.fixtureOriginal="true";});
   await activate(participant);await inspector.waitFor();
   assert.equal(await inspector.getAttribute("data-member-id"),"qa");
   assert.equal(await pane.isVisible(),false,"retained communication is not visible below inspection");
   const hidden=await pane.evaluate(el=>({inert:el.inert,hidden:el.hidden,display:getComputedStyle(el).display}));
   assert.deepEqual(hidden,{inert:true,hidden:true,display:"none"});
   // Browser focus API itself cannot reach the retained hidden control.
   await participant.evaluate(el=>el.focus());
   assert.equal(await focused(participant),false);
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await page.getByRole("complementary",{name:copy.inspector,exact:true}).waitFor();
    const box=await inspector.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1,JSON.stringify(box));
    if(width<=384){
     assert.ok(box.width>=width-2,"mobile inspector should fill the drawer, not use a desktop 40vw column: "+JSON.stringify(box));
     const back=await inspector.locator("header button").first().boundingBox();
     assert.ok(back.height>=44,"back button is a mobile touch target");
    }
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}-inspector.png`});
   }
   await inspector.locator("header button").first().focus();await page.keyboard.press("Escape");
   await inspector.waitFor({state:"detached"});await pane.waitFor();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("data-fixture-original")==="true");
   assert.equal(await category.getAttribute("aria-pressed"),"true");
   assert.equal(await body.getAttribute("data-collapsed"),"false");
   assert.equal(await feed.getByTestId("agent-teams-message-other").count(),0);
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await feed.getByRole("combobox",{name:labels.en.filter}).waitFor();
   assert.match(await filter.textContent(),/Fixture task/);
   // Repeat while same incarnation, then model a new incarnation with identical
   // member/message ids. Old feed DOM and filters cannot become the new team's.
   await activate(participant);await inspector.waitFor();
   incarnation="second";
   await page.getByText("Fixture workspace second",{exact:true}).waitFor();
   await inspector.waitFor({state:"detached"});await pane.waitFor({state:"detached"});
   await rail.waitFor();await activate(rail);await pane.waitFor();
   assert.equal(await participant.getAttribute("data-fixture-original"),null);
   assert.equal(await feed.getByTestId("agent-teams-filter-all").getAttribute("aria-pressed"),"true");
   assert.equal(await body.getAttribute("data-collapsed"),"true");
   await feed.getByTestId("agent-teams-message-other").waitFor();
   assert.match(await body.textContent(),/Report for second/);
   await pane.getByRole("button",{name:labels.en.close}).click();
   await pane.waitFor({state:"detached"});await rail.waitFor();
   await page.waitForFunction(id=>document.activeElement===document.querySelector(`[data-testid="${id}"]`),communicationTrigger);
   assert.ok(await focused(rail),"pointer close returns to the genuine viewport communication trigger");
   if(width===1280){
    const mobileEntry=page.getByTestId("agent-teams-workspace-communication");
    // Focused closed desktop rail disappears during resize; the always
    // reachable mobile navigation must receive focus, not the document.
    await page.setViewportSize({width:320,height:800});
    await rail.waitFor({state:"detached"});
    await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="agent-teams-workspace-communication");
    assert.ok(await focused(mobileEntry));
    await page.setViewportSize({width:1280,height:800});await rail.waitFor();
    await activate(rail);await pane.waitFor();
    await page.setViewportSize({width:320,height:800});
    await page.waitForFunction(()=>document.querySelector(".agent-teams-right-dock")?.getAttribute("data-layout")==="drawer");
    await pane.getByRole("button",{name:labels.en.close}).focus();
    await page.keyboard.press("Escape");await pane.waitFor({state:"detached"});
    await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="agent-teams-workspace-communication");
    assert.ok(await focused(mobileEntry),"closing a desktop-origin drawer after resize returns to the mobile navigation");
   }
   assert.equal(await page.evaluate(()=>window.__escaped),0);
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: exact rail/member return, retained filter/expansion, inert hidden feed, incarnation reset, three locales, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
