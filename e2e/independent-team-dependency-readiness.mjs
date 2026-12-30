// Real dependency readiness across workbench, task details and workload projection.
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
const out="test-results/independent-team-dependency-readiness";
await mkdir(out,{recursive:true});
const {deriveTeamWorkload}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-workload.ts");
const when=1700000000000;
function tickets(repaired){
 const t=(id,subject,status="open",dependsOn=[],assignments=[])=>({id,subject,status,dependsOn,assignments,createdBy:"Lead",createdAt:when,updatedAt:when});
 return [
   t("blocked","Wait for prerequisites","open",["ghost","plan-ref","active"]),
   t("active","Active prerequisite",repaired?"ended":"open",[],[{id:"busy",assignee:"QA",status:repaired?"ended":"running",createdAt:when,updatedAt:when}]),
   t("closed","Ended but failed","ended",[],[{id:"failed",assignee:"Dev",status:"ended",outcome:"failed",createdAt:when,updatedAt:when}]),
   t("ready","Ready fixture","open",["closed"]),
   ...(repaired?[t("ghost","Restored runtime prerequisite","ended"),t("plan-ref","Materialized plan prerequisite","ended")]:[]),
 ];
}
function snapshot(repaired){
 return projectTeamWorkbench({teamName:"red",generatedAt:new Date().toISOString(),team:{
  name:"red",description:"Dependency evidence fixture",createdAt:when,leadAgentId:"lead",leadSessionId:"lead-session",members:[
   {agentId:"lead",name:"Lead",cwd:"",joinedAt:when},{agentId:"qa",name:"QA",cwd:"",joinedAt:when},{agentId:"dev",name:"Dev",cwd:"",joinedAt:when},
  ]},plan:{incarnationId:"fixture-inc",tasks:[{id:"plan-ref",subject:"Planning prerequisite",dependencies:[]}]},
  lifecycle:{QA:{name:"QA",status:repaired?"idle":"running",sessionId:"qa-session"},Dev:{name:"Dev",status:"idle",sessionId:"dev-session"}},
  runtimeTickets:tickets(repaired)
 });
}
function workload(repaired){
 const input={memberNames:["QA","Dev"],idleNames:repaired?["QA","Dev"]:["Dev"],tickets:tickets(repaired),quota:{perTeamLimit:12,globalLimit:64,rosterWorkers:2,globalWorkers:2}};
 return deriveTeamWorkload(input);
}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.R23_DEPENDENCY_WIDTH?[Number(process.env.R23_DEPENDENCY_WIDTH)]:[1280,390,320];
 const themes=process.env.R23_DEPENDENCY_THEME?[process.env.R23_DEPENDENCY_THEME]:(process.env.R23_DEPENDENCY_WIDTH?["light"]:["light","dark"]);
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const colorScheme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const writes=[],errors=[],external=[];let repaired=false;
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(req.method()+" "+url.pathname);return route.abort();}
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:3}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot(repaired)});
   if(url.pathname.endsWith("/workload"))return route.fulfill({json:workload(repaired)});
   return route.fulfill({status:503,json:{}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const card=page.locator('[data-ticket-id="blocked"][role="button"]'),detail=page.getByTestId("agent-teams-task-detail");
   const warning=page.getByTestId("dispatch-dependency-blocks");
   await card.waitFor();await warning.waitFor();
   assert.equal(await card.getAttribute("data-state"),"blocked");
   assert.equal(await card.locator(".agent-teams-board-task-deps").textContent(),"3 blocked");
   const readyCard=page.locator('[data-ticket-id="ready"][role="button"]');
   assert.equal(await readyCard.getAttribute("data-state"),"available");
   assert.equal(await readyCard.locator(".agent-teams-board-task-deps").count(),0,
     "a settled prerequisite must not make an available task advertise a blocked count");
   assert.equal(await page.locator('[data-ticket-id="closed"][role="button"]').getAttribute("data-state"),"failed");
   assert.match(await warning.textContent(),/Wait for prerequisites/);
   const suggestions=page.locator('[data-kind="assign"]');
   assert.equal(await suggestions.count(),1);assert.match(await suggestions.textContent(),/Ready fixture/);
   assert.equal(await page.locator('[data-kind="add-member"]').count(),0);
   const needs=page.getByTestId("agent-teams-needs-you");
   await needs.locator('[data-attention-kind="dangling_dep"]').first().waitFor();
   await card.scrollIntoViewIfNeeded();await card.focus();await page.keyboard.press("Enter");
   const evidence=detail.getByTestId("runtime-dependency-evidence");
   await evidence.getByText("#ghost: missing runtime ticket",{exact:true}).waitFor();
   await evidence.getByText("#plan-ref: planning task only, no runtime ticket",{exact:true}).waitFor();
   await evidence.getByText("#active: runtime ticket not ended",{exact:true}).waitFor();
   for(const [locale,label] of [["zh-CN","运行时前置依赖"],["zh-TW","執行時前置依賴"],["en","Runtime prerequisites"]]){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await evidence.getByText(label,{exact:true}).waitFor();
   }
   await evidence.scrollIntoViewIfNeeded();
   assert.ok(await detail.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1&&el.getBoundingClientRect().left>=0));
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   // A new actual projected runtime frame closes all three prerequisites.
   // The same task drawer updates; it does not display success/acceptance.
   repaired=true;
   await evidence.getByText("Observed runtime prerequisites are not blocking dispatch.",{exact:true}).waitFor();
   await page.waitForFunction(()=>document.querySelector('[data-ticket-id="blocked"][role="button"]')?.getAttribute("data-state")==="available");
   assert.equal(await card.locator(".agent-teams-board-task-deps").count(),0,"settled prerequisites remove old blocked badge on live refresh");
   await warning.waitFor({state:"detached"});
   await detail.getByRole("button",{name:"Close",exact:true}).click();
   await detail.waitFor({state:"detached"});
   assert.equal(await page.locator('[data-kind="assign"]').count(),2);
   // Replaying the original ordinary display frame retains its original
   // blocked badge; return to live shows the repaired empty badge again.
   await page.locator(".agent-teams-timeline button").filter({hasText:/^Review history$/i}).click();
   await page.getByTestId("agent-teams-replay-range").focus();await page.keyboard.press("Home");
   await page.waitForFunction(()=>document.querySelector('[data-ticket-id="blocked"][role="button"]')?.getAttribute("data-state")==="blocked");
   assert.equal(await card.locator(".agent-teams-board-task-deps").textContent(),"3 blocked");
   assert.equal(await readyCard.locator(".agent-teams-board-task-deps").count(),0);
   await page.getByRole("button",{name:"Back to live",exact:true}).click();
   await page.waitForFunction(()=>document.querySelector('[data-ticket-id="blocked"][role="button"]')?.getAttribute("data-state")==="available");
   assert.equal(await card.locator(".agent-teams-board-task-deps").count(),0);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   console.log(`${width}/${colorScheme}: actual runtime missing/plan-only/open blockers, no false staffing, live repaired frame, independent failed prerequisite, three locales, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
