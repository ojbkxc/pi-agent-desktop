// Actual lifecycle UI, isolated fixture responses. No real stop or deletion.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { pinLocale } from "./helpers/locale.mjs";
const bundle=await build({stdin:{contents:`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider} from "./hooks/useI18n";
import {TeamLifecycleActions} from "./components/AgentTeams/TeamLifecycleActions";
function Fixture(){
 const [scope,setScope]=useState("old");
 const [done,setDone]=useState(0),[reads,setReads]=useState(0);
 window.setScope=setScope;
 return <I18nProvider><TeamLifecycleActions key={scope} team="demo" displayName="Demo" memberCount={1}
 identity={scope==="unknown"?null:{incarnationId:scope+"-gen",leadSessionId:"lead"}}
 onDone={()=>setDone(v=>v+1)} onRefresh={()=>setReads(v=>v+1)}/>
 <output id="done">{done}</output><output id="reads">{reads}</output></I18nProvider>
}
createRoot(document.getElementById("root")).render(<Fixture/>);
`,resolveDir:process.cwd(),loader:"jsx"},bundle:true,write:false,platform:"browser",jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
try{
 for(const width of [1280,390]){
  const page=await browser.newPage({viewport:{width,height:800}});
  await pinLocale(page,"en");
  const sent=[],errors=[];
  let release;const held=new Promise(resolve=>{release=resolve;});
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",async route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.hostname!=="lifecycle.test")return route.abort();
   if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div><link rel="stylesheet" href="/style.css"><script src="/app.js"></script>'});
   if(url.pathname==="/app.js")return route.fulfill({contentType:"text/javascript",body:bundle.outputFiles[0].text});
   if(url.pathname==="/style.css")return route.fulfill({contentType:"text/css",body:css});
   assert.equal(url.pathname,"/api/teams/demo/lifecycle");assert.equal(req.method(),"POST");
   const body=req.postDataJSON();sent.push(body);
   assert.equal(body.identity.leadSessionId,"lead");
   const receipt={team:"demo",action:body.action,identity:body.identity,ok:true,removed:body.action==="reclaim",results:[{memberId:"m",name:"qa",status:"stopped"}]};
   if(body.identity.incarnationId==="old-gen")return route.fulfill({json:{...receipt,team:"other"}});
   if(body.identity.incarnationId==="held-gen"){await held;return route.fulfill({json:receipt});}
   return route.fulfill({json:receipt});
  });
  const reclaim=async()=>{
   await page.locator(".team-lifecycle-reclaim").click();
   await page.getByTestId("reclaim-confirm").locator(".team-lifecycle-confirm-danger").click();
  };
  try{
   await page.goto("http://lifecycle.test/");
   await reclaim();
   await page.getByText(/Outcome unconfirmed/).waitFor();
   assert.equal(await page.locator(".team-lifecycle-reclaim").isDisabled(),true);
   assert.equal(await page.locator(".team-lifecycle-stop").isDisabled(),true);
   assert.equal(await page.locator("#done").innerText(),"0");
   await page.getByRole("button",{name:"Refresh",exact:true}).click();
   assert.equal(await page.locator("#reads").innerText(),"1");
   assert.equal(sent.length,1,"refresh is read-only");
   await page.evaluate(()=>window.setScope("held"));await reclaim();
   for(let i=0;sent.length<2&&i<40;i++)await page.waitForTimeout(50);
   assert.equal(sent.length,2);
   await page.evaluate(()=>window.setScope("fresh"));release();await page.waitForTimeout(120);
   assert.equal(await page.locator("#done").innerText(),"0","stale success cannot navigate replacement");
   await reclaim();
   await page.waitForFunction(()=>document.querySelector("#done")?.textContent==="1");
   assert.deepEqual(sent.map(r=>r.identity.incarnationId),["old-gen","held-gen","fresh-gen"]);
   await page.evaluate(()=>window.setScope("unknown"));
   assert.equal(await page.locator(".team-lifecycle-reclaim").isDisabled(),true);
   assert.equal(await page.locator(".team-lifecycle-stop").isDisabled(),true);
   assert.deepEqual(errors,[]);
   console.log(`scoped lifecycle ${width}: wrong receipt blocked, read-only refresh, stale success ignored, fresh exact success, unknown identity disabled`);
  }finally{release();await page.close();}
 }
}finally{await browser.close();}
