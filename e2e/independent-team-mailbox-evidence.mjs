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
const out="test-results/independent-team-mailbox-evidence";
await mkdir(out,{recursive:true});
function snapshot(seq,incarnation){
 const when=1700000000000+seq*1000;
 const members=[{agentId:"lead",name:"Lead",cwd:"",joinedAt:when-60000},...Array.from({length:6},(_,i)=>({agentId:"worker-"+i,name:"Worker "+(i+1),cwd:"",joinedAt:when-60000}))];
 const projected=projectTeamWorkbench({teamName:"red",generatedAt:new Date(when).toISOString(),team:{
  name:"red",description:"Verify the fixture changes and hand off a reviewed result.",createdAt:when-60000,leadAgentId:"lead",leadSessionId:"lead-session",members},
  plan:{incarnationId:incarnation},lifecycle:{"Worker 1":{name:"Worker 1",status:"running",sessionId:"worker-session"}},
  runtimeTickets:Array.from({length:8},(_,i)=>({id:"task-"+i,subject:"Fixture task "+(i+1),status:"open",createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[]}))});
 return {...projected,messages:[{id:"m1",from:"Lead",to:"Worker 1",recipients:["Worker 1"],kind:"direct",text:"Fixture communication",timestamp:new Date(when).toISOString()}]};
}
const incarnations=["a".repeat(64),"b".repeat(64)];
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,390,320])for(const colorScheme of ["light","dark"]){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],external=[];let seq=0,incarnation=incarnations[0],mode="held",reads=0;
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(url.pathname);return route.abort();}
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",memberCount:7,createdAt:"2024-01-01"}]}});
   if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot(++seq,incarnation)});
   if(url.pathname.endsWith("/mailbox-evidence")){
    reads++;
    assert.equal(url.pathname,"/api/teams/red/mailbox-evidence");
    assert.equal(url.searchParams.get("incarnationId"),incarnation);
    assert.equal(url.searchParams.get("leadSessionId"),"lead-session");
    const row={reference:"d".repeat(64),recipient:"worker-fixture",messageAt:"2024-01-01T00:00:00.000Z",state:"wake-unconfirmed",origin:"unbound-mailbox"};
    if(mode==="bad")return route.fulfill({json:{schemaVersion:1,teamId:"foreign",incarnationId:incarnation,revision:"c".repeat(64),total:1,rows:[row]}});
    if(mode==="failed")return route.fulfill({status:503,json:{code:"mailbox_evidence_unavailable"}});
    return route.fulfill({json:{schemaVersion:1,teamId:"red",incarnationId:incarnation,revision:"c".repeat(64),total:mode==="empty"?0:1,rows:mode==="empty"?[]:[row]}});
   }
   return route.fulfill({status:503,json:{error:"Unavailable in isolated fixture"}});
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const nav=page.getByTestId("agent-teams-workspace-navigation");
   await nav.waitFor();
   const activity=nav.locator('[data-team-workspace-link="activity"]');
   await activity.scrollIntoViewIfNeeded();await activity.focus();await page.keyboard.press("Enter");
   const panel=page.getByTestId("team-mailbox-evidence");
   await panel.waitFor();
   assert.equal(reads,0,"collapsed read-only evidence does not query");
   const summary=panel.locator("summary");
   await summary.scrollIntoViewIfNeeded();await summary.focus();await page.keyboard.press("Enter");
   await panel.getByText("Mailbox: worker-fixture",{exact:true}).waitFor();
   await panel.getByText("Wake unconfirmed",{exact:true}).waitFor();
   await panel.getByText("Original worker/session not verified",{exact:true}).waitFor();
   assert.equal(reads,1);
   for(const [locale,title,state] of [["zh-CN","邮箱唤醒未确认","唤醒未确认"],["zh-TW","信箱喚醒未確認","喚醒未確認"],["en","Unconfirmed mailbox wake","Wake unconfirmed"]]){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await panel.getByText(title,{exact:true}).waitFor();
    await panel.getByText(state,{exact:true}).waitFor();
   }
   assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1&&el.scrollWidth<=el.clientWidth+1));
   await panel.scrollIntoViewIfNeeded();
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   const refresh=panel.getByRole("button",{name:"Refresh evidence"});
   mode="bad";await refresh.click();
   await panel.getByText(/Mailbox evidence could not be verified/).waitFor();
   assert.equal(await panel.getByText("Mailbox: worker-fixture",{exact:true}).count(),0);
   mode="failed";await refresh.click();
   await panel.getByText(/Mailbox evidence could not be verified/).waitFor();
   mode="empty";await refresh.click();
   await panel.getByText(/No held wake marker was found/).waitFor();
   mode="held";await refresh.click();
   await panel.getByText("Mailbox: worker-fixture",{exact:true}).waitFor();
   // Live review must stay separate from the historical frame. The existing
   // poll produced several frames during explicit readback.
   const replay=page.locator(".agent-teams-timeline button").filter({hasText:/^Review history$/i});
   await replay.click();
   await page.getByText("Replay is read-only.",{exact:false}).waitFor();
   assert.equal(await panel.getByText("Mailbox: worker-fixture",{exact:true}).count(),0);
   await panel.locator("summary").click();
   await panel.getByText("Live mailbox evidence is unavailable in this context.",{exact:true}).waitFor();
   assert.equal(reads,5,"historical disclosure cannot query the live mailbox");
   await page.getByRole("button",{name:"Back to live"}).click();
   await page.waitForFunction(()=>document.querySelector('[data-testid="team-mailbox-evidence"]')?.open===false);
   await panel.locator("summary").click();
   await panel.getByText("Mailbox: worker-fixture",{exact:true}).waitFor();
   // Team reincarnation invalidates the mounted disclosure and old receipt.
   incarnation=incarnations[1];
   await page.waitForFunction(()=>document.querySelector('[data-testid="team-mailbox-evidence"]')?.open===false);
   assert.equal(await panel.getByText("Mailbox: worker-fixture",{exact:true}).count(),0);
   assert.equal(reads,6,"no automatic polling or repeated dispatch");
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
   console.log(`${width}/${colorScheme}: scoped live evidence, held/empty/unavailable, exact query, three locales, reincarnation reset, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
