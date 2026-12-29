// Real mounted DispatchPanel in Chromium. Every endpoint is intercepted;
// no real server, mailbox, model, or external action. Desktop/mobile.
import assert from "node:assert/strict";
import {build} from "esbuild";
import {readFile} from "node:fs/promises";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const bundle=await build({
  stdin:{contents:`
  import React,{useState} from "react";
  import {createRoot} from "react-dom/client";
  import {I18nProvider} from "./hooks/useI18n";
  import {DispatchPanel} from "./components/AgentTeams/DispatchPanel";
  function Fixture(){
    const [value,setValue]=useState({team:"alpha",inc:"a1",member:"m1",session:"s1",mounted:true,stamp:0});
    window.change=(patch)=>setValue(v=>({...v,...patch,stamp:v.stamp+1}));
    return <I18nProvider>{value.mounted&&<DispatchPanel team={value.team}
      addIdentity={value.inc?{incarnationId:value.inc,leadSessionId:"lead-"+value.inc}:null}
      assignmentTargets={[{name:"worker",memberId:value.member,expectedSessionId:value.session}]}
      snapshotStamp={String(value.stamp)}/>}</I18nProvider>;
  }
  createRoot(document.getElementById("root")).render(<Fixture/>);
  `,resolveDir:process.cwd(),loader:"jsx"},bundle:true,write:false,platform:"browser",jsx:"automatic",
  define:{"process.env.NODE_ENV":'"production"'}
});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
try {
  for(const width of [1280,390]){
    const page=await browser.newPage({viewport:{width,height:800}});
    await pinLocale(page,"en");
    const posts=[],errors=[];
    let ticket="normal",kind="assign",gen=10,mode="buffered",loadFailure=false,hidden=false;
    const held=Promise.withResolvers(),entered=Promise.withResolvers();
    page.on("pageerror",error=>errors.push(error.message));
    await page.route("**/*",async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.hostname!=="assignment-scope.test")return route.abort();
      if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/app.js"></script>'});
      if(url.pathname==="/app.js")return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
      if(url.pathname==="/style.css")return route.fulfill({contentType:"text/css",body:css});
      if(url.pathname.endsWith("/workload"))return route.fulfill(loadFailure?{status:503,json:{code:"workload_snapshot_unavailable"}}:{json:{
        members:[{name:"worker",state:"idle",runningCount:0,pendingCount:0}],orphans:[],quota:{perTeamLimit:10,globalLimit:20,rosterWorkers:1,globalWorkers:1},
        suggestions:hidden?[]:[{kind,ticketId:ticket,toMember:"worker",reason:"fixture",...(kind==="reassign"?{assignmentId:"old",fromMember:"other",expectedUpdatedAt:gen}:{})}],
      }});
      if(!url.pathname.endsWith("/assignments")||request.method()!=="POST")return route.fulfill({status:404,json:{}});
      const data=request.postDataJSON(),team=url.pathname.split("/")[3];
      posts.push(data);
      assert.ok(data.identity?.incarnationId && data.target?.memberId && data.target?.name==="worker");
      const echo={...data,team,action:data.assignmentId?"reassign":"assign",ok:true,
        assignment:{id:"assign-"+data.ticketId,assignee:data.target.name,status:"pending",updatedAt:1},
        delivery:{to:data.target.name,outcome:"buffered"}};
      if(mode==="timeout")return route.abort("timedout");
      if(mode==="wrong")return route.fulfill({json:{...echo,team:"foreign"}});
      const conflictEcho={...data,team,action:echo.action,ok:false,code:"team_scope_changed"};
      if(mode==="wrong-conflict")return route.fulfill({status:409,json:{...conflictEcho,target:{...echo.target,memberId:"foreign"}}});
      if(mode==="conflict")return route.fulfill({status:409,json:conflictEcho});
      if(mode==="hold"){entered.resolve();await held.promise;}
      return route.fulfill({json:echo});
    });
    const row=()=>page.locator(".agent-teams-dispatch-row").first();
    const result=phase=>page.locator(`[data-dispatch-result="${phase}"]`);
    const execute=()=>row().locator(".agent-teams-dispatch-execute").first();
    const confirm=()=>row().locator(".agent-teams-dispatch-confirm .agent-teams-dispatch-execute");
    const change=async patch=>{
      if(patch.mounted===false){
        await page.evaluate(p=>window.change(p),patch);
        await page.getByTestId("agent-teams-dispatch").waitFor({state:"detached"});
      }else{
        const read=page.waitForResponse(res=>new URL(res.url()).pathname.endsWith("/workload"));
        await page.evaluate(p=>window.change(p),patch);
        await read;
        await page.waitForFunction(()=>document.querySelector('[data-testid="agent-teams-dispatch"]')?.getAttribute("aria-busy")==="false");
      }
    };
    const open=async()=>{await execute().click();await confirm().waitFor();};
    const assign=async()=>{await open();await confirm().click();};
    const setTicket=async(value,extra={})=>{ticket=value;kind="assign";hidden=false;await change(extra);};
    try{
      await page.goto("http://assignment-scope.test/");
      await assign();await result("delivered").waitFor();
      assert.match(await result("delivered").innerText(),/mailbox|inbox|buffered|recorded|queued/i);
      assert.equal(await result("delivered").getAttribute("data-assignment-receipt-id"),"assign-normal");
      assert.equal(posts.length,1);
      // Same incarnation across unmount/reload retains exact delivered evidence.
      await change({mounted:false});await change({mounted:true});await result("delivered").waitFor();
      assert.equal(await execute().count(),0);
      await change({team:"beta",inc:"b1"});await execute().waitFor();await open();
      await row().getByRole("button",{name:"Cancel",exact:true}).click();
      assert.equal(posts.length,1);
      await change({team:"alpha",inc:"a1"});await result("delivered").waitFor();

      // Wrong echo cannot be laundered into a new suggestion generation.
      await setTicket("wrong");mode="wrong";await assign();await result("uncertain").waitFor();
      kind="reassign";gen=11;await change({});await result("uncertain").waitFor();
      assert.equal(await execute().count(),0);
      hidden=true;await change({});await page.getByTestId("agent-teams-assignment-retained").waitFor();
      hidden=false;await change({});await result("uncertain").waitFor();
      await page.reload();await result("uncertain").waitFor();
      assert.equal(posts.length,2);

      await setTicket("timeout");mode="timeout";await assign();await result("uncertain").waitFor();
      await change({mounted:false});await change({mounted:true});await result("uncertain").waitFor();
      assert.equal(posts.length,3);

      // Wrong scope_changed echo stays unknown. Valid exact echo alone earns
      // refresh; failed reread does not unlock, successful explicit reread does.
      await setTicket("wrong-conflict");mode="wrong-conflict";await assign();await result("uncertain").waitFor();
      assert.equal(await result("conflict").count(),0);
      await setTicket("conflict");mode="conflict";await assign();await result("conflict").waitFor();
      loadFailure=true;await result("conflict").getByRole("button").click();
      await page.getByRole("alert").filter({hasText:"Ticket records could not be verified"}).waitFor();
      loadFailure=false;await change({});
      await result("conflict").waitFor();
      await result("conflict").getByRole("button").click();await execute().waitFor();
      assert.equal(posts.length,5);

      // Pinned confirmation cannot silently accept same display name with a
      // replacement identity/session. Cancel produces no POST.
      await setTicket("confirm-change");mode="buffered";await open();
      await change({member:"m-replaced",session:"s-replaced"});
      await confirm().waitFor({state:"detached"});
      await open();await row().getByRole("button",{name:"Cancel",exact:true}).click();
      assert.equal(posts.length,5);

      // ABA and unmount while request is actually held. Its exact result is
      // recorded only under the original incarnation, not the replacement.
      await setTicket("held");mode="hold";await assign();await entered.promise;
      await change({mounted:false});await change({mounted:true,team:"beta",inc:"b1"});
      await execute().waitFor();assert.equal(await result("delivered").count(),0);
      held.resolve();await page.waitForTimeout(150);
      assert.equal(await result("delivered").count(),0);
      await change({team:"alpha",inc:"a1"});await result("delivered").waitFor();
      assert.equal(posts.length,6);
      await change({inc:"a2"});await execute().waitFor();

      await setTicket("unsupported",{inc:null});await page.getByTestId("agent-teams-assignment-scope-unavailable").waitFor();
      assert.equal(await execute().isDisabled(),true);
      assert.equal(posts.length,6);
      assert.deepEqual(errors,[]);
      console.log(`scoped assignment evidence ${width}: buffered, wrong echo, timeout, ABA/reload, conflict reread, pinned cancellation; all HTTP mocked`);
    }finally{held.resolve();await page.close();}
  }
}finally{await browser.close();}
