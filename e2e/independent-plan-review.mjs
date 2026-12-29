// Actual PlanCard, PlanEditor and useTeamPlan with an isolated synthetic API.
// Polling a concurrent revision must preserve the draft and block writes.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const initial = {
  planId: "p1", sessionId: "lead", teamName: "demo", incarnationId: "inc1",
  state: "review_pending", revision: 3, updatedAt: 0,
  leaderRuntime: { providerId: "fixture", modelId: "default" },
  members: [{ id: "m1", name: "builder", agentType: "worker", runtime: { providerId: "fixture", modelId: "old" } },
    { id: "m2", name: "qa", agentType: "worker", runtime: { providerId: "fixture", modelId: "qa" } }],
  tasks: [{ id: "t1", subject: "build", dependencies: [], ownerId: "m1" }],
};
const source = `
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider} from "./hooks/useI18n";
import {useTeamPlan} from "./hooks/useTeamPlan";
import {AgentTeamPlanCard} from "./components/AgentTeams/AgentTeamPlanCard";
function Fixture(){
 const p=useTeamPlan("demo");
 return <AgentTeamPlanCard {...p} defaultModelRef="fixture/default" onApprove={(edits,reviewed)=>void p.saveAndApprove(edits,reviewed)} onReload={p.refresh}/>;
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: "jsx" }, bundle: true, platform: "browser", format: "iife", write: false, jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } });
const css = (await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
let current = initial;
let writes = [];
let external = [];
const server = createServer(async (req, res) => {
 if(req.url==="/bundle.js") {res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css") {res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url==="/") {return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');}
 res.setHeader("Content-Type","application/json");
 if(req.method==="GET" && req.url==="/api/teams/demo/plan") return res.end(JSON.stringify({plan:current}));
 if(req.method!=="GET") {
  let body=""; for await(const part of req)body+=part;
  writes.push({method:req.method,url:req.url,body:JSON.parse(body||"{}")});
  if(req.url==="/api/teams/demo/plan/approve" && req.method==="POST"){
   return res.end(JSON.stringify({ok:true,requestId:`desktop-approve-${current.planId}-r${current.revision}`,approvalDelivery:"delivered"}));
  }
  res.statusCode=400; return res.end("{}");
 }
 res.statusCode=404; return res.end("{}");
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,390]){
  current=structuredClone(initial); writes=[]; external=[];
  const page=await browser.newPage({viewport:{width,height:800},reducedMotion:"reduce"});
  const errors=[]; page.on("pageerror",err=>errors.push(err.message));
  await pinLocale(page,"en");
  await page.route("**/*",route=>{
    if(!route.request().url().startsWith(base)){external.push(route.request().url());return route.abort();}
    return route.continue();
  });
  try {
   await page.goto(base);
   await page.getByTestId("team-plan-open").click();
   const editor=page.getByTestId("team-plan-editor");
   const approve=page.getByTestId("team-plan-approve");
   const isolation=editor.locator('label').filter({hasText:/worktree/i}).locator('input[type=checkbox]');
   await isolation.check();
   assert.ok(await editor.locator('[data-member-id="m1"]').getByText("worktree",{exact:true}).isVisible());
   current={...initial,revision:4,members:[{...initial.members[0],runtime:{providerId:"fixture",modelId:"new"}},initial.members[1]],tasks:[{...initial.tasks[0],ownerId:"m2"}]};
   await page.getByTestId("team-plan-conflict").waitFor({timeout:8000});
   assert.ok(await approve.isDisabled(),"old review disabled");
   assert.ok(await isolation.isChecked(),"draft retained");
   assert.match(await editor.locator('[data-member-id="m1"]').innerText(),/fixture\/old/);
   assert.deepEqual(writes,[],"poll must not save or approve");
   await page.getByTestId("team-plan-reload-draft").click();
   await page.getByTestId("team-plan-conflict").waitFor({state:"detached"});
   assert.equal(await isolation.isChecked(),false);
   assert.match(await editor.locator('[data-member-id="m1"]').innerText(),/fixture\/new/);
   await approve.click();
   await approve.waitFor({state:"detached"});
   assert.deepEqual(writes,[{method:"POST",url:"/api/teams/demo/plan/approve",body:{planId:"p1",sessionId:"lead",incarnationId:"inc1",expectedRevision:4}}]);
   assert.deepEqual(errors,[]); assert.deepEqual(external,[]);
   console.log(`plan review ${width}: stale draft retained, zero stale writes, exact new approval`);
  } finally {await page.close();}
 }
} finally {await browser?.close();server.close();}
