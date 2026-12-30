// Real workbench mounted against isolated GET fixtures. No provider or writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile} from "node:fs/promises";
import {build} from "esbuild";
import {createJiti} from "jiti";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const {projectTeamWorkbench}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-swimlane.ts");
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {AgentTeamsView} from "./components/AgentTeams/AgentTeamsView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 return <AgentTeamsView teamName="red" onRequestClose={()=>window.__closed++}/>;
}
window.__closed=0;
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
const out="test-results/independent-team-workspace-navigation";
await mkdir(out,{recursive:true});
function snapshot(seq,incarnation,renameTask=false){
 const when=1700000000000+seq*1000;
 const members=[{agentId:"lead",name:"Lead",cwd:"",joinedAt:when-60000},...Array.from({length:6},(_,i)=>({agentId:"worker-"+i,name:"Worker "+(i+1),cwd:"",joinedAt:when-60000}))];
 const projected=projectTeamWorkbench({teamName:"red",generatedAt:new Date(when).toISOString(),team:{
  name:"red",description:"Verify the fixture changes and hand off a reviewed result.",createdAt:when-60000,leadAgentId:"lead",leadSessionId:"lead-session",members},
  plan:{incarnationId:incarnation},lifecycle:{"Worker 1":{name:"Worker 1",status:"running",sessionId:"worker-session"}},
  runtimeTickets:Array.from({length:8},(_,i)=>({id:"task-"+i,subject:renameTask&&i===7?"Renamed review task":"Fixture task "+(i+1),status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,dependsOn:i>0?["task-"+(i-1)]:[],assignments:i===0?[{id:"assignment-0",assignee:"Worker 1",status:"running",createdAt:when-2000,updatedAt:when}]:[]}))});
 return {...projected,messages:[{id:"m1",from:"Lead",to:"Worker 1",recipients:["Worker 1"],kind:"direct",text:"Fixture communication",timestamp:new Date(when).toISOString()}]};
}
const copies={
 en:["Team workspace sections","Overview","Tasks","Members","Activity","Settings","Communication"],
 "zh-CN":["团队工作区导航","概览","任务","成员","活动","设置","通信流"],
 "zh-TW":["團隊工作區導覽","概覽","任務","成員","活動","設定","通訊流"],
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.TEAM_NAV_WIDTH?[Number(process.env.TEAM_NAV_WIDTH)]:[1280,390,320];
 const themes=process.env.TEAM_NAV_THEME?[process.env.TEAM_NAV_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)),"invalid team navigation viewport/theme");
 for(const width of widths)for(const colorScheme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],external=[];let seq=0,incarnation="first",renameTask=false;
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(url.pathname);return route.abort();}
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",memberCount:7,createdAt:"2024-01-01"}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot(++seq,incarnation,renameTask)});
   return route.fulfill({status:503,json:{error:"Unavailable in isolated fixture"}});
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const nav=page.getByTestId("agent-teams-workspace-navigation");
   await nav.waitFor();
   const link=id=>nav.locator(`[data-team-workspace-link="${id}"]`);
   const section=id=>page.locator(`[data-team-workspace-section="${id}"]`);
   const scroller=nav.locator(".agent-teams-workspace-nav-scroll");
   const communication=nav.getByTestId("agent-teams-workspace-communication");
   const inside=async (body,container)=>{
    const outer=await container.boundingBox(),inner=await body.boundingBox();
    return Boolean(outer&&inner&&inner.x>=outer.x-1&&inner.x+inner.width<=outer.x+outer.width+1);
   };
   const card=page.locator('[data-ticket-id="task-0"][role="button"]');
   await card.waitFor({state:"attached"});
   await card.evaluate(el=>el.dataset.fixtureRetained="yes");
   // Inspect Chrome's real accessibility tree, not just HTML attributes:
   // the explicit card button name must also convey visible workload/progress
   // to a reader that cannot see the nested badge and segmented bar.
   const cdp=await page.context().newCDPSession(page);
   const ax=async selector=>{
     const {root}=await cdp.send("DOM.getDocument");
     const {nodeId}=await cdp.send("DOM.querySelector",{nodeId:root.nodeId,selector});
     const {nodes}=await cdp.send("Accessibility.getPartialAXTree",{nodeId,fetchRelatives:false});
     return nodes[0];
   };
   try {
     const member=await ax('[data-member-id="worker-0"] button.agent-teams-formation-hit');
     assert.equal(member.role.value,"button");assert.equal(member.name.value,"Worker 1 · Working");
     assert.match(member.description?.value??"",/0\/1 tasks done/,"member's visible completed/total ratio is announced");
     assert.match(member.description?.value??"",/1 running/,"member's visible workload badge is announced");
     const idle=await ax('[data-member-id="worker-1"] button.agent-teams-formation-hit');
     assert.match(idle.description?.value??"",/Idle · no backlog/);
   } finally {await cdp.detach();}
   const jump=async id=>{
    const target=link(id);
    await target.scrollIntoViewIfNeeded();await target.focus();await page.keyboard.press("Enter");
    await page.waitForFunction(id=>document.activeElement?.getAttribute("data-team-workspace-section")===id,id);
    await page.waitForFunction(id=>document.querySelector(`[data-team-workspace-link="${id}"]`)?.getAttribute("aria-current")==="location",id);
    const box=await section(id).boundingBox(),navBox=await nav.boundingBox();
    assert.ok(box.y+box.height>=navBox.y+navBox.height-2,JSON.stringify({id,box,navBox}));
   };
   const geometry=await scroller.evaluate(el=>({scroll:el.scrollWidth,client:el.clientWidth}));
   const dockRail=page.getByTestId("agent-teams-communication-rail");
   const shellWidth=await page.locator(".agent-teams-shell").evaluate(el=>el.getBoundingClientRect().width);
   if(width<=640){
     assert.equal(await dockRail.count(),0,"mobile sticky communication must reclaim the duplicate 44px rail");
     assert.ok(shellWidth>=width-2,"closed drawer must leave the mobile workbench full width: "+shellWidth);
   }else{
     assert.ok(await dockRail.isVisible(),"desktop communication dock retains its real rail");
     assert.ok(shellWidth<width-40);
   }
   if(width<=390){
    assert.ok(geometry.scroll>geometry.client,"mobile nav is horizontally scrollable");
    assert.ok(await inside(communication,nav),"Communication is always reachable without swiping past all team sections");
    assert.ok((await communication.boundingBox()).height>=44);
    for(const id of ["overview","tasks","members","activity","settings"]){
     const box=await link(id).boundingBox();assert.ok(box.height>=44,JSON.stringify({id,box}));
    }
   }
   for(const [locale,copy] of Object.entries(copies)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await page.waitForFunction(label=>document.querySelector('[data-testid="agent-teams-workspace-navigation"]')?.getAttribute("aria-label")===label,copy[0]);
    const values=await nav.locator("button.agent-teams-workspace-link > span:first-of-type").allTextContents();
    assert.deepEqual(values,copy.slice(1));
    assert.equal(await communication.getAttribute("aria-label"),copy.at(-1));
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await jump("overview");
   const shell=page.locator(".agent-teams-shell");
   // A new keyboard-focus navigation can occur before the sticky second
   // alignment frame. It must preserve the vertical scroll at that moment.
   const immediateKeyboard=await link("overview").evaluate(button=>{
     const el=button.closest(".agent-teams-shell");el.scrollTop=0;button.click();
     const before=el.scrollTop;
     button.focus({preventScroll:true});
     button.dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true,cancelable:true}));
     return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({before,after:el.scrollTop}))));
   });
   assert.equal(immediateKeyboard.after,immediateKeyboard.before,`keyboard focus supersedes queued sticky alignment: ${JSON.stringify(immediateKeyboard)}`);
   await jump("overview");
   // The explicit jump's two finite alignment frames must complete before
   // measuring a new independent keyboard navigation. No scroll tolerance.
   const settledAlignment=await shell.evaluate(el=>{
     const before=el.scrollTop;
     return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve({before,after:el.scrollTop}))));
   });
   if(settledAlignment.before!==settledAlignment.after) console.log(`Sticky alignment settled ${settledAlignment.before} → ${settledAlignment.after}`);
   const beforeKeyboard=settledAlignment.after;
   await link("overview").focus();await page.keyboard.press("End");
   assert.equal(await communication.evaluate(el=>document.activeElement===el),true);
   assert.equal(await communication.getAttribute("aria-pressed"),"false");
   await page.keyboard.press("ArrowLeft");
   assert.equal(await link("settings").evaluate(el=>document.activeElement===el),true);
   assert.ok(await inside(link("settings"),scroller));
   assert.equal(await shell.evaluate(el=>el.scrollTop),beforeKeyboard);
   await page.keyboard.press("Home");
   assert.equal(await link("overview").evaluate(el=>document.activeElement===el),true);
   // Explicit navigation schedules one alignment frame. Simulate the reader
   // scrolling immediately, before that frame runs; it must not overwrite
   // newer viewport intent. Then reveal the actual settings chip horizontally.
   await link("overview").evaluate(button=>{
    button.click();
    const element=button.closest(".agent-teams-shell");
    element.scrollTop=element.scrollHeight;
   });
   await page.waitForFunction(()=>document.querySelector('[data-team-workspace-link="settings"]')?.getAttribute("aria-current")==="location");
   await page.waitForFunction(()=>{const link=document.querySelector('[data-team-workspace-link="settings"]'),scroller=link?.parentElement;const a=link?.getBoundingClientRect(),b=scroller?.getBoundingClientRect();return a&&b&&a.left>=b.left-1&&a.right<=b.right+1});
   assert.equal(await section("overview").evaluate(el=>document.activeElement===el),true);
   assert.ok(await inside(communication,nav));
   await jump("tasks");
   const locator=page.getByTestId("agent-teams-task-locator");
   await locator.waitFor({timeout:5000});
   const taskQuery=locator.getByRole("searchbox");
   assert.equal(await taskQuery.getAttribute("aria-label"),"Find tasks");
   await taskQuery.fill("task-7");
   const result=locator.locator('[data-task-locator-result="task-7"]');
   await result.waitFor();
   assert.match(await result.innerText(),/Fixture task 8/);
   assert.match(await result.innerText(),/Blocked/);
   assert.equal(await card.getAttribute("data-fixture-retained"),"yes","task locator never filters or remounts DAG");
   await taskQuery.press("ArrowDown");
   assert.equal(await result.evaluate(el=>document.activeElement===el),true);
   await page.keyboard.press("Enter");
   const detail=page.getByTestId("agent-teams-task-detail");
   await detail.waitFor();
   assert.equal(await detail.getAttribute("data-task-id"),"task-7");
   await page.keyboard.press("Escape");await detail.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.activeElement?.getAttribute("data-task-locator-result")==="task-7");
   assert.equal(await taskQuery.inputValue(),"task-7");
   await page.keyboard.press("Escape");
   assert.equal(await taskQuery.evaluate(el=>document.activeElement===el),true);
   await taskQuery.fill("Worker 1");
   await locator.locator('[data-task-locator-result="task-0"]').waitFor();
   assert.equal(await locator.locator("[data-task-locator-result]").count(),1);
   await taskQuery.fill("no-such-task-in-fixture");
   assert.equal(await locator.locator("[data-task-locator-result]").count(),0);
   assert.match(await locator.getByRole("status").innerText(),/No matching tasks/);
   await taskQuery.press("Escape");assert.equal(await taskQuery.inputValue(),"");
   // A normal read-only snapshot refresh may rename a currently focused
   // result so it no longer matches the query. Keep keyboard users in
   // their search instead of dropping focus to the body.
   await taskQuery.fill("Fixture task 8");
   await result.waitFor();await taskQuery.press("ArrowDown");
   assert.equal(await result.evaluate(el=>document.activeElement===el),true);
   renameTask=true;
   await result.waitFor({state:"detached"});
   assert.equal(await taskQuery.inputValue(),"Fixture task 8");
   assert.equal(await taskQuery.evaluate(el=>document.activeElement===el),true,"a removed focused result returns focus to the search field");
   assert.match(await locator.getByRole("status").innerText(),/No matching tasks/);
   await link("tasks").focus();renameTask=false;
   await result.waitFor();
   assert.equal(await link("tasks").evaluate(el=>document.activeElement===el),true,"background results must not steal focus");
   await taskQuery.fill("task-7");
   await page.screenshot({path:`${out}/${width}-${colorScheme}-tasks.png`});
   await jump("members");
   await jump("activity");
   assert.equal(await section("activity").locator(".agent-teams-activity-details").evaluate(el=>el.open),true);
   await jump("settings");
   assert.equal(await section("settings").locator(".agent-teams-admin-group").evaluate(el=>el.open),true);
   await jump("tasks");
   assert.equal(await card.getAttribute("data-fixture-retained"),"yes","task board stays mounted");
   await communication.scrollIntoViewIfNeeded();await communication.focus();await page.keyboard.press("Enter");
   const pane=page.getByTestId("agent-teams-communication-pane");
   await pane.waitFor();
   assert.equal(await communication.getAttribute("aria-pressed"),"true");
   await pane.getByRole("button",{name:"Close communication feed"}).click();
   await pane.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.activeElement===document.querySelector('[data-testid="agent-teams-workspace-communication"]'));
   await jump("overview");
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   await page.screenshot({path:`${out}/${width}-${colorScheme}-overview.png`});
   await jump("settings");
   incarnation="second";
   await page.waitForFunction(()=>document.querySelector('[data-team-workspace-link="overview"]')?.getAttribute("aria-current")==="location");
   assert.ok(await page.locator(".agent-teams-shell").evaluate(el=>el.scrollTop)<=1,"new incarnation resets section scroll, not stale active");
   await page.waitForFunction(()=>{const link=document.querySelector('[data-team-workspace-link="overview"]'),scroller=link?.parentElement;const a=link?.getBoundingClientRect(),b=scroller?.getBoundingClientRect();return a&&b&&a.left>=b.left-1&&a.right<=b.right+1});
   assert.equal(await taskQuery.inputValue(),"","a newly observed team incarnation cannot retain the old task query");
   assert.ok(await inside(communication,nav));
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   console.log(`${width}/${colorScheme}: three locales, keyboard navigation, mounted board, real comm return, scope reset, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
