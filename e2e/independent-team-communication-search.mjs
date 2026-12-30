// Actual workbench communication search, retained snapshot only. No real team,
// user session, model, or mutation. Older rows are intentionally unmounted.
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
function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;return <AgentTeamsView teamName="red" onAbortLead={()=>window.__escaped++}/>;}
window.__escaped=0;
window.addEventListener("keydown",event=>{if(event.key==="Escape"&&!event.defaultPrevented&&!event.isComposing)window.__escaped++;});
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
const out="test-results/independent-team-communication-search";
await mkdir(out,{recursive:true});
function snapshot(seq,incarnation){
 const when=Date.now()+seq*1000;
 const projected=projectTeamWorkbench({teamName:"red",generatedAt:new Date(when).toISOString(),team:{
  name:"red",description:`Fixture workspace ${incarnation}`,createdAt:when-60000,leadAgentId:"lead",leadSessionId:"lead-session",members:[
   {agentId:"lead",name:"Lead",cwd:"",joinedAt:when-60000},{agentId:"qa",name:"QA",cwd:"",joinedAt:when-60000},
  ]},plan:{incarnationId:incarnation},lifecycle:{QA:{name:"QA",status:"running",sessionId:`qa-${incarnation}`}},
  runtimeTickets:[{id:"ship",subject:"Deployment review",status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[]},
   {id:"other",subject:"Other task",status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[]}]});
 const message=(id,from,to,text,taskId)=>({id,from,to,recipients:[to],kind:"direct",text,taskId,timestamp:new Date(when).toISOString()});
 // Oldest first on the wire; >40 recent messages keep the older target off-DOM.
 return {...projected,messagesTruncated:true,messages:[
  message("old","QA","Lead",`ＦＩＮＡＬ 交付 for ${incarnation}. Older retained evidence.`,"ship"),
  message("other","Lead","QA","Unrelated task message","other"),
  message("conflict","QA","Lead",JSON.stringify({type:"task_assignment",taskId:"other",subject:"Conflicting reference",hidden:"internal-marker"}),"ship"),
  ...Array.from({length:90},(_,i)=>message(`recent-${i}`,"Lead","QA",i===89?"Recent routine disclosure. "+"Long retained plain-text update. ".repeat(40):`Recent routine update number ${i}. No linked task.`)),
 ]};
}
const labels={
 en:{search:"Search retained messages",clear:"Clear message search",results:"Matching messages: 1",empty:"No messages match these filters.",filter:"Filter communication by task"},
 "zh-CN":{search:"搜索已保留的消息",clear:"清空消息搜索",results:"匹配 1 条消息",empty:"没有符合当前筛选的消息。",filter:"按任务筛选通信"},
 "zh-TW":{search:"搜尋已保留的訊息",clear:"清空訊息搜尋",results:"符合 1 則訊息",empty:"沒有符合目前篩選的訊息。",filter:"依任務篩選通訊"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.TEAM_COMM_WIDTH?[Number(process.env.TEAM_COMM_WIDTH)]:[1280,384,320];
 const themes=process.env.TEAM_COMM_THEME?[process.env.TEAM_COMM_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,384,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const colorScheme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  // Exercise the supported manual progressive-reveal fallback so the older
  // row reliably stays unmounted; no test scrolling or bulk reveal first.
  await page.addInitScript(()=>{window.IntersectionObserver=undefined;});
  const writes=[],errors=[],external=[];let seq=0,incarnation="first";
  page.on("pageerror",error=>errors.push(error.message));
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
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const communicationTrigger=width<=640?"agent-teams-workspace-communication":"agent-teams-communication-rail";
   const rail=page.getByTestId(communicationTrigger),pane=page.getByTestId("agent-teams-communication-pane");
   const feed=pane.getByTestId("agent-teams-communication"),old=feed.getByTestId("agent-teams-message-old");
   const search=feed.getByTestId("agent-teams-communication-search"),clear=feed.getByTestId("agent-teams-communication-clear-search");
   const result=feed.getByTestId("agent-teams-communication-search-results"),report=feed.getByTestId("agent-teams-filter-report"),assignment=feed.getByTestId("agent-teams-filter-assignment");
   const activate=async locator=>{await locator.focus();await page.keyboard.press("Enter");};
   await rail.waitFor();await activate(rail);await pane.waitFor();
   const disclosureRow=feed.getByTestId("agent-teams-message-recent-89");
   await disclosureRow.waitFor();
   const disclosureBody=disclosureRow.getByTestId("agent-teams-message-recent-89-body"),toggle=disclosureRow.getByTestId("agent-teams-message-recent-89-toggle");
   await toggle.waitFor();
   assert.equal(await disclosureBody.getAttribute("data-collapsed"),"true");
   assert.equal(await toggle.getAttribute("aria-expanded"),"false","keyboard disclosure exposes collapsed state");
   const controlledId=await toggle.getAttribute("aria-controls");
   assert.ok(controlledId);assert.equal(await disclosureBody.getAttribute("id"),controlledId);
   await activate(toggle);
   assert.equal(await disclosureBody.getAttribute("data-collapsed"),"false");
   assert.equal(await toggle.getAttribute("aria-expanded"),"true");
   assert.equal(await toggle.evaluate(el=>document.activeElement===el),true);
   assert.equal(await toggle.evaluate(el=>getComputedStyle(el).outlineStyle),"solid");
   assert.equal(await toggle.evaluate(el=>getComputedStyle(el).outlineWidth),"2px");
   await page.keyboard.press("Space");
   assert.equal(await disclosureBody.getAttribute("data-collapsed"),"true");
   assert.equal(await toggle.getAttribute("aria-expanded"),"false");
   assert.equal(await toggle.getAttribute("aria-controls"),controlledId);
   assert.equal(await toggle.evaluate(el=>document.activeElement===el),true);
   assert.equal(await old.count(),0,"older retained message is not mounted until searched");
   await feed.getByRole("searchbox",{name:labels.en.search}).waitFor({timeout:5000});
   await search.fill("FINAL 交付 QA deployment");
   await old.waitFor();
   assert.equal(await result.textContent(),labels.en.results);
   assert.equal(await report.getAttribute("data-count"),"1");
   assert.equal(await assignment.getAttribute("data-count"),"0");
   assert.equal(await feed.getByTestId("agent-teams-message-recent-89").count(),0);
   assert.equal(await feed.getByTestId("agent-teams-truncated").isVisible(),true,"search must not imply storage beyond retained data");
   // Category/task controls combine with the query rather than overwriting it.
   await assignment.click();await feed.getByTestId("agent-teams-empty").waitFor();
   assert.equal(await result.textContent(),"Matching messages: 0");
   await report.click();await old.waitFor();
   const taskPicker=feed.getByRole("combobox",{name:labels.en.filter});
   await taskPicker.click();await page.getByRole("option",{name:"Deployment review · #ship",exact:true}).click();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Filter communication by task");
   await old.waitFor();assert.equal(await result.textContent(),labels.en.results);
   // Read-only drill-down returns to the exact matching participant DOM,
   // with both selectors and query intact.
   const participant=old.getByTestId("agent-teams-message-old-from");
   await participant.evaluate(el=>{el.dataset.originalSearchTrigger="true";});
   await activate(participant);
   const inspector=page.getByTestId("agent-teams-member-inspector");await inspector.waitFor();
   await inspector.locator("header button").first().focus();await page.keyboard.press("Escape");
   await inspector.waitFor({state:"detached"});await pane.waitFor();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("data-original-search-trigger")==="true");
   assert.equal(await search.inputValue(),"FINAL 交付 QA deployment");
   assert.equal(await report.getAttribute("aria-pressed"),"true");assert.match(await taskPicker.textContent(),/Deployment review/);
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await feed.getByRole("searchbox",{name:copy.search,exact:true}).waitFor();
    await feed.getByText(copy.results,{exact:true}).waitFor();
    await feed.getByRole("button",{name:copy.clear,exact:true}).waitFor();
    const box=await search.boundingBox(),button=await clear.boundingBox();
    assert.ok(box.x>=0&&box.x+box.width<=width+1,JSON.stringify(box));
    assert.ok(button.x>=0&&button.x+button.width<=width+1,JSON.stringify(button));
    if(width<=384){assert.ok(box.height>=44);assert.ok(button.height>=44&&button.width>=44);}
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await feed.getByRole("searchbox",{name:labels.en.search,exact:true}).waitFor();
   await search.focus();
   await search.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true,isComposing:true})));
   assert.equal(await search.inputValue(),"FINAL 交付 QA deployment");
   assert.equal(await pane.isVisible(),true);
   await page.keyboard.press("Escape");
   await page.waitForFunction(()=>document.querySelector('[data-testid="agent-teams-communication-search"]')?.value==="");
   assert.equal(await search.evaluate(el=>el===document.activeElement),true);
   assert.equal(await pane.isVisible(),true);assert.equal(await result.count(),0);
   assert.equal(await report.getAttribute("aria-pressed"),"true");assert.match(await taskPicker.textContent(),/Deployment review/);
   await search.fill("no-such-retained-evidence");
   await feed.getByText(labels.en.empty,{exact:true}).waitFor();
   assert.equal(await result.textContent(),"Matching messages: 0");
   await activate(clear);
   await page.waitForFunction(()=>document.querySelector('[data-testid="agent-teams-communication-search"]')?.value==="");
   assert.equal(await search.evaluate(el=>el===document.activeElement),true);
   // Reset selectors and ensure hidden protocol data cannot become a search
   // result, nor can a conflicting task reference acquire a task link.
   await feed.getByTestId("agent-teams-filter-all").click();
   await taskPicker.click();await page.getByRole("option",{name:"All tasks",exact:true}).click();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Filter communication by task");
   await search.fill("internal-marker");await feed.getByTestId("agent-teams-empty").waitFor();
   assert.equal(await result.textContent(),"Matching messages: 0");
   await search.fill("deployment review");await old.waitFor();
   assert.equal(await feed.getByTestId("agent-teams-message-conflict").count(),0);
   // New incarnation with same message IDs cannot inherit old query/DOM.
   incarnation="second";
   await page.getByText("Fixture workspace second",{exact:true}).waitFor();
   await pane.waitFor({state:"detached"});await rail.waitFor();await activate(rail);await pane.waitFor();
   await search.waitFor();assert.equal(await search.inputValue(),"");
   assert.equal(await result.count(),0);
   await search.fill("FINAL 交付 second");await old.waitFor();
   assert.equal(await old.getByTestId("agent-teams-message-old-from").getAttribute("data-original-search-trigger"),null);
   await search.focus();await page.keyboard.press("Escape");
   await page.waitForFunction(()=>document.querySelector('[data-testid="agent-teams-communication-search"]')?.value==="");
   await page.keyboard.press("Escape");await pane.waitFor({state:"detached"});
   await page.waitForFunction(id=>document.activeElement===document.querySelector(`[data-testid="${id}"]`),communicationTrigger);
   assert.equal(await page.evaluate(()=>window.__escaped),0);
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: retained unmounted search, combined selectors, exact drill-down, IME/Escape, three locales, new incarnation, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
