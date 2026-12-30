// Read-only replay regression: mount the real workbench, use isolated HTTP fixtures,
// and intercept every request. No running desktop, credentials or model required.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { createJiti } from "jiti";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const { projectTeamWorkbench } = await createJiti(import.meta.url, { tsconfigPaths: true }).import("../lib/agent-teams-swimlane.ts");
const source = `
  import React from "react";
  import { createRoot } from "react-dom/client";
  import { AgentTeamsView } from "./components/AgentTeams/AgentTeamsView";
  import { I18nProvider,useI18n } from "./hooks/useI18n";
  function Fixture(){const {setLocale}=useI18n();window.setFixtureLocale=setLocale;return <AgentTeamsView teamName="red" onAbortLead={() => {}}/>;}
  createRoot(document.querySelector("#root")).render(
    <I18nProvider initialLocale="en"><Fixture/></I18nProvider>
  );`;
const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "jsx" },
  bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } });
const css = (await Promise.all(["app/globals.css", "app/settings.css", "app/native-theme.css"].map(p => readFile(p, "utf8"))))
  .map(s => s.replace(/^@import[^;]*;/gm, "")).join("\n");
const server = createServer((req,res) => {
  if (req.url === "/bundle.js") { res.setHeader("Content-Type","text/javascript"); return res.end(bundle.outputFiles[0].contents); }
  if (req.url === "/style.css") { res.setHeader("Content-Type","text/css"); return res.end(css); }
  if (req.url !== "/") { res.statusCode = 404; return res.end(); }
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
function snapshot(seq, teamName = "red", incarnationId = "first", recovered = false) {
  const when = 1720000000000 + seq * 1000;
  const projected = projectTeamWorkbench({ teamName, generatedAt:new Date(when).toISOString(), team: {
    name:teamName, description:"Deliver the fixture project with a verified result", createdAt:when - 60000, leadAgentId:"lead", leadSessionId:"lead-session", members:[
      {agentId:"lead",name:"Lead",cwd:"",joinedAt:when - 60000}, {agentId:"qa",name:"QA",cwd:"",joinedAt:when - 60000}
    ] }, plan:{ incarnationId }, lifecycle:{ QA:recovered ? {name:"QA",status:"running",sessionId:"qa-recovered-session",circuitBroken:false} : {name:"QA",status:"aborted",lastError:"Fixture failure",circuitBroken:true,consecutiveFailures:3} }, runtimeTickets:[{ id:"task", subject:`Task frame ${seq}`, status:"open", createdBy:"Lead",createdAt:when,updatedAt:when,assignments:[{id:"a-fixture",assignee:"QA",status:"pending",createdAt:when,updatedAt:when}] }] });
  // Frozen wire examples: matching task reference, contradictory payload and
  // foreign participant, and a non-task message. No real mailbox operations.
  return {...projected,messages:[
    {id:"m-valid",from:"Lead",to:"QA",recipients:["QA"],kind:"direct",text:"Task message",taskId:"task",timestamp:new Date(when).toISOString()},
    {id:"m-bad",from:"QA@foreign",to:"Lead",recipients:["Lead"],kind:"direct",text:JSON.stringify({type:"task_assignment",taskId:"other"}),taskId:"task",timestamp:new Date(when).toISOString()},
    {id:"m-peer",from:"QA",to:"Lead",recipients:["Lead"],kind:"direct",text:"General update",timestamp:new Date(when).toISOString()},
  ]};

}
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  for (const width of (process.env.R27_DIRECT_WIDTH?[Number(process.env.R27_DIRECT_WIDTH)]:[1280,390])) {
    const page = await browser.newPage({ viewport:{width,height:800}, locale:"en-US", reducedMotion:"reduce" });
    await pinLocale(page, "en");
    const writes = [], errors = [], reviveRequests = [];
    let seq = 0, wrongTeam = false, allowFixtureMutation = false, directReceipt = {}, reviveReceipt = {}, incarnationId = "first", recovered = false;
    let deferMessage=false,lastDirectRequest=null,receiptMode="pending",receiptReads=0;
    const messageEntered=Promise.withResolvers(),messageRelease=Promise.withResolvers();
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== base) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      if (req.method() !== "GET") {
        writes.push(req.method()+" "+url.pathname);
        if (url.pathname.endsWith("/members") && req.postDataJSON()?.action === "revive") reviveRequests.push(req.postDataJSON());
        if (allowFixtureMutation) {
          if(url.pathname.endsWith("/message")){
            const request=req.postDataJSON();
            assert.deepEqual(request.identity,{incarnationId,leadSessionId:"lead-session"});
            assert.deepEqual(request.target,{name:"QA",memberId:"qa",expectedSessionId:null});
            assert.match(request.clientRequestId,/^[a-f0-9-]{36}$/);
            lastDirectRequest=request;
            if(deferMessage){messageEntered.resolve();await messageRelease.promise;}
            return route.fulfill({status:200,json:{team:"red",identity:request.identity,target:request.target,clientRequestId:request.clientRequestId,...directReceipt}});
          }
          return route.fulfill({status:200,json:reviveReceipt});
        }
        return route.abort();
      }
      if (url.pathname === "/api/teams") return route.fulfill({ json:{ teams:[{ name:"red",displayName:"red",createdAt:"2024-01-01",memberCount:2 }] } });
      if (url.pathname.endsWith("/workbench")) return route.fulfill({ json: snapshot(++seq, wrongTeam ? "wrong-team" : "red", incarnationId, recovered) });
      if(url.pathname.endsWith("/message/receipt")){
        receiptReads++;
        assert.ok(lastDirectRequest);
        for(const [field,value] of [["clientRequestId",lastDirectRequest.clientRequestId],["mode",lastDirectRequest.mode],
          ["incarnationId",lastDirectRequest.identity.incarnationId],["leadSessionId",lastDirectRequest.identity.leadSessionId],
          ["name",lastDirectRequest.target.name],["memberId",lastDirectRequest.target.memberId],["expectedSessionId",""]]){
          assert.equal(url.searchParams.get(field),value);
        }
        const evidence={team:"red",identity:lastDirectRequest.identity,target:lastDirectRequest.target,clientRequestId:lastDirectRequest.clientRequestId,mode:lastDirectRequest.mode};
        if(receiptMode==="wrong")return route.fulfill({json:{...evidence,clientRequestId:"wrong-request-identity",state:"confirmed",
          receipt:{modeUsed:"followup",outcome:"woken",messageId:"foreign",interrupted:false,recordedAt:Date.now()}}});
        if(receiptMode==="confirmed")return route.fulfill({json:{...evidence,state:"confirmed",receipt:{modeUsed:"followup",outcome:"buffered",messageId:"original-mail-1",interrupted:false,recordedAt:Date.now()}}});
        return route.fulfill({json:{...evidence,state:"unconfirmed",reason:receiptMode}});
      }
      if (url.pathname.endsWith("/execution")) return route.fulfill({json:{
        schemaVersion:1,teamId:"red",incarnationId,revision:null,workers:[{
          workerId:"qa",taskId:"task",assignmentId:"a-fixture",attemptId:null,
          delivery:"uncertain",host:"unknown",activity:"unknown",resultId:null,acceptance:"unknown",reviewerId:null,
        }],
      }});
      // Outside this fixture: fail explicitly instead of fabricating a working runtime.
      return route.fulfill({ status:503, json:{error:"Unavailable in isolated fixture"} });
    });
    try {
      await page.goto(base);
      const replay = page.locator(".agent-teams-timeline button").filter({ hasText:/^Review history$/i });
      const overview = page.getByTestId("agent-teams-overview");
      await overview.getByRole("heading", {name:"red", exact:true}).waitFor();
      assert.equal(await overview.getByTestId("agent-teams-overview-goal").textContent(), "Deliver the fixture project with a verified result");
      await overview.getByText("Current snapshot", {exact:true}).waitFor();
      const attention = page.getByTestId("agent-teams-needs-you");
      await attention.waitFor();
      assert.ok(await page.evaluate(() => {
        const overview = document.querySelector('[data-testid="agent-teams-overview"]');
        const queue = document.querySelector('[data-testid="agent-teams-needs-you"]');
        const canvas = document.querySelector('.agent-teams-canvas-scroll');
        return !!(overview.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING)
          && !!(queue.compareDocumentPosition(canvas) & Node.DOCUMENT_POSITION_FOLLOWING);
      }));
      const activity = page.locator(".agent-teams-activity-details");
      assert.equal(await activity.evaluate(el => el.open), false);
      await activity.locator("summary").focus();
      await page.keyboard.press("Enter");
      await activity.locator(".agent-teams-canvas").waitFor();
      assert.equal(await activity.evaluate(el => el.open), true);
      await page.keyboard.press("Enter");
      await activity.locator(".agent-teams-canvas").waitFor({state:"hidden"});
      // Summary remains within the reading column even in dark mode and at 390px.
      for (const dark of [false, true]) {
        await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), dark);
        assert.ok(await overview.evaluate(el => {
          const r = el.getBoundingClientRect();
          return r.left >= 0 && r.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
        }));
      }
      await attention.getByRole("button",{name:"Reset & revive",exact:true}).waitFor();
      const evidence = page.getByTestId("team-execution-evidence");
      await evidence.locator("summary").first().click();
      const inspectMember = evidence.getByRole("button",{name:"Inspect member"});
      const inspectTask = evidence.getByRole("button",{name:"Inspect task"});
      await inspectMember.focus();
      await page.keyboard.press("Enter");
      const inspector = page.getByTestId("agent-teams-member-inspector");
      await inspector.waitFor();
      assert.equal(await inspector.getAttribute("data-member-id"),"qa");
      await page.keyboard.press("Escape");
      await inspector.waitFor({state:"detached"});
      await page.waitForFunction(()=>document.activeElement?.textContent==="Inspect member");
      await page.getByTestId(width<=640?"agent-teams-workspace-communication":"agent-teams-communication-rail").waitFor();
      await inspectTask.focus();
      await page.keyboard.press("Enter");
      const detail = page.getByTestId("agent-teams-task-detail");
      await detail.waitFor();
      assert.equal(await detail.getAttribute("data-task-id"),"task");
      await page.keyboard.press("Escape");
      await detail.waitFor({state:"detached"});
      await page.waitForFunction(()=>document.activeElement?.textContent==="Inspect task");
      await evidence.locator("summary").first().click();
            await page.getByTestId(width<=640?"agent-teams-workspace-communication":"agent-teams-communication-rail").click();
      await page.getByTestId("agent-teams-communication-pane").waitFor();
      const feed = page.getByTestId("agent-teams-communication");
      const valid = feed.getByTestId("agent-teams-message-m-valid");
      const conflict = feed.getByTestId("agent-teams-message-m-bad");
      await valid.waitFor();
      await conflict.getByText("Conflicting task reference",{exact:true}).waitFor();
      assert.equal(await conflict.getByRole("button",{name:/Inspect task/}).count(),0);
      const taskPicker = feed.getByRole("combobox",{name:"Filter communication by task"});
      await taskPicker.click();
      await page.getByRole("option",{name:/Task frame.*#task/}).click();
      await valid.waitFor();
      await conflict.waitFor({state:"detached"});
      await feed.getByTestId("agent-teams-message-m-peer").waitFor({state:"detached"});
      // Radix closes the select and restores its trigger focus asynchronously.
      // Enter the next interaction only once that actual user-visible transition ends.
      await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Filter communication by task");
      const taskLink=valid.getByRole("button",{name:"Inspect task task"});
      await taskLink.focus();
      assert.ok(await taskLink.evaluate(el=>el===document.activeElement),"explicit message task trigger focused");
      await page.keyboard.press("Enter");
      const commDetail=page.getByTestId("agent-teams-task-detail");
      await commDetail.waitFor();
      assert.equal(await commDetail.getAttribute("data-task-id"),"task");
      await page.waitForFunction(()=>document.querySelector("[data-testid=agent-teams-task-detail]")?.contains(document.activeElement));
      await page.keyboard.press("Escape");
      await commDetail.waitFor({state:"detached"});
      try {
        await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Inspect task task");
      } catch(error) {
        console.error("Task return focus diagnostic",await page.evaluate(()=>({active:document.activeElement?.outerHTML?.slice(0,400),opener:!!document.querySelector("[aria-label=\"Inspect task task\"]"),communication:!!document.querySelector("[data-testid=agent-teams-communication-pane]")})));
        throw error;
      }
      await taskPicker.click();
      await page.getByRole("option",{name:"All tasks",exact:true}).click();
      await conflict.waitFor();

      await page.getByTestId("agent-teams-communication-pane").locator("button").filter({hasText:"✕"}).click();
      await page.locator(".agent-teams-member-chip").last().click();
      await page.getByTestId("agent-teams-member-composer").waitFor();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.locator(".team-lifecycle-reclaim").click();
      await page.getByTestId("reclaim-confirm").waitFor();
      // Wait for real polling to produce a second frame; enter replay *at the head*.
      await replay.click();
      await page.getByText("Replay is read-only.", {exact:false}).waitFor();
      await overview.getByText("Historical snapshot",{exact:true}).waitFor();
      const assertReadOnly = async () => {
        assert.ok(await page.locator(".agent-teams-batch-model").isDisabled());
        assert.ok(await page.locator(".agent-teams-member-model").first().isDisabled());
        assert.equal(await page.getByRole("button",{name:"Reset & revive",exact:true}).count(),0);
        for (const selector of [".agent-teams-admin-group", ".team-lifecycle-actions", '[data-testid="agent-teams-dispatch"]',
          '[data-testid="agent-teams-runtime-controls"]', '[data-testid="reclaim-confirm"]',
          '[data-testid="agent-teams-live-controls"]']) assert.equal(await page.locator(selector).count(), 0, selector);
      };
      await assertReadOnly();
      await page.locator(".agent-teams-timeline button").first().click(); // pin older frame
      await assertReadOnly();
      // Read-only member inspection still works.
      await page.locator(".agent-teams-member-chip").last().click();
      await page.locator(".agent-teams-member-chip[aria-pressed=true]").waitFor();
      assert.equal(await page.getByTestId("agent-teams-member-composer").count(),0);
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await page.getByRole("button", {name:"Back to live"}).click();
      await page.locator(".team-lifecycle-actions").waitFor();
      assert.equal(await page.getByTestId("reclaim-confirm").count(), 0, "do not restore a historic confirmation");
      assert.ok(await page.locator(".agent-teams-batch-model").isEnabled());
      // Invalid cross-team data must keep the last good board read-only until recovery.
      wrongTeam = true;
      await page.getByText("Last known state", {exact:true}).waitFor();
      await overview.getByText("Last verified snapshot",{exact:true}).waitFor();
      assert.ok(await page.locator(".agent-teams-batch-model").isDisabled());
      assert.equal(await page.locator(".team-lifecycle-actions").count(), 0);
      wrongTeam = false;
      await page.locator(".team-lifecycle-actions").waitFor();
      // A reused team directory with a new incarnation must discard the old reclaim confirmation.
      await page.locator(".team-lifecycle-reclaim").click();
      await page.getByTestId("reclaim-confirm").waitFor();
      incarnationId = "second";
      await page.getByTestId("reclaim-confirm").waitFor({state:"detached"});
      assert.deepEqual(writes, []);
      // New live controls must not pretend a 200/empty receipt means success.
      allowFixtureMutation = true;
      // Keyed siblings must not retain a duplicate Needs-You queue across incarnations.
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-teams-needs-you"]').length === 1
        && document.querySelectorAll('[data-testid="agent-teams-needs-you"] [data-attention-kind="circuit_broken"]').length === 1);
      await attention.getByRole("button",{name:"Reset & revive",exact:true}).click();
      await page.getByText("The action result could not be confirmed.",{exact:false}).waitFor();
      // A live receipt is not a historical fact.
      await replay.click();
      await page.getByText("Replay is read-only.", {exact:false}).waitFor();
      assert.equal(await attention.getByRole("alert").count(), 0);
      const historyBeforeRevive = Number(await page.getByTestId("agent-teams-replay-range").getAttribute("max"));
      assert.ok(historyBeforeRevive >= 1);
      await page.getByRole("button", {name:"Back to live"}).click();
      await attention.getByRole("alert").waitFor();
      // The lost receipt locks both possible revive entry points, even after
      // returning from replay or rechecking the same live symptom.
      const blockedRevive = attention.getByRole("button",{name:"Reset & revive",exact:true});
      assert.equal(await blockedRevive.getAttribute("aria-disabled"), "true");
      await blockedRevive.focus();
      await page.keyboard.press("Enter");
      assert.equal(writes.filter(w=>w==="POST /api/teams/red/members").length,1);
      const attentionInspect = attention.getByRole("button",{name:"Inspect",exact:true});
      await attentionInspect.focus();
      await page.keyboard.press("Enter");
      await inspector.waitFor();
      const inspectorRevive=inspector.getByTestId("agent-teams-member-revive");
      assert.equal(await inspectorRevive.getAttribute("aria-disabled"),"true");
      await inspectorRevive.focus();
      await page.keyboard.press("Enter");
      assert.equal(writes.filter(w=>w==="POST /api/teams/red/members").length,1);
      await page.keyboard.press("Escape");
      await inspector.waitFor({state:"detached"});
      await page.waitForFunction(()=>document.activeElement?.textContent==="Inspect");
      assert.equal(await page.getByTestId("agent-teams-communication-pane").count(),0);
      await attention.getByRole("button",{name:"Check status",exact:true}).click();
      await attention.getByRole("alert").waitFor();
      assert.equal(await blockedRevive.getAttribute("aria-disabled"),"true");
      // Only an actual verified healthy live session clears the lock, not
      // merely a polling timestamp or a changed error string.
      recovered = true;
      await attention.waitFor({state:"detached"});
      recovered = false;
      await blockedRevive.waitFor();
      assert.notEqual(await blockedRevive.getAttribute("aria-disabled"), "true");
      // A new failure after observed recovery may be acted on explicitly.
      reviveReceipt = {ok:true, team:"red", action:"revive", identity:{incarnationId, leadSessionId:"lead-session"},
        results:[{name:"QA",memberId:"qa",expectedSessionId:null,status:"revived",sessionId:"qa-revived-session"}]};
      const revive = attention.getByRole("button",{name:"Reset & revive",exact:true});
      await revive.focus();
      await page.keyboard.press("Enter");
      await attention.getByText("Revive acknowledged;",{exact:false}).waitFor();
      await page.waitForFunction(() => document.activeElement?.textContent === "Inspect");
      assert.equal(await revive.getAttribute("aria-disabled"), "true");
      await revive.focus();
      await page.keyboard.press("Enter");
      assert.equal(writes.filter(w=>w==="POST /api/teams/red/members").length,2);
      await replay.click();
      assert.ok(Number(await page.getByTestId("agent-teams-replay-range").getAttribute("max")) >= historyBeforeRevive,
        "same-team receipt refresh preserves the history");
      assert.equal(await attention.getByText("Revive acknowledged;",{exact:false}).count(),0);
      await page.getByRole("button", {name:"Back to live"}).click();
      await attention.getByText("Revive acknowledged;",{exact:false}).waitFor();
      await page.locator(".agent-teams-member-chip").last().click();
      const composer = page.getByTestId("agent-teams-member-composer");
      await composer.locator("textarea").fill("fixture-only instruction");
      await page.getByTestId("agent-teams-member-send").click();
      await composer.getByRole("alert").filter({hasText:"Delivery could not be confirmed."}).waitFor();
      assert.equal(await composer.locator("textarea").inputValue(),"fixture-only instruction");
      const send=page.getByTestId("agent-teams-member-send");
      assert.ok(await send.isDisabled());
      // Closing and reopening the inspector cannot silently unlock an unknown delivery.
      await page.getByTestId("agent-teams-member-inspector").locator("header button").first().click();
      await composer.waitFor({state:"detached"});
      const communicationPane=page.getByTestId("agent-teams-communication-pane");
      if(await communicationPane.isVisible())await communicationPane.locator("button").filter({hasText:"✕"}).click();
      await page.locator(".agent-teams-member-chip").last().click();
      await composer.getByRole("alert").filter({hasText:"Delivery could not be confirmed."}).waitFor();
      assert.ok(await send.isDisabled());
      // A missing/ongoing record and a mismatched echo never unlock the
      // held original; only its actual stored acknowledgement may do so.
      const check=composer.getByTestId("agent-teams-direct-receipt-check");
      const beforeReadWrites=writes.length;
      await check.click();await composer.locator('[data-direct-readback="pending"]').waitFor();
      assert.ok(await send.isDisabled());
      for(const [locale,text] of [["zh-CN","核对已记录回执"],["zh-TW","核對已記錄回執"],["en","Check recorded receipt"]]){
        await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
        await check.filter({hasText:text}).waitFor();
      }
      receiptMode="wrong";await check.click();await composer.locator('[data-direct-readback="unavailable"]').waitFor();
      assert.ok(await send.isDisabled());
      receiptMode="confirmed";await check.click();await composer.locator('[data-direct-receipt="buffered"]').waitFor();
      await composer.getByText(/Original recorded acknowledgement/).waitFor();
      assert.equal(receiptReads,3);assert.equal(writes.length,beforeReadWrites);
      assert.equal(await composer.locator("textarea").inputValue(),"");
      assert.ok(await send.isDisabled());assert.equal(await check.count(),0);
      // Explicit review remains for unresolved other operations.
      const review=composer.getByRole("button",{name:"I reviewed the evidence; discard this draft"});
      // A contradictory target receipt remains unknown even with exact echo.
      directReceipt={ok:true,to:"QA",modeRequested:"followup",modeUsed:"followup",outcome:"buffered",interrupted:false,messageId:"mail-1",targets:[{to:"QA",outcome:"failed"}]};
      await composer.locator("textarea").fill("different synthetic message");await send.click();
      await composer.getByRole("alert").filter({hasText:"Delivery could not be confirmed."}).waitFor();
      assert.equal(await composer.locator("textarea").inputValue(),"different synthetic message");
      for(const [locale,text] of [["zh-CN","我已核对证据，丢弃本条草稿"],["zh-TW","我已核對證據，捨棄本則草稿"],["en","I reviewed the evidence; discard this draft"]]){
        await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
        await composer.getByRole("button",{name:text}).waitFor();
      }
      await review.click();await composer.locator("textarea").fill("another synthetic message");
      directReceipt={ok:true,to:"QA",modeRequested:"followup",modeUsed:"followup",outcome:"buffered",interrupted:false,messageId:"mail-2"};
      await send.click();await composer.locator('[data-direct-receipt="buffered"]').waitFor();
      assert.equal(await composer.locator("textarea").inputValue(),"");
      await composer.getByText("Message saved to the mailbox; live delivery is not confirmed.",{exact:true}).waitFor();
      // An in-flight admitted operation stays held after navigation; do not
      // allow the manual unknown-review action until transport settles.
      deferMessage=true;directReceipt={};
      await composer.locator("textarea").fill("new in-flight fixture");await send.click();
      await messageEntered.promise;
      try{
        await page.getByTestId("agent-teams-member-inspector").locator("header button").first().click();
        await composer.waitFor({state:"detached"});
        if(await communicationPane.isVisible())await communicationPane.getByRole("button",{name:"Close communication feed"}).click();
        await page.locator(".agent-teams-member-chip").last().click();
        await composer.getByText("Sending…",{exact:true}).waitFor();
        assert.ok(await send.isDisabled());assert.equal(await review.count(),0);
      }finally{messageRelease.resolve();}
      await composer.getByRole("alert").filter({hasText:"Delivery could not be confirmed."}).waitFor();
      assert.ok(await send.isDisabled());
      receiptMode="legacy";await composer.getByTestId("agent-teams-direct-receipt-check").click();
      await composer.locator('[data-direct-readback="legacy"]').waitFor();
      assert.ok(await send.isDisabled());assert.equal(receiptReads,4);
      // The same directory and member ID in a new incarnation must not keep
      // the earlier inspector's actionable controls open.
      incarnationId = "third";
      await page.getByTestId("agent-teams-member-inspector").waitFor({state:"detached"});
      assert.deepEqual(writes, ["POST /api/teams/red/members","POST /api/teams/red/members","POST /api/teams/red/message","POST /api/teams/red/message","POST /api/teams/red/message","POST /api/teams/red/message"]);
      assert.deepEqual(reviveRequests, Array.from({length:2},()=>({
        action:"revive",names:["QA"],resetCircuit:true,identity:{incarnationId:"second",leadSessionId:"lead-session"},
        targets:[{name:"QA",memberId:"qa",expectedSessionId:null}],
      })));
      assert.deepEqual(errors, []);
      console.log(`PASS: real workbench at ${width}px (newest/older replay, read-only inspection, explicit live return, scoped original message receipt readback, pending/mismatched/legacy held; no extra writes)`);
    } finally { messageRelease.resolve();await page.close(); }
  }
} finally { await browser?.close(); await new Promise(resolve => server.close(resolve)); }
