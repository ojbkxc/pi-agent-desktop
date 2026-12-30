// Real message cards and conversation composer. Loopback snapshots only;
// no real user session, model calls or production writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {createJiti} from "jiti";
import {pinLocale} from "./helpers/locale.mjs";
const {projectTeamWorkbench}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-swimlane.ts");
const src=`
import React,{useCallback,useState} from "react";
import {createRoot} from "react-dom/client";
import {MessageView} from "./components/MessageView";
import {AgentTeamsView} from "./components/AgentTeams/AgentTeamsView";
import {TeamConversationContext,matchesTeamOpeningIdentity} from "./components/AgentTeams/TeamConversationContext";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {useActiveTeamStrip} from "./hooks/useActiveTeamStrip";
import {useTeamWorkbenchReturnFocus} from "./hooks/useTeamWorkbenchReturnFocus";
const old=1000000000,now=old+10000;
const make=(id,name,start,end,error=false)=>({message:{role:"assistant",provider:"fixture",model:"fixture",timestamp:start,
 content:[{type:"toolCall",toolName:"team_create",toolCallId:id,input:{team_name:name}}]},result:end?new Map([[id,{role:"toolResult",toolName:"team_create",toolCallId:id,timestamp:end,isError:error,content:[{type:"text",text:"Fixture response"}]}]]):new Map()});
const records=[make("old-name","Old team",old,old+1000),make("old-same","Current team",old+2000,old+3000),make("current","Current team",now,now+2000),make("pending","Pending request",now+3000,0),make("failed","Failed request",now+4000,now+5000,true)];
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [session,setSession]=useState("one"),[refresh,setRefresh]=useState(0),[opened,setOpened]=useState(null),[pendingComplete,setPendingComplete]=useState(false);
 const context=useActiveTeamStrip(session,refresh,0,opened===null);
 const {rememberTeamOpener,requestTeamReturnFocus}=useTeamWorkbenchReturnFocus(session,opened!==null);
 window.refreshTeam=()=>setRefresh(n=>n+1);window.switchSession=s=>{setOpened(null);setSession(s)};
 window.completeCreation=()=>setPendingComplete(true);
 const requestRefresh=useCallback((id,key)=>{window.refreshEvents.push([id,key]);setRefresh(n=>n+1)},[]);
 const navigation={sessionId:session,snapshot:context.snapshot,error:context.error,verifying:context.verifying,requestRefresh,
  openTeam:(identity,trigger)=>{if(context.snapshot&&!context.verifying&&!context.error&&matchesTeamOpeningIdentity(context.snapshot,identity)){rememberTeamOpener(trigger);window.opened.push(identity);setOpened(identity)}}};
 return <main style={{height:"100dvh",display:"flex",flexDirection:"column",overflow:"hidden"}}>
   <section inert={opened!==null} style={{minHeight:0,flex:1,display:"flex",flexDirection:"column"}}>
    <TeamConversationContext.Provider value={navigation}>
    <div style={{flex:1,overflow:"auto",padding:12}}>
     {records.map((record,i)=>{const {message,result}=i===3&&pendingComplete?make("pending","Pending request",now+3000,now+3500):record;
      return <div key={i} data-fixture-card={i}><MessageView message={message} toolResults={result} sessionId={session} toolsPending={i===3}/></div>})}
    </div>
    <ChatInput draftKey={session} isStreaming={true} onSend={()=>window.sends++} onAbort={()=>window.aborts++} onFollowUp={()=>window.sends++}
      model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]}
      thinkingLevel="high" onThinkingLevelChange={()=>{}} toolPreset="configured" onToolPresetChange={()=>{}}/>
    </TeamConversationContext.Provider>
   </section>
   {opened!==null&&<AgentTeamsView teamName={opened.teamId} expectedOpeningIdentity={opened} sourceSessionId={session}
    onRequestClose={()=>{requestTeamReturnFocus();setOpened(null)}}/>}
 </main>
}
window.sends=0;window.aborts=0;window.opened=[];window.refreshEvents=[];window.mountMarker=Math.random();
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:src,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents)}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css)}
 if(!req.url.startsWith("/?")&&req.url!=="/"){res.statusCode=404;return res.end()}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base="http://127.0.0.1:"+server.address().port;
const snapshot=(createdAt=1000010500,identity="first",session="one",name="Current team",id="current-team")=>projectTeamWorkbench({
  teamName:id,generatedAt:new Date().toISOString(),team:{name,createdAt,leadAgentId:"lead",leadSessionId:session,members:[
    {agentId:"lead",name:"Lead",cwd:"",joinedAt:createdAt},{agentId:"qa",name:"QA",cwd:"",joinedAt:createdAt}
  ]},plan:{incarnationId:identity},lifecycle:{QA:{name:"QA",status:"running",sessionId:"qa-"+session}},runtimeTickets:[]});
const words={
 en:{open:"Open team workbench: Current team",recorded:"Recorded creation · current team unverified",pending:"Creating team…",failed:"Creation not confirmed"},
 "zh-CN":{open:"打开团队工作台：Current team",recorded:"已记录创建 · 当前团队未核实",pending:"正在创建团队…",failed:"创建结果未确认"},
 "zh-TW":{open:"開啟團隊工作台：Current team",recorded:"已記錄建立 · 目前團隊未核實",pending:"正在建立團隊…",failed:"建立結果未確認"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,390,320],themes=["light","dark"],wf=process.env.INLINE_WIDTH,tf=process.env.INLINE_THEME;
 assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  let current=snapshot(),failure=false,reads=0,replacedOverlay=false,resumeRead=null,overlayRead=null;
  const writes=[],external=[],errors=[];page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==base){external.push(url.origin);return route.abort()}
    if(req.method()!=="GET"){writes.push(req.method()+" "+url.pathname);return route.abort()}
    if(url.pathname==="/api/teams/session/one/workbench"){reads++;if(resumeRead){const gate=resumeRead;resumeRead=null;gate.entered.resolve();await gate.release.promise;}return route.fulfill(failure?{status:503,json:{}}:{json:current});}
    if(url.pathname==="/api/teams/session/two/workbench")return route.fulfill({json:{team:null}});
    if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"current-team",displayName:"Current team",createdAt:"2024-01-01",memberCount:2}]}});
    if(url.pathname==="/api/teams/current-team/workbench"){if(overlayRead){const gate=overlayRead;overlayRead=null;gate.entered.resolve();await gate.release.promise;}return route.fulfill({json:replacedOverlay?snapshot(1000020000,"replacement"):current});}
    if(url.pathname.startsWith("/api/"))return route.fulfill({status:503,json:{}});
    return route.continue();
  });
  try{
    await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
    const card=i=>page.locator(`[data-fixture-card="${i}"] [data-agent-team-inline-card]`);
    const button=i=>card(i).locator("[data-agent-team-inline-open]"),name=i=>card(i).locator("[data-agent-team-inline-name]");
    await button(2).waitFor();await page.waitForFunction(()=>!document.querySelector('[data-fixture-card="2"] [data-agent-team-inline-open]')?.disabled);
    assert.equal(await name(0).textContent(),"Old team","historical tool card must preserve its recorded team name");
    assert.equal(await name(1).textContent(),"Current team");
    for(const i of [0,1,3,4])assert.equal(await button(i).isDisabled(),true);
    assert.ok(reads<=2,"historical cards must not issue their own latest-team fetches");
    for(const [locale,text]of Object.entries(words)){
      await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
      await card(2).getByRole("button",{name:text.open,exact:true}).waitFor();
      assert.equal(await card(0).getByText(text.recorded,{exact:true}).isVisible(),true);
      assert.equal(await card(3).getByText(text.pending,{exact:true}).isVisible(),true);
      assert.equal(await card(4).getByText(text.failed,{exact:true}).isVisible(),true);
    }
    await page.evaluate(()=>window.setFixtureLocale("en"));await card(2).getByRole("button",{name:words.en.open,exact:true}).waitFor();
    const editor=page.locator(".chat-input-textarea"),stop=page.locator(".composer-send-button");
    await editor.fill("unsent draft in running conversation");
    assert.equal(await stop.getAttribute("data-action"),"stop");
    const initialMarker=await page.evaluate(()=>window.mountMarker);
    const team=page.locator(".agent-teams-view"),back=team.getByRole("button",{name:/Back to session/i});
    const openedRead={entered:Promise.withResolvers(),release:Promise.withResolvers()};overlayRead=openedRead;
    if(width<=390){await button(2).scrollIntoViewIfNeeded();assert.ok((await button(2).boundingBox()).height>=44);await button(2).tap();}
    else{await button(2).focus();await button(2).press("Enter");}
    await openedRead.entered.promise;
    try {
      await back.waitFor();
      assert.equal(await back.count(),1,"loading must expose exactly one return action");
      await back.focus();
    } finally { openedRead.release.resolve(); }
    await team.getByTestId("agent-teams-overview").getByRole("heading",{name:"Current team",exact:true}).waitFor();
    assert.equal(await back.count(),1,"loaded workspace must not duplicate return");
    const nav=team.getByTestId("agent-teams-workspace-navigation");
    assert.equal(await nav.getByRole("button",{name:"Back to session",exact:true}).count(),1,"deep team navigation needs a sticky return action");
    await page.waitForFunction(()=>document.activeElement?.getAttribute("data-testid")==="agent-teams-return");
    const backLabels={en:"Back to session","zh-CN":"返回会话","zh-TW":"返回會話"};
    for(const [locale,label] of Object.entries(backLabels)){
      await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
      await nav.getByRole("button",{name:label,exact:true}).waitFor();
    }
    await page.evaluate(()=>window.setFixtureLocale("en"));
    await nav.getByRole("button",{name:"Back to session",exact:true}).waitFor();
    const settings=nav.locator('[data-team-workspace-link="settings"]');
    await settings.scrollIntoViewIfNeeded();await settings.focus();await settings.press("Enter");
    await page.waitForFunction(()=>document.activeElement?.getAttribute("data-team-workspace-section")==="settings");
    const geometry=await back.evaluate(el=>{const rect=el.getBoundingClientRect(),shell=el.closest(".agent-teams-shell"),body=shell.getBoundingClientRect();return {top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right,height:rect.height,width:rect.width,scroll:shell.scrollTop,bodyTop:body.top,bodyBottom:body.bottom}});
    assert.ok(geometry.scroll>100&&geometry.top>=geometry.bodyTop-1&&geometry.bottom<=geometry.bodyBottom&&geometry.left>=0&&geometry.right<=width,JSON.stringify(geometry));
    if(width<=390)assert.ok(geometry.height>=44&&geometry.width>=44,JSON.stringify(geometry));
    assert.equal(await team.getAttribute("data-source-session-id"),"one");
    assert.equal(await page.evaluate(()=>window.mountMarker),initialMarker);assert.equal(new URL(page.url()).search,"");
    const resumed={entered:Promise.withResolvers(),release:Promise.withResolvers()};resumeRead=resumed;
    const resumedRequest=page.waitForRequest(request=>new URL(request.url()).pathname==="/api/teams/session/one/workbench");
    if(width<=390)await back.tap();else{await back.focus();await back.press("Enter");}await team.waitFor({state:"detached"});
    await resumedRequest;await resumed.entered.promise;
    try {
    await page.waitForFunction(()=>document.activeElement?.hasAttribute("data-agent-team-inline-open"));
    assert.equal(await button(2).evaluate(el=>el===document.activeElement),true);
    assert.equal(await button(2).getAttribute("aria-disabled"),"true","the exact opener stays focusable but cannot open until verified");
    await card(2).getByText(/Last known status.*Checking current team/).waitFor();
    await button(2).press("Enter");assert.equal(await team.count(),0);
    assert.equal(await editor.inputValue(),"unsent draft in running conversation");assert.equal(await stop.getAttribute("data-action"),"stop");
    } finally { resumed.release.resolve(); }
    await page.waitForFunction(()=>document.querySelector('[data-fixture-card="2"] [data-agent-team-inline-open]')?.getAttribute("aria-disabled")!=="true");
    // Exact card identity protects the live workbench even if the directory is
    // replaced after click but before its independently fetched snapshot.
    replacedOverlay=true;await button(2).click();
    await team.getByTestId("team-opening-scope-changed").waitFor();
    assert.equal(await team.getByTestId("agent-teams-overview").count(),0);
    await back.click();await team.waitFor({state:"detached"});await page.waitForFunction(()=>document.querySelector('[data-fixture-card="2"] [data-agent-team-inline-open]')?.getAttribute("aria-disabled")!=="true");replacedOverlay=false;
    // Error and later replacement in the shared session strip are not a
    // current match for this historical tool result.
    failure=true;await page.evaluate(()=>window.refreshTeam());
    await page.waitForFunction(()=>document.querySelector('[data-fixture-card="2"] [data-agent-team-inline-open]')?.disabled);
    failure=false;current=snapshot(1000020000,"replacement");await page.evaluate(()=>window.refreshTeam());
    await page.waitForResponse(response=>response.url().includes("/session/one/workbench"));
    assert.equal(await button(2).isDisabled(),true);
    // A newly completed creation while the turn is still active can wake the
    // one canonical strip reader (no historical-card fetches).
    current=snapshot(1000013200,"pending-created","one","Pending request","pending-team");
    await page.evaluate(()=>window.completeCreation());
    await page.waitForFunction(()=>!document.querySelector('[data-fixture-card="3"] [data-agent-team-inline-open]')?.disabled);
    assert.equal(await page.evaluate(()=>window.refreshEvents.length),1);
    assert.equal(await button(2).isDisabled(),true);
    await page.evaluate(()=>window.switchSession("two"));
    await page.waitForFunction(()=>document.querySelector('[data-fixture-card="3"] [data-agent-team-inline-open]')?.disabled);
    assert.equal(await editor.inputValue(),"");
    assert.deepEqual(await page.evaluate(()=>[window.opened.map(item=>item.teamId),window.sends,window.aborts]),[["current-team","current-team"],0,0]);
    assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
    console.log(`${width}/${theme}: real historical name and exact current card, no full reload, draft/Stop/focus, same-name replacement rejected, current creation refresh, three locales, zero writes`);
  }finally{await page.close()}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
