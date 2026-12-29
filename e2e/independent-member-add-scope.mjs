// Isolated actual DispatchPanel. No real host/model calls, only fixture HTTP.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const bundle=await build({
 stdin:{contents:`
 import React,{useState} from "react";
 import {createRoot} from "react-dom/client";
 import {I18nProvider} from "./hooks/useI18n";
 import {DispatchPanel} from "./components/AgentTeams/DispatchPanel";
 function Fixture(){
  const [scope,setScope]=useState("live");
  window.setScope=setScope;
  return <I18nProvider>{scope!=="replay"&&<DispatchPanel key={scope} team="demo"
    addIdentity={scope==="unknown"?null:{incarnationId:scope+"-gen",leadSessionId:"lead"}}/>}</I18nProvider>;
 }
 createRoot(document.getElementById("root")).render(<Fixture/>);
 `,resolveDir:process.cwd(),loader:"jsx"},bundle:true,write:false,platform:"browser",jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}
});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
try {
 for(const width of [1280,390]){
  const page=await browser.newPage({viewport:{width,height:800}});
  await pinLocale(page,"en");
  const requests=[],errors=[];
  let release;
  const held=new Promise(resolve=>{release=resolve;});
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.hostname!=="member-add.test") return route.abort();
   if(url.pathname==="/") return route.fulfill({contentType:"text/html",body:'<!doctype html><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/app.js"></script>'});
   if(url.pathname==="/app.js") return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
   if(url.pathname==="/style.css") return route.fulfill({contentType:"text/css",body:css});
   if(url.pathname==="/api/teams/demo/workload")return route.fulfill({json:{
    members:[{name:"busy",state:"running",runningCount:1,pendingCount:1}],quota:{perTeamLimit:64,globalLimit:64,rosterWorkers:1,globalWorkers:1},suggestions:[{kind:"add-member",ticketId:"t1",reason:"queued"}],orphans:[] }});
   if(url.pathname!=="/api/teams/demo/members"||req.method()!=="POST")return route.fulfill({status:404,json:{}});
   const data=req.postDataJSON();requests.push(data);
   assert.equal(data.identity.leadSessionId,"lead");
   const results=data.members.map(m=>({name:m.name,status:"spawned",agentId:"agent-"+m.name,sessionId:"session-"+m.name}));
   if(data.identity.incarnationId==="live-gen") {await held;return route.fulfill({json:{team:"demo",action:"add",ok:true,results}});}
   if(data.identity.incarnationId==="fresh-gen") return route.fulfill({json:{team:"demo",action:"add",ok:true,results:[...results,...results]}});
   return route.fulfill({status:409,json:{team:"demo",action:"add",ok:false,code:"team_scope_changed",results:[results[0],{name:data.members[1].name,status:"uncertain",code:"team_scope_changed"}]}});
  });
  const choose=async(names)=>{
   await page.locator('[data-kind="add-member"] .agent-teams-dispatch-execute').click();
   await page.getByTestId("agent-teams-dispatch-member-names").fill(names.join(","));
   return page.locator(`button[data-batch-size="${names.length}"]`);
  };
  try {
   await page.goto("http://member-add.test/");
   const names=Array.from({length:24},(_,i)=>"worker-"+i);
   await (await choose(names)).click();
   await page.waitForFunction(()=>document.querySelector('[data-members-progress="0"]'));
   for(let i=0;requests.length<2&&i<50;i++)await page.waitForTimeout(100);
   assert.equal(requests.length,2);assert.equal(requests[0].members.length,8);assert.equal(requests[1].members.length,8);
   await page.evaluate(()=>window.setScope("replay"));await page.getByTestId("agent-teams-dispatch").waitFor({state:"detached"});
   release(); await page.waitForTimeout(450);
   assert.equal(requests.length,2,"unsent third chunk stopped after unmount");
   await page.evaluate(()=>window.setScope("fresh"));
   await (await choose(["new"])).click();
   await page.locator('[data-member-status="uncertain"]').waitFor();
   assert.equal(await page.locator('[data-member-status="spawned"]').count(),0);
   assert.equal(requests.length,3);
   assert.equal(await page.getByTestId("agent-teams-dispatch-member-names").inputValue(),"");
   await page.evaluate(()=>window.setScope("conflict"));
   await (await choose(names)).click();
   await page.locator('[data-member-status="not_sent"]').first().waitFor();
   await page.waitForTimeout(450);
   assert.ok(requests.length<=5,"scope conflict stopped remaining dispatch");
   assert.ok(await page.locator('[data-member-status="uncertain"]').count()>=1);
   assert.ok(await page.locator('[data-member-status="spawned"]').count()>=1);
   await page.evaluate(()=>window.setScope("unknown"));
   const submit=await choose(["no-identity"]);assert.equal(await submit.isDisabled(),true);
   assert.deepEqual(errors,[]);
   console.log(`scoped add ${width}: stopped unsent, rejected duplicate receipt, conflict preserved partial, unknown scope disabled`);
  } finally {release();await page.close();}
 }
} finally {await browser.close();}
