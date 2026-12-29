// Actual workbench/Needs You/Inspector, isolated projected snapshots and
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
function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;return <AgentTeamsView teamName="red" onAbortLead={()=>window.__abort++}/>;}
window.__abort=0;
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
const out="test-results/independent-team-member-remove";
await mkdir(out,{recursive:true});
function snapshot(seq,healthy=false,failure="Fixture failure",incarnation="first",leadSessionId="leader-session"){
 const when=Date.now()+seq;
 return projectTeamWorkbench({teamName:"red",generatedAt:new Date(when).toISOString(),team:{
  name:"red",description:"Fixture outcome",createdAt:when-60000,leadAgentId:"lead",leadSessionId,members:[
   {agentId:"lead",name:"Lead",cwd:"",joinedAt:when-60000},{agentId:"qa",name:"QA",cwd:"",joinedAt:when-60000}
  ]},plan:{incarnationId:incarnation},lifecycle:{QA:healthy
   ? {name:"QA",status:"running",sessionId:"observed-recovered",circuitBroken:false}
   : {name:"QA",status:"aborted",lastError:failure,circuitBroken:true,consecutiveFailures:3}},
  runtimeTickets:[{id:"task",subject:"Fixture task has a missing dependency",status:"open",createdBy:"Lead",createdAt:when-5000,updatedAt:when,dependsOn:["missing"],assignments:[]}]});
}
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,384,320].filter(width=>!process.env.E2E_MEMBER_REMOVE_WIDTH||String(width)===process.env.E2E_MEMBER_REMOVE_WIDTH);
 const schemes=["light","dark"].filter(scheme=>!process.env.E2E_MEMBER_REMOVE_THEME||scheme===process.env.E2E_MEMBER_REMOVE_THEME);
 const repeats=Number(process.env.E2E_MEMBER_REMOVE_REPEATS||1);
 assert.ok(widths.length&&schemes.length&&Number.isSafeInteger(repeats)&&repeats>=1&&repeats<=5,"invalid local repeat selection");
 for(let repeat=0;repeat<repeats;repeat++)for(const width of widths)for(const colorScheme of schemes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  await page.addInitScript(()=>{
   // Deterministically reproduce a slow browser frame on inspector open.
   // Only this isolated fixture delays rAF while the inspector is mounted.
   const request=window.requestAnimationFrame.bind(window),cancel=window.cancelAnimationFrame.bind(window);
   const held=new Map();let id=0;
   window.__holdInspectorFrames=false;
   window.__heldInspectorFrames=()=>held.size;
   window.requestAnimationFrame=callback=>{
    if(!window.__holdInspectorFrames||!document.querySelector('[data-testid="agent-teams-member-inspector"]'))return request(callback);
    const key=--id;held.set(key,callback);return key;
   };
   window.cancelAnimationFrame=key=>{if(!held.delete(key))cancel(key);};
   window.__releaseInspectorFrames=()=>{
    window.__holdInspectorFrames=false;const pending=[...held.values()];held.clear();
    for(const cb of pending)cb(performance.now());
   };
  });

  page.setDefaultTimeout(12_000);
  const writes=[],errors=[];let seq=0,incarnation="red",leadSessionId="leader-session",ack=false,healthy=false,reads=0;
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base)return route.abort();
   if(!url.pathname.startsWith("/api/"))return route.continue();
   if(req.method()!=="GET"){
    const sent=req.postDataJSON();writes.push({method:req.method(),path:url.pathname,body:sent});
    if(url.pathname!=="/api/teams/red/members"||sent.action!=="remove")return route.abort();
    return route.fulfill({status:200,json:{team:"red",action:"remove",ok:true,
      identity:ack?sent.identity:{...sent.identity,leadSessionId:"wrong"},results:[{...sent.targets[0],status:"removed"}]}});
   }
   if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2}]}});
   if(url.pathname.endsWith("/workbench")){reads++;return route.fulfill({json:snapshot(++seq,healthy,"Fixture failure",incarnation,leadSessionId)});}
   return route.fulfill({status:503,json:{error:"Unavailable in fixture"}});
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const queue=page.getByTestId("agent-teams-needs-you");
   const issue=queue.locator('[data-attention-kind="circuit_broken"]');
   const inspect=()=>issue.getByRole("button",{name:"Inspect",exact:true});
   const inspector=page.getByTestId("agent-teams-member-inspector");
   const remove=inspector.getByTestId("agent-teams-member-remove"),confirm=inspector.getByTestId("agent-teams-confirm-remove");
   const open=async()=>{await inspect().focus();await page.keyboard.press("Enter");await inspector.waitFor();};
   await open();assert.equal(await remove.getAttribute("aria-disabled"),"true");
   await remove.focus();await page.keyboard.press("Enter");assert.equal(await confirm.count(),0);assert.equal(writes.length,0);
   incarnation="first";
   await page.keyboard.press("Escape");await inspector.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] button[aria-disabled]')?.getAttribute("aria-disabled")==="false");
   await open();await remove.scrollIntoViewIfNeeded();
   await remove.focus();await page.keyboard.press("Enter");await confirm.waitFor();
   assert.equal(writes.length,0);
   const localized={en:["Confirm removal","Cancel"],"zh-CN":["确认移除","取消"],"zh-TW":["確認移除","取消"]};
   for(const [locale,labels] of Object.entries(localized)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await inspector.getByRole("button",{name:labels[0],exact:true}).waitFor();
    const rect=await confirm.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width+1,JSON.stringify(rect));
    if(width<=384)assert.ok(rect.height>=44,JSON.stringify(rect));
    await confirm.scrollIntoViewIfNeeded();await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));await inspector.getByRole("button",{name:"Cancel",exact:true}).focus();
   await page.keyboard.press("Enter");await confirm.waitFor({state:"detached"});
   assert.equal(await remove.evaluate(el=>document.activeElement===el),true);assert.equal(writes.length,0);
   await remove.focus();await page.keyboard.press("Enter");await confirm.focus();await page.keyboard.press("Enter");
   await inspector.getByText("Removal of QA unconfirmed.",{exact:false}).waitFor();assert.equal(writes.length,1);
   assert.deepEqual(writes[0],{method:"POST",path:"/api/teams/red/members",body:{action:"remove",names:["QA"],identity:{incarnationId:"first",leadSessionId:"leader-session"},targets:[{name:"QA",memberId:"qa",expectedSessionId:null}]}});
   await remove.focus();await page.keyboard.press("Enter");assert.equal(await confirm.count(),0);
   await inspector.getByTestId("agent-teams-member-revive").focus();await page.keyboard.press("Enter");assert.equal(writes.length,1);
   const before=reads;
   const check=inspector.getByRole("button",{name:"Check status",exact:true}).last();
   await check.focus();
   await Promise.all([page.waitForResponse(r=>new URL(r.url()).pathname.endsWith("/workbench")&&r.request().method()==="GET"),check.click()]);
   assert.ok(reads>before);
   await inspector.getByText("Removal of QA unconfirmed.",{exact:false}).waitFor();
   await inspector.getByRole("button",{name:"Check status",exact:true}).last().focus();
   await page.keyboard.press("Escape");await inspector.waitFor({state:"detached"});
   await page.getByTestId("agent-teams-remove-summary").getByText("Removal of QA unconfirmed.",{exact:false}).waitFor();
   await issue.getByRole("button",{name:"Reset & revive",exact:true}).focus();await page.keyboard.press("Enter");assert.equal(writes.length,1);
   await page.getByRole("button",{name:"Review history",exact:true}).click();
   await page.getByText("Replay is read-only.",{exact:false}).waitFor();assert.equal(await page.getByTestId("agent-teams-remove-summary").count(),0);
   // Return to live and replace the incarnation. Old unknown receipt must not leak.
   await page.getByRole("button",{name:"Back to live",exact:true}).click();
   incarnation="second";ack=true;
   await page.waitForFunction(()=>document.querySelector('[data-attention-kind="circuit_broken"] button[aria-disabled]')?.getAttribute("aria-disabled")==="false");
   // Wait for the actual new incarnation, not just a visible reused row or
   // a stale action state. Delay the focus frame until Remove already owns
   // focus, then verify that the frame cannot override that intentional focus.
   await page.evaluate(()=>window.__holdInspectorFrames=true);
   await open();
   await page.waitForFunction(()=>document.querySelector('[data-testid="agent-teams-member-inspector"]')?.dataset.teamIncarnationId==="second",null,{polling:100});
   assert.equal(await remove.getAttribute("aria-disabled"),"false");
   await page.waitForFunction(()=>window.__heldInspectorFrames()>0,null,{polling:100});
   await remove.focus();
   assert.equal(await remove.evaluate(el=>document.activeElement===el),true);
   await page.evaluate(()=>window.__releaseInspectorFrames());
   assert.equal(await remove.evaluate(el=>document.activeElement===el),true,"late panel focus must not steal Remove focus");
   await page.keyboard.press("Enter");await confirm.waitFor();
   assert.equal(writes.length,1,"opening confirmation must not issue mutation");
   await confirm.focus();await page.keyboard.press("Enter");
   await inspector.getByText("Removal of QA confirmed by server.",{exact:false}).waitFor();assert.equal(writes.length,2);
   assert.equal(writes[1].body.identity.incarnationId,"second");
   assert.equal(await remove.getAttribute("aria-disabled"),"true");
   assert.deepEqual(errors,[]);assert.equal(await page.evaluate(()=>window.__abort),0);
   console.log(`${width}/${colorScheme}: three-locale confirmation, cancellation, exact receipts and independent unknown lock passed`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
