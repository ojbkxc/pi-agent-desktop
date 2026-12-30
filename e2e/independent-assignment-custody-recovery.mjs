// Actual scoped workbench/task drawer; all HTTP intercepted on loopback.
// The fixture never starts a model or touches a real team.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {createJiti} from "jiti";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const {projectTeamWorkbench}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/agent-teams-swimlane.ts");
const {recoveryRowKey}=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/team-contract/assignment-custody-recovery.ts");
const src=`
import React from "react";
import {createRoot} from "react-dom/client";
import {AgentTeamsView} from "./components/AgentTeams/AgentTeamsView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;return <AgentTeamsView teamName="red"/>;}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:src,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents)}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css)}
 if(req.url!=="/"){res.statusCode=404;return res.end()}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root" style="height:100dvh;display:flex;overflow:hidden"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base="http://127.0.0.1:"+server.address().port,when=1700000000000,oldId="old-assignment",newId="new-assignment";
const subject="Recover pending work";
function snapshot(incarnationId,rev,recovered=false){
 return projectTeamWorkbench({teamName:"red",generatedAt:new Date(when+rev*1000).toISOString(),team:{
  name:"red",description:"Explicit custody review fixture",createdAt:when,leadAgentId:"lead",leadSessionId:"lead-session",members:[
    {agentId:"lead",name:"Lead",cwd:"",joinedAt:when},{agentId:"qa-new",name:"QA",cwd:"",joinedAt:when},
  ]},plan:{incarnationId},lifecycle:{QA:{name:"QA",status:"idle",sessionId:"replacement-session"}},
  runtimeTickets:[{id:"recover",subject,status:"open",dependsOn:[],createdBy:"Lead",createdAt:when,updatedAt:when+1,assignments:[
    {id:oldId,assignee:"QA",status:recovered?"ended":"pending",createdAt:when,updatedAt:when+1,...(recovered?{outcome:"cancelled"}:{})},
    ...(recovered?[{id:newId,assignee:"QA",status:"pending",createdAt:when+2,updatedAt:when+2}]:[]),
  ]}]});
}
const candidate={ticketId:"recover",assignmentId:oldId,expectedUpdatedAt:when+1,subject,target:{name:"QA",memberId:"qa-new",expectedSessionId:"replacement-session"},rowKey:recoveryRowKey("recover",oldId,when+1)};
const copy={
 en:{heading:"Assignment custody recovery",check:"Check recovery availability",review:"Review new assignment",confirm:"Confirm new assignment"},
 "zh-CN":{heading:"派活归属恢复",check:"检查恢复资格",review:"审核新派活",confirm:"确认新派活"},
 "zh-TW":{heading:"派活歸屬恢復",check:"檢查恢復資格",review:"審核新派活",confirm:"確認新派活"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=[1280,390,320],themes=["light","dark"],wf=process.env.CUSTODY_WIDTH,tf=process.env.CUSTODY_THEME;
 assert.ok(!wf||widths.includes(Number(wf)));assert.ok(!tf||themes.includes(tf));
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  let incarnation="a".repeat(64),rev=0,mode="unavailable",readback="old",postReceipt="old",recovered=false,reads=0;
  let submitted=null;const writes=[],external=[],errors=[];page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==base){external.push(url.origin);return route.abort()}
    if(!url.pathname.startsWith("/api/"))return route.continue();
    if(req.method()!=="GET"){
      writes.push(req.method()+" "+url.pathname);
      if(url.pathname!=="/api/teams/red/assignments")return route.abort();
      submitted=req.postDataJSON();
      assert.deepEqual(submitted,{ticketId:"recover",assignmentId:oldId,expectedUpdatedAt:when+1,toMember:"QA",
        identity:{incarnationId:incarnation,leadSessionId:"lead-session"},target:candidate.target,clientRequestId:submitted.clientRequestId,recoverCustody:true});
      assert.ok(submitted.clientRequestId);
      // A seemingly successful predecessor receipt cannot unlock the first
      // scope; the separately confirmed new incarnation receives an exact ID.
      return route.fulfill({json:{ok:true,team:"red",action:"reassign",recoverCustody:true,ticketId:"recover",identity:submitted.identity,
        target:submitted.target,clientRequestId:submitted.clientRequestId,assignment:{id:postReceipt==="old"?oldId:newId,assignee:"QA",status:"pending",updatedAt:postReceipt==="old"?when+1:when+2},delivery:{to:"QA",outcome:"woken"}}});
    }
    if(url.pathname==="/api/teams")return route.fulfill({json:{teams:[{name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2}]}});
    if(url.pathname.endsWith("/workbench"))return route.fulfill({json:snapshot(incarnation,++rev,recovered)});
    if(url.pathname.endsWith("/assignments/recovery")){
      reads++;
      assert.equal(url.searchParams.get("incarnationId"),incarnation);assert.equal(url.searchParams.get("leadSessionId"),"lead-session");
      if(mode==="unavailable")return route.fulfill({status:503,json:{}});
      return route.fulfill({json:{team:"red",identity:{incarnationId:mode==="foreign"?"b".repeat(64):incarnation,leadSessionId:"lead-session"},
        candidates:mode==="changed"||recovered?[]:[candidate]}});
    }
    if(url.pathname.endsWith("/assignments/receipt")){
      assert.ok(submitted);
      for(const [key,value] of Object.entries({ticketId:"recover",action:"reassign",recoverCustody:"1",rowKey:candidate.rowKey,
        clientRequestId:submitted.clientRequestId,incarnationId:submitted.identity.incarnationId,leadSessionId:"lead-session",
        name:"QA",memberId:"qa-new",expectedSessionId:"replacement-session"}))assert.equal(url.searchParams.get(key),value);
      return route.fulfill({json:{team:"red",identity:submitted.identity,target:submitted.target,ticketId:"recover",action:"reassign",recoverCustody:true,
        rowKey:candidate.rowKey,clientRequestId:submitted.clientRequestId,state:"confirmed",outcome:"woken",receipt:{assignmentId:readback==="old"?oldId:newId,status:"pending",updatedAt:when+2}}});
    }
    return route.fulfill({status:503,json:{}});
  });
  try{
    await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
    const card=page.locator('[data-ticket-id="recover"][role="button"]'),detail=page.getByTestId("agent-teams-task-detail"),panel=detail.getByTestId("assignment-custody-recovery");
    const open=async()=>{await card.focus();await card.press("Enter");await detail.waitFor();};
    const close=async()=>{await detail.getByRole("button",{name:"Close",exact:true}).click();await detail.waitFor({state:"detached"});};
    await open();await panel.waitFor();assert.equal(reads,0,"availability check is explicit");
    const check=panel.getByRole("button",{name:copy.en.check,exact:true});
    const review=panel.getByRole("button",{name:copy.en.review,exact:true});
    const confirm=panel.getByRole("button",{name:copy.en.confirm,exact:true});
    await check.click();await panel.getByRole("alert").waitFor();assert.equal(await review.count(),0);
    mode="foreign";await check.click();await panel.getByRole("alert").waitFor();assert.equal(await review.count(),0);
    mode="available";await check.click();await review.waitFor();
    assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().left>=0&&el.getBoundingClientRect().right<=innerWidth+1&&el.scrollWidth<=el.clientWidth+1));
    for(const [locale,text]of Object.entries(copy)){
      await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
      await panel.getByRole("heading",{name:text.heading,exact:true}).waitFor();
      assert.equal(await panel.getByRole("button",{name:text.check,exact:true}).isVisible(),true);
      assert.equal(await panel.getByRole("button",{name:text.review,exact:true}).isVisible(),true);
    }
    await page.evaluate(()=>window.setFixtureLocale("en"));await review.waitFor();
    if(width<=390)await review.tap();else{await review.focus();await review.press("Enter")}
    await confirm.waitFor();await page.waitForFunction(()=>document.activeElement?.textContent==="Confirm new assignment");
    await page.keyboard.press("Escape");await confirm.waitFor({state:"detached"});
    await page.waitForFunction(()=>document.activeElement?.textContent==="Review new assignment");assert.equal(writes.length,0);
    await review.click();mode="changed";await confirm.click();
    await panel.getByRole("alert").waitFor();assert.equal(writes.length,0);
    mode="available";await check.click();await review.waitFor();
    await review.click();await confirm.click();
    await page.waitForFunction(()=>document.querySelector('[data-testid="assignment-recovery-receipt"]')?.textContent.includes("unconfirmed"));
    assert.deepEqual(writes,["POST /api/teams/red/assignments"]);
    // An unknown result stays held through navigation/reopening; no second POST.
    await close();await open();await panel.waitFor();await check.click();await review.waitFor();assert.equal(await review.isDisabled(),true);
    const receipt=panel.getByTestId("assignment-recovery-receipt"),read=receipt.getByRole("button",{name:"Check recorded delivery",exact:true});
    await read.click();await receipt.getByText("The exact receipt could not be verified. The request remains held; do not resend.",{exact:true}).waitFor();
    assert.equal(await review.isDisabled(),true);
    readback="new";await read.click();
    await receipt.getByText("New assignment delivery recorded",{exact:true}).waitFor();
    assert.match(await receipt.textContent(),new RegExp(newId));assert.equal(writes.length,1);
    recovered=true;
    await detail.getByTestId("task-assignment-history").locator(`[data-assignment-id="${newId}"]`).waitFor();
    await close();
    await page.getByRole("button",{name:"Review history",exact:true}).click();await open();
    assert.equal(await panel.count(),0,"history is read-only, no recovery action");
    const historicalReads=reads;await close();assert.equal(reads,historicalReads);
    await page.getByRole("button",{name:"Back to live",exact:true}).click();
    incarnation="c".repeat(64);recovered=false;
    await page.waitForResponse(response=>response.url().includes("/workbench"));
    await open();await panel.waitFor();
    assert.equal(await panel.getByTestId("assignment-recovery-receipt").count(),0,"new incarnation cannot display a prior recovery receipt");
    assert.equal(writes.length,1);
    // The new incarnation may initiate its separately reviewed recovery. A
    // verified new assignment receipt is visible directly, not through replay.
    postReceipt="new";await check.click();await review.waitFor();assert.equal(await review.isEnabled(),true);
    await review.click();await confirm.click();
    await panel.getByText("New assignment delivery recorded",{exact:true}).waitFor();
    assert.equal(writes.length,2);assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
    console.log(`${width}/${theme}: explicit availability and exact new custody, cancel/change fail closed, predecessor receipt locked, scoped readback, replay and incarnation isolation, three locales`);
  }finally{await page.close()}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve))}
