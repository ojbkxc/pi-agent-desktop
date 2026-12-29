// Real DispatchPanel in Chromium; scoped HTTP fixtures only. No real model,
// worker, host, mailbox or server writes.
import assert from "node:assert/strict";
import {build} from "esbuild";
import {readFile,mkdir} from "node:fs/promises";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const bundle=await build({
  stdin:{contents:`
  import React,{useState} from "react";
  import {createRoot} from "react-dom/client";
  import {I18nProvider,useI18n} from "./hooks/useI18n";
  import {DispatchPanel} from "./components/AgentTeams/DispatchPanel";
  function Fixture(){
    const [value,setValue]=useState({team:"alpha",inc:"a1",mounted:true,stamp:0});
    const {setLocale}=useI18n();window.fixtureLocale=setLocale;
    window.change=(patch)=>setValue(v=>({...v,...patch,stamp:v.stamp+1}));
    return <main className="agent-teams-view">{value.mounted&&<DispatchPanel key={value.inc} team={value.team}
      addIdentity={{incarnationId:value.inc,leadSessionId:"lead-"+value.inc}}
      assignmentTargets={[{name:"worker",memberId:"m-"+value.inc,expectedSessionId:"s-"+value.inc}]}
      snapshotStamp={String(value.stamp)}/>}</main>;
  }
  createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
  `,resolveDir:process.cwd(),loader:"jsx"},bundle:true,write:false,platform:"browser",jsx:"automatic",
  define:{"process.env.NODE_ENV":'"production"'}
});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const out="test-results/independent-assignment-receipt-readback";await mkdir(out,{recursive:true});
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
try{
  const widths=process.env.R24_RECEIPT_WIDTH?[Number(process.env.R24_RECEIPT_WIDTH)]:[1280,390,320];
  for(const width of widths)for(const colorScheme of (process.env.R24_RECEIPT_WIDTH?["light"]:["light","dark"])){
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,colorScheme,reducedMotion:"reduce"});
    await pinLocale(page,"en");
    const posts=[],checks=[],errors=[],external=[];
    let ticket="first",hidden=false,mode="pending",held=Promise.withResolvers(),entered=Promise.withResolvers();
    page.on("pageerror",e=>errors.push(e.message));
    await page.route("**/*",async route=>{
      const req=route.request(),url=new URL(req.url());
      if(url.hostname!=="assignment-readback.test"){external.push(req.url());return route.abort();}
      if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/app.js"></script>'});
      if(url.pathname==="/app.js")return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
      if(url.pathname==="/style.css")return route.fulfill({contentType:"text/css",body:css});
      if(url.pathname.endsWith("/workload"))return route.fulfill({json:{
        members:[{name:"worker",state:"idle",runningCount:0,pendingCount:0}],orphans:[],quota:{perTeamLimit:12,globalLimit:32,rosterWorkers:1,globalWorkers:1},
        suggestions:hidden?[]:[{kind:"assign",ticketId:ticket,toMember:"worker",reason:"fixture"}],
      }});
      if(url.pathname.endsWith("/assignments")&&req.method()==="POST"){
        const data=req.postDataJSON();posts.push(data);
        // The mock records one exact original operation, while the HTTP
        // response is lost. Later GETs may inspect it, never send again.
        return route.abort("timedout");
      }
      if(url.pathname.endsWith("/assignments/receipt")&&req.method()==="GET"){
        const query=url.searchParams,original=posts.find(p=>p.clientRequestId===query.get("clientRequestId"));
        assert.ok(original);checks.push(Object.fromEntries(query));
        const echo={team:"alpha",ticketId:original.ticketId,clientRequestId:original.clientRequestId,action:"assign",rowKey:"assign:"+original.ticketId+"::",identity:original.identity,target:original.target};
        assert.equal(url.pathname,"/api/teams/alpha/assignments/receipt");
        assert.equal(query.get("rowKey"),echo.rowKey);
        assert.equal(query.get("ticketId"),original.ticketId);
        assert.equal(query.get("incarnationId"),original.identity.incarnationId);
        assert.equal(query.get("leadSessionId"),original.identity.leadSessionId);
        assert.equal(query.get("memberId"),original.target.memberId);
        assert.equal(query.get("expectedSessionId"),original.target.expectedSessionId);
        const confirmed={...echo,state:"confirmed",outcome:"buffered",receipt:{assignmentId:"assign-"+original.ticketId,status:"pending",updatedAt:2}};
        if(mode==="pending")return route.fulfill({json:{...echo,state:"unconfirmed",reason:"pending-send"}});
        if(mode==="wrong")return route.fulfill({json:{...confirmed,identity:{...echo.identity,incarnationId:"foreign"}}});
        if(mode==="held"){entered.resolve();await held.promise;}
        return route.fulfill({json:confirmed}).catch(()=>{});
      }
      return route.fulfill({status:503,json:{}});
    });
    const panel=page.getByTestId("agent-teams-dispatch");
    const row=()=>page.locator(".agent-teams-dispatch-row").first();
    const result=phase=>page.locator(`[data-dispatch-result="${phase}"]`);
    const button=()=>page.getByRole("button",{name:"Check recorded delivery",exact:true});
    const change=async patch=>{const read=page.waitForResponse(r=>r.url().endsWith("/workload"));await page.evaluate(patch=>window.change(patch),patch);await read;};
    const assign=async()=>{await row().locator(".agent-teams-dispatch-execute").click();await row().locator(".agent-teams-dispatch-confirm .agent-teams-dispatch-execute").click();await result("uncertain").waitFor();};
    try{
      await page.goto("http://assignment-readback.test/");
      await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
      await assign();assert.equal(posts.length,1);
      await button().click();await page.getByText("Delivery is still pending or unconfirmed. The request remains held.",{exact:true}).waitFor();
      mode="wrong";await button().click();await page.getByText("The exact receipt could not be verified. The request remains held; do not resend.",{exact:true}).waitFor();
      assert.equal(await row().locator(".agent-teams-dispatch-execute").count(),0);
      hidden=true;await change({});await page.getByTestId("agent-teams-assignment-retained").waitFor();
      await page.reload();await button().waitFor();
      mode="confirmed";await button().focus();await page.keyboard.press("Enter");
      const observed=page.getByTestId("assignment-receipt-readback");
      await observed.getByText(/Recorded delivery:.*inbox/i).waitFor();
      await observed.getByText("This is the original dispatch record, not the current worker state, task completion or result acceptance.",{exact:true}).waitFor();
      assert.equal(posts.length,1);assert.equal(checks.length,3);
      for(const [locale,copy] of [["zh-CN","已记录的投递"],["zh-TW","已記錄的投遞"],["en","Recorded delivery"]]){
        await page.evaluate(locale=>window.fixtureLocale(locale),locale);await observed.getByText(new RegExp(copy)).waitFor();
      }
      assert.ok(await panel.evaluate(el=>el.getBoundingClientRect().right<=innerWidth+1&&el.scrollWidth<=el.clientWidth+1));
      await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
      await page.reload();await page.getByText(/Recorded delivery:.*inbox/i).waitFor();assert.equal(posts.length,1);
      // A new unresolved operation's delayed readback cannot affect a same-name
      // replacement. Return to the original scope and keep it held.
      ticket="late";hidden=false;await change({});await assign();assert.equal(posts.length,2);
      mode="held";await button().click();await entered.promise;
      await change({inc:"replacement"});held.resolve();
      await change({inc:"a1"});await result("uncertain").waitFor();
      assert.equal(posts.length,2);
      assert.equal(await row().locator(".agent-teams-dispatch-execute").count(),0);
      assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
      console.log(`${width}/${colorScheme}: exact read-only receipt after lost POST/reload, unknown and foreign held, historical buffered evidence, no repeat, scope replacement, three locales`);
    }finally{held.resolve();await page.close();}
  }
}finally{await browser.close();}
