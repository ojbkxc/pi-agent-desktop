// Current scoped review evidence and historical plan lifecycle. Browser API responses are synthetic; server route has separate real-file tests.
// All non-GET routes are denied; no real team, user session or model access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
 return <AgentTeamsView teamName="red" onOpenSession={id=>window.__opened.push(id)}/>;
}
window.__escaped=0;window.__opened=[];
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
const out="test-results/independent-plan-approval-evidence";
await mkdir(out,{recursive:true});

const when=1700000000000,config={name:"red",description:"Review evidence fixture",createdAt:when,leadAgentId:"lead",leadSessionId:"unknown-session",members:[
 {agentId:"lead",name:"Lead",cwd:"",joinedAt:when},{agentId:"w",name:"Worker",cwd:"",joinedAt:when}
]};
const incarnationId=createHash("sha256").update(JSON.stringify([config.name,config.leadSessionId,config.createdAt])).digest("hex");
const frame=revision=>({incarnationId,planId:"review-plan",revision,state:revision===3?"review_pending":revision===4?"launching":"launch_failed",
 updatedAt:when+revision,memberCount:1,taskCount:1,approved:revision===3?null:{revision:3,at:when+4},launch:revision===3?null:revision===4?"pending":"failed"});
function snapshot(revision,includeFrame=true){
 return projectTeamWorkbench({teamName:"red",generatedAt:new Date().toISOString(),team:config,plan:{incarnationId,members:[],tasks:[]},...(includeFrame?{planLifecycle:frame(revision)}:{}),
 lifecycle:{Worker:{name:"Worker",status:"idle",sessionId:"worker"}},
 runtimeTickets:[{id:"review",subject:"Review recorded work",description:"Review fixture",status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[]}]});
}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.R26_PLAN_WIDTH?[Number(process.env.R26_PLAN_WIDTH)]:[1280,390,320];
 for(const width of widths)for(const colorScheme of (process.env.R26_PLAN_WIDTH?["light"]:["light","dark"])){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const writes=[],errors=[],external=[];let revision=3,failed=false,delivery="unknown",wrong=false,reads=0,heldEvidence=null,includeFrame=true;
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(req.method()+" "+url.pathname);return route.abort();}
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill(failed?{status:503,json:{error:"fixture unavailable"}}:{json:snapshot(revision,includeFrame)});
   if(url.pathname.endsWith("/plan/evidence")){
    reads++;
    if(heldEvidence)await heldEvidence.promise;
    assert.equal(url.searchParams.get("incarnationId"),incarnationId);
    assert.equal(url.searchParams.get("recordedLeadSessionId"),"unknown-session");
    return route.fulfill({json:{...frame(revision),teamId:"red",incarnationId:wrong?"foreign":incarnationId,
     recordedLeadSessionId:"unknown-session",leadSessionId:"real-lead",delivery:{reviewRevision:3,state:delivery}}});
   }
   return route.fulfill({status:503,json:{}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const panel=page.getByTestId("team-plan-approval-evidence");
   const summary=panel.locator("summary");
   const reveal=async()=>{await summary.scrollIntoViewIfNeeded();await summary.focus();await page.keyboard.press("Enter");};
   await panel.waitFor();await reveal();
   await panel.locator('[data-delivery-state="unknown"]').waitFor();
   await panel.getByText("No approved snapshot in this plan record",{exact:true}).waitFor();
   const refresh=panel.getByRole("button",{name:"Refresh evidence",exact:true});
   const openLead=panel.getByRole("button",{name:"Open verified lead conversation",exact:true});
   delivery="delivered";
   // Slow read-only evidence refresh: keep keyboard focus on the control
   // instead of dropping to BODY while the native button is unavailable.
   heldEvidence=Promise.withResolvers();
   const readsBeforeRefresh=reads;
   await refresh.focus();
   await page.keyboard.press("Enter");
   const waitReadUntil=Date.now()+5_000;
   while(reads===readsBeforeRefresh&&Date.now()<waitReadUntil)await new Promise(resolve=>setTimeout(resolve,20));
   assert.equal(reads,readsBeforeRefresh+1);
   assert.equal(await refresh.evaluate(el=>document.activeElement===el),true,"keyboard refresh must retain focus during the pending read-only GET");
   assert.equal(await refresh.getAttribute("aria-disabled"),"true");
   await page.keyboard.press("Enter");
   await new Promise(resolve=>setTimeout(resolve,100));
   assert.equal(reads,readsBeforeRefresh+1,"pending refresh cannot issue another GET");
   heldEvidence.resolve();heldEvidence=null;
   await panel.locator('[data-delivery-state="delivered"]').waitFor();
   assert.equal(await refresh.evaluate(el=>document.activeElement===el),true,"readback retains keyboard focus");
   assert.equal(await refresh.getAttribute("aria-disabled"),"false");
   await panel.getByText("No approved snapshot in this plan record",{exact:true}).waitFor();
   wrong=true;
   await page.keyboard.press("Enter");
   await panel.getByText("The exact current plan evidence could not be verified.",{exact:true}).waitFor();
   assert.equal(await refresh.evaluate(el=>document.activeElement===el),true,"failed refresh retains focus for explicit retry");
   assert.equal(await refresh.getAttribute("aria-disabled"),"false");
   wrong=false;
   await page.keyboard.press("Enter");
   await panel.locator('[data-delivery-state="delivered"]').waitFor();
   wrong=true;await openLead.click();
   await panel.getByText("The exact current plan evidence could not be verified.",{exact:true}).waitFor();
   assert.deepEqual(await page.evaluate(()=>window.__opened),[]);
   wrong=false;await refresh.click();await openLead.click();
   await page.waitForFunction(()=>window.__opened.length===1);
   assert.deepEqual(await page.evaluate(()=>window.__opened),["real-lead"]);
   for(const [locale,copy] of [["zh-CN","计划审批与启动"],["zh-TW","計畫核准與啟動"],["en","Plan approval & launch"]]){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);await summary.filter({hasText:copy}).waitFor();
   }
   // The current workbench can lose a plan record without changing the
   // team incarnation. Earlier readback is not evidence of that absent frame.
   const beforeMissing=reads;
   includeFrame=false;
   await panel.locator(".agent-teams-plan-evidence-state").waitFor({state:"detached"});
   assert.equal(await panel.getByTestId("plan-delivery-observation").count(),0,"old delivered evidence cannot become current when the captured plan frame disappears");
   assert.equal(await openLead.count(),0);
   await panel.getByText("No verified plan lifecycle metadata was captured for this frame.",{exact:true}).waitFor();
   assert.equal(reads,beforeMissing,"a missing snapshot frame does not auto-query evidence");
   includeFrame=true;
   await panel.locator(".agent-teams-plan-evidence-state").waitFor();
   assert.equal(await panel.getByTestId("plan-delivery-observation").count(),0,"frame return alone cannot revive old evidence");
   await refresh.click();
   await panel.locator('[data-delivery-state="delivered"]').waitFor();
   // Independently read current evidence by explicit request while the
   // workbench has no captured frame. No old readback is carried forward.
   includeFrame=false;
   await panel.locator(".agent-teams-plan-evidence-state").waitFor({state:"detached"});
   assert.equal(await panel.getByTestId("plan-delivery-observation").count(),0);
   await refresh.click();
   await panel.locator('[data-delivery-state="delivered"]').waitFor();
   includeFrame=true;
   await panel.locator(".agent-teams-plan-evidence-state").waitFor();
   await panel.locator('[data-delivery-state="delivered"]').waitFor();
   revision=4;
   await panel.getByText("Plan revision changed since the displayed workbench frame. Recheck after the workspace refreshes.",{exact:true}).waitFor();
   await refresh.click();
   await panel.getByText(/Review revision 3 ·/).waitFor();
   await panel.locator('[data-delivery-state="delivered"]').waitFor();
   assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().left>=0&&el.getBoundingClientRect().right<=innerWidth+1));
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   await page.locator(".agent-teams-timeline button").filter({hasText:/^Review history$/i}).click();
   await page.getByTestId("agent-teams-replay-range").focus();await page.keyboard.press("Home");
   await page.locator('[data-testid="team-plan-approval-evidence"][data-observation="historical"]').waitFor();
   const before=reads;await reveal();
   await panel.getByText("Captured historical plan frame · read-only.",{exact:true}).waitFor();
   await panel.getByText("No approved snapshot in this plan record",{exact:true}).waitFor();
   assert.equal(await openLead.count(),0);assert.equal(reads,before);
   revision=5;
   await page.waitForResponse(response=>response.url().includes("/workbench"));
   await panel.getByText("No approved snapshot in this plan record",{exact:true}).waitFor();
   assert.equal(reads,before);
   await page.getByRole("button",{name:"Back to live",exact:true}).click();await reveal();
   await panel.locator('[data-delivery-state="delivered"]').waitFor();
   await panel.getByText("Failed",{exact:true}).waitFor();
   failed=true;
   await page.locator('[data-testid="team-plan-approval-evidence"][data-observation="last-known"]').waitFor();
   const beforeStale=reads;await reveal();
   await panel.getByText("Last known plan frame · read-only.",{exact:true}).waitFor();
   assert.equal(await openLead.count(),0);assert.equal(reads,beforeStale);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   console.log(`${width}/${colorScheme}: scoped approval vs delivery vs launch, click-time stale lead rejection, historical/stale plan frames, three locales, zero writes`);
  }finally{heldEvidence?.resolve();await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
