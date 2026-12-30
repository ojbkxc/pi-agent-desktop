// The real conversation strip, scoped polling hook, mounted ChatInput and
// return-focus hook in an isolated browser. Model calls are never sent.
// The workbench overlay is the actual component; AppShell wiring is covered by
// AppShell.agent-teams-wiring.test.mjs.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import {createJiti} from "jiti";
import { pinLocale } from "./helpers/locale.mjs";

const {projectTeamWorkbench}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-swimlane.ts");
const source = `
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {AgentTeamStrip} from "./components/AgentTeams/AgentTeamStrip";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {AgentTeamsView} from "./components/AgentTeams/AgentTeamsView";
import {useActiveTeamStrip} from "./hooks/useActiveTeamStrip";
import {useTeamWorkbenchReturnFocus} from "./hooks/useTeamWorkbenchReturnFocus";
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [session,setSession]=useState("one");
 const [refresh,setRefresh]=useState(0);
 const [team,setTeam]=useState(null);
 const state=useActiveTeamStrip(session,refresh,0,team===null);
 const {rememberTeamOpener,requestTeamReturnFocus}=useTeamWorkbenchReturnFocus(session,team!==null);
 window.refreshTeam=()=>setRefresh(x=>x+1);
 window.switchSession=s=>{setTeam(null);setSession(s)};
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"hidden"}}>
 <section inert={team!==null} aria-hidden={team!==null||undefined} style={{minHeight:0,flex:1,display:"flex",flexDirection:"column"}}>
 <div style={{padding:"0 16px"}}>
 {(state.phase!=="none"||state.error)&&<AgentTeamStrip snapshot={state.snapshot} phase={state.phase} progress={state.progress} error={state.error} verifying={state.verifying} compact={innerWidth<=640} sourceSessionId={session}
 onOpen={(trigger,identity,focusAttention)=>{rememberTeamOpener(trigger);setTeam({identity,focusAttention});window.__opened.push({identity,focusAttention})}}/>}
 </div>
 <div style={{flex:1}}>Existing conversation · {session}</div>
 <ChatInput draftKey={session} chatOnly isStreaming={true} onAbort={()=>window.__abort++}
 onSend={()=>window.__send++} onSteer={()=>window.__send++} onFollowUp={()=>window.__send++}
 thinkingLevel="high" onThinkingLevelChange={()=>{}} onToolPresetChange={()=>{}} toolPreset="configured"
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]}/>
 </section>
 {team!==null&&<AgentTeamsView teamName={team.identity.teamId} expectedOpeningIdentity={team.identity} focusAttentionOnOpen={team.focusAttention} sourceSessionId={session}
 onRequestClose={()=>{requestTeamReturnFocus();setTeam(null)}}/>}
 </main>
}
window.__opened=[];window.__abort=0;window.__send=0;
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const createdAt=1700000000000;
const snapshot=(incarnationId="alpha-1",attention=true,leadSessionId="one",completedEvidence=true)=>projectTeamWorkbench({
 teamName:"alpha",generatedAt:new Date().toISOString(),team:{name:"Alpha team: migration and long-running review",createdAt,leadAgentId:"lead",leadSessionId,
 members:[{agentId:"lead",name:"Lead",cwd:"",joinedAt:createdAt},...Array.from({length:5},(_,i)=>({agentId:"worker-"+i,name:"Worker "+i,cwd:"",joinedAt:createdAt}))]},
 plan:{incarnationId},
 lifecycle:{"Worker 0":attention?{name:"Worker 0",status:"aborted",circuitBroken:true,lastError:"Fixture circuit break",consecutiveFailures:3,sessionId:"worker-session"}:{name:"Worker 0",status:"running",sessionId:"worker-session"}},
 runtimeTickets:[{id:"1",subject:"Done",status:"ended",createdAt,updatedAt:createdAt,assignments:completedEvidence?[{id:"done-assignment",assignee:"Worker 1",status:"ended",outcome:"completed",createdAt,updatedAt:createdAt}]:[]},
 {id:"2",subject:"In progress",status:"open",createdAt,updatedAt:createdAt,assignments:[]},
 {id:"3",subject:"Blocked",status:"open",dependsOn:["2"],createdAt,updatedAt:createdAt,assignments:[]}]
});
const words={
 en:{attention:"Needs you: 1",stale:"Last known status"},
 "zh-CN":{attention:"需要你处理：1",stale:"上次确认的状态"},
 "zh-TW":{attention:"需要你處理：1",stale:"上次確認的狀態"},
};
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;res.setHeader("Content-Type","application/json");return res.end("{}");}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/independent-team-context";
await mkdir(out,{recursive:true});
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,390,320],themes=["light","dark"],wf=process.env.TEAM_STRIP_WIDTH,tf=process.env.TEAM_STRIP_THEME;
 assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf))) for(const colorScheme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[];
  let fail=false,workbenchReplacement=false,headerMode="current",attentionResolved=false,headerReads=0,resumeRead=null,completedEvidence=true;
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const request=route.request(),url=request.url();
   if(!url.startsWith(base))return route.abort();
   if(request.method()!=="GET"){writes.push(url);return route.abort();}
   if(url.endsWith("/api/teams/session/one/workbench")){headerReads++;if(resumeRead){const gate=resumeRead;resumeRead=null;gate.entered.resolve();await gate.release.promise;}return route.fulfill({status:fail?503:200,json:fail?{}:headerMode==="foreign"?snapshot("alpha-1",true,"foreign"):snapshot("alpha-1",true,"one",completedEvidence)});}
   if(url.endsWith("/api/teams/session/two/workbench"))return route.fulfill({status:503,json:{}});
   if(new URL(url).pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"alpha",displayName:"Alpha team: migration and long-running review",createdAt:new Date(createdAt).toISOString(),memberCount:6}]}});
   if(new URL(url).pathname==="/api/teams/alpha/workbench")return route.fulfill({json:workbenchReplacement?snapshot("replacement"):snapshot("alpha-1",!attentionResolved,"one",completedEvidence)});
   if(new URL(url).pathname.startsWith("/api/"))return route.fulfill({status:503,json:{}});
   return route.continue();
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const strip=page.locator("button.agent-team-strip");
   await strip.waitFor();
   assert.ok(await strip.locator(".agent-team-strip-name").isVisible());
   assert.ok(await strip.locator(".agent-team-strip-phase-label").isVisible());
   assert.equal(await strip.locator(".agent-team-strip-progress").textContent(),"1/3 tasks");
   assert.equal(await strip.locator(".agent-team-strip-blocked").textContent(),"1 blocked");
   // An ended legacy runtime ticket without assignment outcome evidence is
   // closed but unverified, not a successful completion. Exercise actual
   // header revalidation for both snapshots instead of assuming "ended" means done.
   completedEvidence=false;await page.evaluate(()=>window.refreshTeam());
   await strip.locator(".agent-team-strip-progress").getByText("0/3 tasks",{exact:true}).waitFor();
   assert.equal(await strip.locator(".agent-team-strip-blocked").textContent(),"1 blocked");
   completedEvidence=true;await page.evaluate(()=>window.refreshTeam());
   await strip.locator(".agent-team-strip-progress").getByText("1/3 tasks",{exact:true}).waitFor();
   await strip.getByText("Needs you: 1",{exact:true}).waitFor();
   assert.ok(await strip.locator(".agent-team-strip-attention--high").isVisible());
   for(const [locale,text]of Object.entries(words)){
     await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
     await strip.getByText(text.attention,{exact:true}).waitFor();
     assert.ok((await strip.getAttribute("aria-label")).includes(text.attention));
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));await strip.getByText(words.en.attention,{exact:true}).waitFor();
   const rect=await strip.boundingBox();
   assert.ok(rect.x>=0&&rect.x+rect.width<=width&&rect.height>=26,JSON.stringify(rect));
   if(width<=390)assert.ok(rect.height>=44);
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   const textarea=page.locator(".chat-input-textarea"),stop=page.locator(".composer-send-button");
   await textarea.fill("unsent input in a running turn");assert.equal(await stop.getAttribute("data-action"),"stop");
   if(width<=390)await strip.tap();else{await strip.focus();await strip.press("Enter")}
   const view=page.locator(".agent-teams-view"),needs=view.getByTestId("agent-teams-needs-you");
   const back=view.getByRole("button",{name:/Back to session/i});
   await needs.waitFor();
   await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="agent-teams-needs-you");
   assert.equal(await needs.locator("[data-attention-kind]").count(),1);
   assert.equal(await needs.locator('[data-attention-kind="circuit_broken"]').count(),1);
   assert.equal(await view.getAttribute("data-source-session-id"),"one");
   const readsWhileCovered=headerReads;
   for(let i=0;i<2;i++)await page.waitForResponse(response=>{
     const url=new URL(response.url());return url.pathname==="/api/teams/alpha/workbench"&&url.searchParams.has("since");
   });
   assert.equal(headerReads,readsWhileCovered,"the covered conversation must not duplicate the two actual live workbench polls");
   const resumed={entered:Promise.withResolvers(),release:Promise.withResolvers()};resumeRead=resumed;
   const resumedRequest=page.waitForRequest(request=>new URL(request.url()).pathname==="/api/teams/session/one/workbench");
   await back.click();await view.waitFor({state:"detached"});
   await resumedRequest;await resumed.entered.promise;
   try {
   assert.equal(headerReads,readsWhileCovered+1,"one immediate revalidation on return");
   await page.waitForFunction(()=>document.activeElement?.classList.contains("agent-team-strip"));
   assert.equal(await textarea.inputValue(),"unsent input in a running turn");assert.equal(await stop.getAttribute("data-action"),"stop");
   await strip.getByText(/Last known status.*Checking current team/).waitFor();
   assert.equal(await strip.locator(".agent-team-strip-attention").textContent(),words.en.attention);
   } finally { resumed.release.resolve(); }
   await strip.locator(".agent-team-strip-stale").waitFor({state:"hidden"});
   // A real fresh snapshot may resolve the attention during opening. No old
   // issue is focused and the header's original draft remains untouched.
   attentionResolved=true;await strip.click();await view.getByTestId("agent-teams-overview").waitFor();
   assert.equal(await needs.count(),0);
   await back.click();await view.waitFor({state:"detached"});await strip.locator(".agent-team-strip-stale").waitFor({state:"hidden"});attentionResolved=false;
   workbenchReplacement=true;await strip.click();await view.getByTestId("team-opening-scope-changed").waitFor();
   assert.equal(await view.getByTestId("agent-teams-overview").count(),0);
   assert.equal(await needs.count(),0);
   await back.click();await view.waitFor({state:"detached"});await strip.locator(".agent-team-strip-stale").waitFor({state:"hidden"});workbenchReplacement=false;
   // Same-name foreign snapshot cannot expose an actionable strip.
   headerMode="foreign";await page.evaluate(()=>window.refreshTeam());
   await strip.getByText("Team identity unverified; opening unavailable",{exact:true}).waitFor();
   assert.equal(await strip.isDisabled(),true);
   headerMode="current";await page.evaluate(()=>window.refreshTeam());
   await page.waitForFunction(()=>!document.querySelector("button.agent-team-strip")?.disabled);
   fail=true;await page.evaluate(()=>window.refreshTeam());
   await strip.locator('.agent-team-strip-stale[title="HTTP 503"]').waitFor();
   assert.ok((await strip.getAttribute("aria-label")).includes(words.en.stale));
   assert.equal(await strip.locator(".agent-team-strip-attention").textContent(),words.en.attention);
   await strip.click();await needs.waitFor();
   assert.ok(await view.evaluate(el=>document.activeElement===el),"last-known header does not auto-focus an old attention count");
   await back.click();await view.waitFor({state:"detached"});
   await page.evaluate(()=>window.switchSession("two"));
   await page.getByTestId("agent-team-strip-error").waitFor();
   assert.equal(await strip.count(),0,"the new session must not expose the old team's action");
   assert.equal(await textarea.inputValue(),"");
   const events=await page.evaluate(()=>({opened:window.__opened,sends:window.__send,aborts:window.__abort}));
   assert.deepEqual(events.opened.map(item=>item.focusAttention),[true,true,true,false]);
   assert.ok(events.opened.every(item=>item.identity.teamId==="alpha"&&item.identity.incarnationId==="alpha-1"&&item.identity.leadSessionId==="one"));
   assert.equal(events.sends,0);assert.equal(events.aborts,0);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS: team context ${width}px ${colorScheme}: confirmed vs unverified completion count, actual Needs You count/focus, zero covered reads across two workbench polls, one delayed return revalidation, exact identity, draft/Stop/focus return, stale/mismatch/session scope, three locales`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
