// Real task assignment result review from current and pinned workbench frames.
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
const out="test-results/independent-task-assignment-history";
await mkdir(out,{recursive:true});
const when=1700000000000,longResult="Recorded failure detail. ".repeat(40)+"\nEND OF ORIGINAL REPORT";
function snapshot(phase){
 const result=phase===1?longResult:phase===2?"Second observed result":"Third observed result";
 return projectTeamWorkbench({teamName:"red",generatedAt:new Date().toISOString(),team:{
  name:"red",description:"Task review fixture",createdAt:when,leadAgentId:"lead",leadSessionId:"lead-session",members:[
   {agentId:"lead",name:"Lead",cwd:"",joinedAt:when},{agentId:"qa-new",name:"QA",cwd:"",joinedAt:when},
  ]},plan:{incarnationId:"fixture-inc",members:[{id:"p-qa",name:"QA",agentType:"worker"}],tasks:[{id:"plan-closure",subject:"Planning fallback",ownerId:"p-qa",dependencies:[]}]},
  lifecycle:{QA:{name:"QA",status:"idle",sessionId:"replacement-session"}},
  runtimeTickets:[
   {id:"review",subject:"Review recorded work",description:"Long task description. ".repeat(150),status:"open",createdBy:"Lead",createdAt:when,updatedAt:when+phase,assignments:[
    {id:"old-attempt",assignee:"Past worker",status:"ended",outcome:"cancelled",result:"Original cancelled attempt",createdAt:when,updatedAt:when+1},
    {id:"review-attempt",assignee:"QA",status:"ended",outcome:phase===1?"failed":"completed",result,createdAt:when+2,updatedAt:when+phase+3},
   ]},
   {id:"many",subject:"Long recorded attempt list",status:"ended",createdBy:"Lead",createdAt:when,updatedAt:when+1,
    assignments:Array.from({length:18},(_,index)=>({id:"many-"+index,assignee:"QA",status:"ended",outcome:"completed",
      createdAt:when+index,updatedAt:when+index,result:"Recorded attempt "+index}))},
   {id:"plan-closure",subject:"Planning fallback",status:"ended",createdBy:"Lead",createdAt:when,updatedAt:when+1,assignments:[]},
  ]
 });
}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.R25_RESULT_WIDTH?[Number(process.env.R25_RESULT_WIDTH)]:[1280,390,320];
 const themes=process.env.R25_RESULT_THEME?[process.env.R25_RESULT_THEME]:(process.env.R25_RESULT_WIDTH?["light"]:["light","dark"]);
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const colorScheme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const writes=[],errors=[],external=[];let phase=1,failed=false;
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(req.method()+" "+url.pathname);return route.abort();}
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill(failed?{status:503,json:{error:"fixture unavailable"}}:{json:snapshot(phase)});
   return route.fulfill({status:503,json:{}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const card=page.locator('[data-ticket-id="review"][role="button"]'),planning=page.locator('[data-ticket-id="plan-closure"][role="button"]');
   const detail=page.getByTestId("agent-teams-task-detail"),history=detail.getByTestId("task-assignment-history");
   const attempt=history.locator('[data-assignment-id="review-attempt"]'),old=history.locator('[data-assignment-id="old-attempt"]');
   const open=async locator=>{await locator.scrollIntoViewIfNeeded();await locator.focus();await page.keyboard.press("Enter");await detail.waitFor();};
   const jump=async()=>{const button=detail.getByRole("button",{name:"Results",exact:true});await button.focus();await page.keyboard.press("Enter");
    await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="task-assignment-history");};
   const close=async()=>{await page.keyboard.press("Escape");await detail.waitFor({state:"detached"});};
   const many=page.locator('[data-ticket-id="many"][role="button"]');
   await open(many);await jump();
   const historyRows=history.getByTestId("task-assignment-history-row");
   assert.equal(await historyRows.count(),8);
   const more=history.getByRole("button",{name:"Show more (10 remaining)",exact:true});
   await more.focus();await page.keyboard.press("Enter");
   assert.equal(await historyRows.count(),16);
   assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute("data-assignment-id")),"many-9",
     "keyboard pagination enters the first newly displayed history row");
   const lastMore=history.getByRole("button",{name:"Show more (2 remaining)",exact:true});
   await lastMore.focus();await page.keyboard.press("Space");
   assert.equal(await historyRows.count(),18);
   assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute("data-assignment-id")),"many-1",
     "final keyboard page enters its first row, not the history heading");
   assert.equal(await history.getByRole("button",{name:/Show more/}).count(),0);
   assert.equal(await historyRows.first().getAttribute("data-assignment-id"),"many-17");
   await close();assert.equal(await many.evaluate(el=>document.activeElement===el),true);
   await open(many);await jump();
   const resultShortcut=detail.getByRole("button",{name:"Results",exact:true});
   await resultShortcut.focus();
   // A pointer/programmatic activation that did not take focus must not
   // steal the user's focus from a separate, intentionally focused control.
   await history.getByRole("button",{name:"Show more (10 remaining)",exact:true}).evaluate(button=>button.click());
   assert.equal(await historyRows.count(),16);
   assert.equal(await resultShortcut.evaluate(el=>document.activeElement===el),true);
   await close();
   await open(planning);await jump();
   await history.getByText("Planning-derived assignment",{exact:true}).waitFor();
   assert.equal(await history.locator("[data-assignment-outcome]").count(),0,"runtime-ended empty ticket is not a completed assignment result");
   await close();
   await open(card);await jump();
   await history.getByText("Current snapshot · read-only",{exact:true}).waitFor();
   await attempt.getByText("Recorded outcome: Failed",{exact:true}).waitFor();
   await old.getByText("Recorded outcome: Cancelled",{exact:true}).waitFor();
   assert.ok(!(await attempt.textContent()).includes("replacement-session"),"name is not original worker session identity");
   assert.equal(await attempt.getByText("END OF ORIGINAL REPORT",{exact:false}).count(),0);
   await attempt.getByRole("button",{name:"Show full result",exact:true}).click();
   await attempt.getByText("END OF ORIGINAL REPORT",{exact:false}).waitFor();
   await attempt.getByRole("button",{name:"Show preview",exact:true}).click();
   for(const [locale,copy] of [["zh-CN","派活结果记录"],["zh-TW","派活結果紀錄"],["en","Assignment result history"]]){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);await history.getByRole("heading",{name:copy,exact:true}).waitFor();
   }
   assert.ok(await detail.evaluate(el=>el.getBoundingClientRect().left>=0&&el.getBoundingClientRect().right<=innerWidth+1));
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   phase=2;
   await attempt.getByText("Second observed result",{exact:true}).waitFor();
   await attempt.getByText("Recorded outcome: Completed",{exact:true}).waitFor();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("data-assignment-id")==="review-attempt");
   await close();
   const replay=page.locator(".agent-teams-timeline button").filter({hasText:/^Review history$/i});
   await replay.click();
   const range=page.getByTestId("agent-teams-replay-range"),bar=page.getByTestId("agent-teams-replay-bar");
   await range.focus();
   await page.keyboard.press("Home"); // real range event pins oldest observed frame
   const cdp=await page.context().newCDPSession(page);
   const assertAnnouncedFrame=async()=>{
     const {root}=await cdp.send("DOM.getDocument");
     const {nodeId}=await cdp.send("DOM.querySelector",{nodeId:root.nodeId,selector:'[data-testid="agent-teams-replay-range"]'});
     const {nodes}=await cdp.send("Accessibility.getPartialAXTree",{nodeId,fetchRelatives:false});
     const slider=nodes[0],position=await bar.locator(".agent-teams-replay-position").textContent(),time=await bar.locator(".agent-teams-replay-time").textContent();
     assert.equal(slider.role.value,"slider");
     assert.equal(await range.getAttribute("aria-valuetext"),position+" · "+time);
     // Chromium's native range may still expose the underlying numeric
     // value. The actual accessible description must convey the visible,
     // localized one-based frame/time independently of that export.
     assert.equal(slider.description?.value,position+" "+time,"accessible replay description matches the visible frame and time");
     assert.equal(Number(slider.value?.value),Number(await range.inputValue()),"native seek index contract unchanged");
   };
   try{
     assert.equal(await range.inputValue(),"0");
     assert.match(await bar.locator(".agent-teams-replay-position").textContent(),/^Frame 1 of /);
     await assertAnnouncedFrame();
     await page.keyboard.press("ArrowRight");assert.equal(await range.inputValue(),"1");
     assert.match(await bar.locator(".agent-teams-replay-position").textContent(),/^Frame 2 of /);
     await assertAnnouncedFrame();
     await page.keyboard.press("ArrowLeft");assert.equal(await range.inputValue(),"0");
     await assertAnnouncedFrame();
     for(const [locale,label] of [["zh-CN","拖动时间线"],["zh-TW","拖動時間軸"],["en","Seek timeline"]]){
       await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
       await bar.getByRole("slider",{name:label,exact:true}).waitFor();
       await assertAnnouncedFrame();
     }
   }finally{await cdp.detach();}
   await open(card);await jump();
   await history.getByText("Historical frame · read-only",{exact:true}).waitFor();
   await attempt.getByText("Recorded outcome: Failed",{exact:true}).waitFor();
   phase=3;
   await page.waitForResponse(response=>response.url().endsWith("/workbench")||response.url().includes("/workbench?"));
   assert.equal(await attempt.getByText("Third observed result",{exact:true}).count(),0,"new live result must not replace pinned historical result");
   await attempt.getByRole("button",{name:"Show full result",exact:true}).click();
   await attempt.getByText("END OF ORIGINAL REPORT",{exact:false}).waitFor();
   await close();
   await page.getByRole("button",{name:"Back to live",exact:true}).click();
   await open(card);await jump();
   await attempt.getByText("Third observed result",{exact:true}).waitFor();
   await history.getByText("Current snapshot · read-only",{exact:true}).waitFor();
   failed=true;
   await history.getByText("Last known snapshot · read-only",{exact:true}).waitFor();
   await attempt.getByText("Third observed result",{exact:true}).waitFor();
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   console.log(`${width}/${colorScheme}: actual recorded attempt history, planning fallback, review shortcut, long result disclosure, live/pinned/stale snapshots, three locales, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
