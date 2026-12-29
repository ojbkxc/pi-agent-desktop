// Actual workbench runtime controls, isolated projected snapshots and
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
function Fixture(){const {setLocale}=useI18n();const [team,setTeam]=React.useState("team-b");window.setFixtureLocale=setLocale;window.setFixtureTeam=setTeam;return <AgentTeamsView teamName={team} onAbortLead={()=>window.__abort++} onEditMembers={()=>window.__edit++}/>;}
window.__abort=0;window.__edit=0;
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
const out="test-results/independent-team-runtime-controls";
await mkdir(out,{recursive:true});
const teams={
 "team-b":{name:"Team B",incarnationId:"inc-b",leadSessionId:"session-b",revision:1,status:"running"},
 "team-c":{name:"Team C",incarnationId:"inc-c",leadSessionId:"session-c",revision:1,status:"running"},
};
function snapshot(teamId,seq){
 const team=teams[teamId],now=Date.now()+seq;
 return projectTeamWorkbench({teamName:teamId,generatedAt:new Date(now).toISOString(),team:{
  name:team.name,description:`Current chat A is independent · revision ${team.revision}`,createdAt:now-60000,leadAgentId:"lead",leadSessionId:team.leadSessionId,
  members:[{agentId:"lead",name:"Lead",cwd:"",joinedAt:now-60000},{agentId:"qa",name:"QA",cwd:"",joinedAt:now-60000}]
 },plan:{incarnationId:team.incarnationId},lifecycle:{QA:{name:"QA",status:"idle",sessionId:"worker-session"}},runtimeTickets:[{id:"task",subject:"Fixture task",status:"open",createdBy:"Lead",createdAt:now-5000,updatedAt:now,dependsOn:[],assignments:[]}]});
}
function view(team,over={}){
 const state={schemaVersion:1,teamName:team.name,leadSessionId:team.leadSessionId,incarnationId:team.incarnationId,
  revision:team.revision,epoch:team.revision,status:team.status,updatedAt:Date.now(),resumeEligibleCount:team.status==="paused"?1:0,
  members:[{agentId:"lead",sessionId:team.leadSessionId,name:"Lead",status:team.status==="paused"?"paused":"running"},
   {agentId:"qa",sessionId:"worker-session",name:"QA",status:team.status==="paused"?"paused":"waiting"}],...over};
 return state;
}
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,384,320])for(const colorScheme of ["light","dark"]){
  Object.assign(teams["team-b"],{incarnationId:"inc-b",leadSessionId:"session-b",revision:1,status:"running",partialOperation:undefined,resumeBlocked:undefined});
  Object.assign(teams["team-c"],{incarnationId:"inc-c",leadSessionId:"session-c",revision:1,status:"running"});
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");page.setDefaultTimeout(30_000);
  const writes=[],errors=[];let seq=0,mode="conflict",heldRelease,readCount=0;
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base)return route.abort();
   if(!url.pathname.startsWith("/api/"))return route.continue();
   const match=url.pathname.match(/^\/api\/teams\/(team-[bc])\/(runtime-control|workbench)$/);
   const team=match?teams[match[1]]:null;
   if(req.method()!=="GET"){
    const body=req.postDataJSON();writes.push({path:url.pathname,body});
    if(!team||match[2]!=="runtime-control")return route.abort();
    // Capture a matching response before waiting so the old incarnation cannot become new data.
    if(mode==="held"){
     const old=view(team,{revision:team.revision+1,status:"paused"});
     await new Promise(resolve=>{heldRelease=resolve;});
     return route.fulfill({status:200,json:old}).catch(()=>{});
    }
    if(mode==="conflict")return route.fulfill({status:409,json:{error:"Fixture conflict"}});
    if(mode==="invalid")return route.fulfill({status:200,contentType:"application/json",body:"{"});
    if(mode==="partial"){
     Object.assign(team,{revision:team.revision+1,status:"partial",partialOperation:"pause",resumeBlocked:true});
     return route.fulfill({json:view(team,{partialOperation:"pause",resumeBlocked:true,memberErrors:{Lead:"Lead stop not confirmed"}})});
    }
    if(body.action==="pause"){
     Object.assign(team,{revision:team.revision+1,status:"paused",partialOperation:undefined,resumeBlocked:false});
     return route.fulfill({json:view(team)});
    }
    if(mode==="resume-invalid")return route.fulfill({json:view(team,{revision:team.revision+1,status:"running",resumeRequestId:"wrong"})});
    Object.assign(team,{revision:team.revision+1,status:"running"});
    return route.fulfill({json:view(team,{resumeRequestId:body.requestId})});
   }
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:Object.entries(teams).map(([name,team])=>({name,displayName:team.name,createdAt:"2024-01-01",memberCount:2}))}});
   if(team&&match[2]==="workbench")return route.fulfill({json:snapshot(match[1],++seq)});
   if(team&&match[2]==="runtime-control"){readCount++;return route.fulfill({json:view(team,{
    ...(team.partialOperation?{partialOperation:team.partialOperation,resumeBlocked:team.resumeBlocked,memberErrors:{Lead:"Lead stop not confirmed"}}:{})})});}
   return route.fulfill({status:503,json:{error:"Unavailable in fixture"}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const panel=page.getByTestId("agent-teams-runtime-controls"),state=panel.getByTestId("runtime-state");
   const pause=panel.getByTestId("runtime-pause"),resume=panel.getByTestId("runtime-resume"),check=panel.getByTestId("runtime-check-status"),edit=panel.getByTestId("runtime-edit-members");
   const enabled=async locator=>{await locator.waitFor();await page.waitForFunction(id=>document.querySelector(`[data-testid="${id}"]`)?.getAttribute("aria-disabled")==="false",await locator.getAttribute("data-testid"));};
   const activate=async locator=>{await locator.focus();await page.keyboard.press("Enter");};
   const readNew=async()=>{const before=readCount;await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname.endsWith("/runtime-control")&&r.request().method()==="GET"),check.click()]);assert.ok(readCount>=before && readCount>0);};
   await enabled(pause);assert.equal(await edit.isDisabled(),true);
   await activate(pause);await panel.getByText("Pause outcome unconfirmed.",{exact:false}).waitFor();
   assert.equal(writes.length,1);
   assert.deepEqual(writes[0],{path:"/api/teams/team-b/runtime-control",body:{action:"pause",leadSessionId:"session-b",incarnationId:"inc-b",abortLead:true,expectedRevision:1}});
   assert.equal(await check.evaluate(el=>document.activeElement===el),true);
   for(const [locale,label] of Object.entries({en:"Pause outcome unconfirmed.","zh-CN":"暂停结果未确认。","zh-TW":"暫停結果未確認。"})){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await panel.getByText(label,{exact:false}).waitFor();
    const rect=await check.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width+1,JSON.stringify(rect));
    if(width<=384)assert.ok(rect.height>=44,JSON.stringify(rect));
    await check.scrollIntoViewIfNeeded();await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await readNew();assert.equal(await edit.isDisabled(),true);assert.equal(await pause.getAttribute("aria-disabled"),"true");
   await activate(pause);assert.equal(writes.length,1);
   // Same incarnation must see newer trusted revision before another deliberate action.
   teams["team-b"].revision=2;await readNew();await enabled(pause);
   mode="invalid";await activate(pause);await panel.getByText("Pause outcome unconfirmed.",{exact:false}).waitFor();assert.equal(writes.length,2);
   assert.equal(writes[1].body.expectedRevision,2);
   teams["team-b"].revision=3;await readNew();await enabled(pause);
   mode="partial";await activate(pause);await panel.getByText("Pause is not fully confirmed.",{exact:false}).waitFor();
   assert.equal(await resume.getAttribute("aria-disabled"),"true");assert.equal(await edit.isDisabled(),true);
   await panel.getByText("Lead: Lead stop not confirmed").waitFor();
   await activate(resume);assert.equal(writes.length,3);
   mode="success";await enabled(pause);await activate(pause);await enabled(resume);
   assert.equal(await edit.isDisabled(),false);await edit.click();assert.equal(await page.evaluate(()=>window.__edit),1);
   assert.equal(writes[3].body.expectedRevision,4);
   // GET may discover new live risk without advancing the persisted revision.
   Object.assign(teams["team-b"],{status:"partial",partialOperation:"pause",resumeBlocked:true});
   await readNew();await panel.getByText("Pause is not fully confirmed.",{exact:false}).waitFor();
   await enabled(pause);assert.equal(await resume.getAttribute("aria-disabled"),"true");assert.equal(await edit.isDisabled(),true);
   // A same-revision upgrade back to paused cannot enable edit or Resume.
   Object.assign(teams["team-b"],{status:"paused",partialOperation:undefined,resumeBlocked:false});await readNew();
   await panel.getByText("Runtime state could not be verified.",{exact:false}).waitFor();assert.equal(await edit.isDisabled(),true);
   Object.assign(teams["team-b"],{status:"partial",partialOperation:"pause",resumeBlocked:true});
   await readNew();await enabled(pause);mode="success";await activate(pause);await enabled(resume);
   assert.equal(writes[4].body.expectedRevision,5);
   mode="resume-invalid";await activate(resume);await panel.getByText("Resume outcome unconfirmed.",{exact:false}).waitFor();
   assert.equal(writes[5].body.expectedRevision,6);assert.equal(writes[5].body.action,"resume");assert.ok(writes[5].body.requestId);
   await readNew();assert.equal(await resume.getAttribute("aria-disabled"),"true");assert.equal(await edit.isDisabled(),true);
   await activate(resume);assert.equal(writes.length,6);
   teams["team-b"].revision=7;await readNew();await enabled(resume);
   mode="success";await activate(resume);await enabled(pause);assert.equal(writes[6].body.expectedRevision,7);
   assert.notEqual(writes[6].body.requestId,writes[5].body.requestId);
   // A historical frame must have no runtime mutation controls.
   const review=page.getByRole("button",{name:"Review history",exact:true});
   await review.click();
   await page.getByText("Replay is read-only.",{exact:false}).waitFor();assert.equal(await panel.count(),0);assert.equal(writes.length,7);
   await page.getByRole("button",{name:"Back to live",exact:true}).click();await enabled(pause);
   // Hold an actual request, switch to a different team, then replace B's incarnation.
   mode="held";await Promise.all([page.waitForRequest(r=>new URL(r.url()).pathname.endsWith("/runtime-control")&&r.method()==="POST"),activate(pause)]);
   await page.waitForFunction(()=>document.querySelector('[data-testid="runtime-state"]')?.textContent==="Pausing…");
   assert.equal(writes.length,8);assert.equal(await edit.isDisabled(),true);
   await page.evaluate(()=>window.setFixtureTeam("team-c"));await page.waitForFunction(()=>document.querySelector('[data-testid="agent-teams-runtime-controls"]')?.dataset.teamId==="team-c");await enabled(pause);
   await page.waitForFunction(()=>document.body.textContent.includes("Team C"));
   Object.assign(teams["team-b"],{incarnationId:"inc-b-new",leadSessionId:"session-b-new",revision:1,status:"running"});
   await page.evaluate(()=>window.setFixtureTeam("team-b"));await page.waitForFunction(()=>document.querySelector('[data-testid="agent-teams-runtime-controls"]')?.dataset.incarnationId==="inc-b-new");await enabled(pause);
   await page.waitForFunction(()=>document.body.textContent.includes("Team B"));
   heldRelease();await page.waitForTimeout(100);
   assert.equal(await state.textContent(),"Running");assert.equal(await edit.isDisabled(),true);
   assert.equal(await page.evaluate(()=>window.__abort),0);
   assert.equal(writes.length,8);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: scoped pause/resume, conflict/malformed/partial and late response isolation, three locales, no generic abort`);
  }finally{heldRelease?.();await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
