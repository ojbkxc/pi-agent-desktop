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
const out="test-results/independent-team-direct-members";
await mkdir(out,{recursive:true});
const teams={
 "team-b":{name:"Team B",incarnationId:"inc-b",leadSessionId:"session-b",revision:1,status:"running"},
 "team-c":{name:"Team C",incarnationId:"inc-c",leadSessionId:"session-c",revision:1,status:"running"},
};
function snapshot(teamId,seq){
 const team=teams[teamId],now=Date.now()+seq;
 return projectTeamWorkbench({teamName:teamId,generatedAt:new Date(now).toISOString(),team:{
  name:team.name,description:`Healthy team · observed frame ${seq}`,createdAt:1700000000000,leadAgentId:"lead",leadSessionId:team.leadSessionId,
  members:[{agentId:"lead",name:"Lead",cwd:"",joinedAt:1700000000000},{agentId:"qa",name:"QA",cwd:"",joinedAt:1700000000000}]
 },plan:{incarnationId:team.incarnationId},lifecycle:{QA:{name:"QA",status:"idle",sessionId:"worker-session"}},runtimeTickets:[]});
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
 const widths=process.env.R22_MEMBER_START_WIDTH?[Number(process.env.R22_MEMBER_START_WIDTH)]:[1280,390,320];
 for(const width of widths)for(const colorScheme of (process.env.R22_MEMBER_START_WIDTH?["light"]:["light","dark"])){
  const team=teams["team-b"];Object.assign(team,{incarnationId:"inc-b",leadSessionId:"session-b",revision:1,status:"running"});
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const writes=[],errors=[];let seq=0,mode="success",runtimeDenied=false;
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base)return route.abort();
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"team-b",displayName:team.name,memberCount:2,createdAt:"2024-01-01"}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot("team-b",++seq)});
   if(url.pathname.endsWith("/workload"))return route.fulfill({json:{members:[{name:"QA",state:"idle",runningCount:0,pendingCount:0}],quota:{perTeamLimit:12,globalLimit:64,rosterWorkers:1,globalWorkers:1},suggestions:[],orphans:[]}});
   if(url.pathname.endsWith("/runtime-control"))return runtimeDenied?route.fulfill({status:403,json:{}}):route.fulfill({json:view(team)});
   if(req.method()==="POST"&&url.pathname==="/api/teams/team-b/members"){
    const data=req.postDataJSON();writes.push(data);
    assert.equal(data.action,"add");assert.equal(data.newOnly,true);assert.deepEqual(data.identity,{incarnationId:team.incarnationId,leadSessionId:team.leadSessionId});
    return route.fulfill({json:{team:"team-b",action:"add",identity:mode==="unknown"?{...data.identity,incarnationId:"foreign"}:data.identity,ok:true,results:data.members.map(m=>({name:m.name,status:"spawned",agentId:"a-"+m.name,sessionId:"s-"+m.name}))}});
   }
   if(req.method()!=="GET")throw Error("Unexpected write "+url.pathname);
   return route.fulfill({status:503,json:{}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const nav=page.getByTestId("agent-teams-workspace-navigation");
   const members=nav.locator('[data-team-workspace-link="members"]');
   await members.waitFor();await members.click();
   const panel=page.getByTestId("team-direct-member-start"),opener=panel.getByRole("button",{name:"Start new members"});
   const names=panel.getByTestId("agent-teams-dispatch-member-names"),submit=panel.getByRole("button",{name:"Start members",exact:true});
   await opener.waitFor();await page.waitForFunction(()=>!document.querySelector('[data-testid="team-direct-member-start"] button')?.disabled);
   assert.equal(await page.locator('[data-kind="add-member"]').count(),0,"healthy team has no recommendation");
   await opener.focus();await page.keyboard.press("Enter");await names.waitFor();assert.ok(await names.evaluate(el=>document.activeElement===el));
   await names.fill("cancel-me");await page.keyboard.press("Escape");await names.waitFor({state:"detached"});
   assert.ok(await opener.evaluate(el=>document.activeElement===el));assert.equal(writes.length,0);
   await opener.click();await names.fill("QA");assert.ok(await submit.isDisabled(),"existing roster is not silently revived");
   await names.fill("fresh");await submit.click();await panel.locator('[data-member-status="spawned"]').waitFor();
   assert.equal(writes.length,1);
   for(const [locale,title] of [["zh-CN","启动新成员"],["zh-TW","啟動新成員"],["en","Start new members"]]){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);await panel.getByRole("button",{name:title,exact:true}).waitFor();
   }
   await panel.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1&&el.scrollWidth<=el.clientWidth+1));
   mode="unknown";await names.fill("uncertain");await submit.click();await panel.locator('[data-member-status="uncertain"]').waitFor();assert.equal(writes.length,2);
   await names.fill("UNCERTAIN");assert.ok(await submit.isDisabled(),"unknown name stays held");
   await panel.getByRole("button",{name:"Cancel",exact:true}).click();
   await opener.click();await names.fill("UNCERTAIN");assert.ok(await submit.isDisabled());
   await panel.getByRole("button",{name:"Cancel",exact:true}).click();
   // Paused runtime and a failed permission/readback must block new starts.
   Object.assign(team,{revision:2,status:"paused"});
   await page.waitForFunction(()=>document.querySelector('[data-testid="team-direct-member-start"] button')?.disabled===true);
   Object.assign(team,{revision:3,status:"running"});
   await page.waitForFunction(()=>document.querySelector('[data-testid="team-direct-member-start"] button')?.disabled===false);
   runtimeDenied=true;
   await page.waitForFunction(()=>document.querySelector('[data-testid="team-direct-member-start"] button')?.disabled===true);
   runtimeDenied=false;
   await page.waitForFunction(()=>document.querySelector('[data-testid="team-direct-member-start"] button')?.disabled===false);
   // A genuinely idle/no-ticket team has ended its automatic workbench
   // polling. Explicit readback checks roster without any POST and yields
   // an updated semantic frame for historical review.
   await panel.getByRole("button",{name:"Check team roster"}).click();
   await panel.waitFor();
   // Historical frames cannot mount the direct write surface.
   await page.locator(".agent-teams-timeline button").filter({hasText:/^Review history$/i}).click();
   await panel.waitFor({state:"detached"});
   await page.getByRole("button",{name:"Back to live"}).click();
   await panel.waitFor();await opener.click();await names.fill("uncertain");assert.ok(await submit.isDisabled(),"held identity survives replay remount");
   await panel.getByRole("button",{name:"Cancel",exact:true}).click();
   // A same-name team replacement has its own identity; old form cannot be submitted.
   await opener.click();await names.fill("old-draft");
   Object.assign(team,{incarnationId:"rebuilt",revision:1});
   await panel.getByRole("button",{name:"Check team roster"}).click();
   await names.waitFor({state:"detached"});
   assert.equal(writes.length,2);
   assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: no backlog, keyboard cancel, exact explicit start, held unknown/replay, paused/denied, same-name rebuild, three locales`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
