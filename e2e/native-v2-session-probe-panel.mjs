// Actual dialog and React panel with isolated correlated transport fixtures.
// Native host execution is separately proven by the Rust/WebView smoke gate.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdir,readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const fixture=JSON.parse(await readFile("tests/fixtures/synthetic-v2-session-replay-receipt.json","utf8"));
const pages=JSON.parse(await readFile("tests/fixtures/synthetic-v2-session-event-pages.json","utf8"));
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider} from "./hooks/useI18n";
import {SyntheticV2DeveloperEntryWithContext} from "./components/AgentTeams/SyntheticV2DeveloperEntry";
import {SyntheticV2SessionProbePanelWithContext} from "./components/AgentTeams/SyntheticV2SessionProbePanel";
import {queryNativeV2ProbeCapabilityWithContext} from "./lib/team-contract/native-v2-capability";
import {preflightNativeV2SessionWithContext,queryNativeV2SessionReceiptWithContext,NATIVE_V2_SESSION_CAPABILITY_COMMAND} from "./lib/team-contract/native-v2-session-client";
const receipt=${JSON.stringify(fixture.receiptJson)},eventPages=${JSON.stringify(pages.eventPages)},root="http://127.0.0.1:30142/";
const env={independentDevelopment:true,nativeBridgePresent:true,href:root};
const oldCap={schemaVersion:1,kind:"native-independent-v2-rehearsal-capability",edition:"independent-dev",root,feature:"independent-v2-probe",queryFeature:true,queryOptIn:true,v2OptIn:true,isolatedRunner:true,instanceId:"1".repeat(64),capabilityId:"2".repeat(64)};
const cap={...oldCap,kind:"native-independent-v2-session-rehearsal-capability",sessionOptIn:true,instanceId:"3".repeat(64),capabilityId:"4".repeat(64)};
window.__calls=[];window.__release=null;
const oldContext={...env,invoke:async(command,args)=>{window.__calls.push({command,args});return {status:"verified",requestId:args.requestId,capability:oldCap};}};
const sessionContext={...env,invoke:async(command,args)=>{
 window.__calls.push({command,args});
 if(command===NATIVE_V2_SESSION_CAPABILITY_COMMAND){
   return new URLSearchParams(location.search).has("unsupported")?{status:"unsupported",requestId:args.requestId}:{status:"verified",requestId:args.requestId,capability:cap};
 }
 const request=JSON.parse(args.serialized);
 return await new Promise(resolve=>{window.__release=()=>resolve({status:"reply",requestId:request.requestId,serialized:receipt,eventPages});});
}};
const getEnvironment=()=>env;
function Fixture(){return <I18nProvider><SyntheticV2DeveloperEntryWithContext getEnvironment={getEnvironment}
 preflight={options=>queryNativeV2ProbeCapabilityWithContext(oldContext,options)} query={()=>{throw new Error("old command not requested");}}
 sessionPanel={<SyntheticV2SessionProbePanelWithContext getEnvironment={getEnvironment}
 preflight={options=>preflightNativeV2SessionWithContext(sessionContext,options)}
 query={(capability,options)=>queryNativeV2SessionReceiptWithContext(sessionContext,capability,options)}/>}/></I18nProvider>}
createRoot(document.querySelector("#root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
  const path=req.url?.split("?")[0];
  if(path==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
  if(path==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
  if(path!=="/"){res.statusCode=404;return res.end();}
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`,path="test-results/native-v2-session-probe-panel";
await mkdir(path,{recursive:true});
let browser;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  // Explicit representative case by default; root runs broader native smoke.
  const page=await browser.newPage({viewport:{width:390,height:800},hasTouch:true,reducedMotion:"reduce"});
  const errors=[],writes=[];
  await pinLocale(page,"zh-CN");
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{
    const r=route.request();if(!r.url().startsWith(base))return route.abort();
    if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
    return route.continue();
  });
  try{
    await page.goto(base);
    await page.evaluate(()=>document.documentElement.classList.add("dark"));
    const entry=page.getByTestId("v2-developer-entry");
    await entry.waitFor();
    const records=()=>page.evaluate(()=>window.__calls);
    assert.equal((await records()).filter(r=>r.command.includes("session_probe")).length,0,"closed dialog performs no session probe read");
    await entry.click();
    const panel=page.getByTestId("synthetic-v2-session-probe-panel"),run=page.getByTestId("v2-session-run-probe");
    await panel.waitFor();
    assert.equal((await records()).filter(r=>r.command==="command_independent_team_v2_session_probe").length,0);
    await run.click();
    await page.waitForFunction(()=>typeof window.__release==="function");
    await run.dispatchEvent("click");
    await page.evaluate(()=>window.__release());
    await page.waitForFunction(()=>document.querySelector('[data-testid="v2-session-probe-status"]')?.getAttribute("data-phase")==="finished");
    for(const [id,value] of [["v2-session-accepted","1/4"],["v2-session-pending","3"],["v2-session-occupied","0/2"],["v2-session-revision","3"]])
      assert.equal(await page.getByTestId(id).textContent(),value);
    assert.equal(await page.locator('[data-testid="v2-session-task-list"] [data-task-state="accepted"]').count(),1);
    const firstPage=page.getByTestId("v2-session-event-page"),count=page.getByTestId("v2-session-event-count");
    const prev=page.getByTestId("v2-session-event-previous"),next=page.getByTestId("v2-session-event-next");
    assert.equal(await count.textContent(),"2");
    assert.equal(await prev.isDisabled(),true);assert.equal(await next.isDisabled(),false);
    assert.deepEqual(await firstPage.locator("[data-event-revision]").evaluateAll(rows=>rows.map(row=>row.dataset.eventRevision)),["1","2"]);
    await next.click();await page.waitForFunction(()=>document.querySelector('[data-testid="v2-session-event-count"]')?.textContent==="1");
    assert.deepEqual(await firstPage.locator("[data-event-revision]").evaluateAll(rows=>rows.map(row=>row.dataset.eventRevision)),["3"]);
    assert.equal(await next.isDisabled(),true);assert.equal(await prev.isDisabled(),false);
    await prev.click();await page.waitForFunction(()=>document.querySelector('[data-testid="v2-session-event-count"]')?.textContent==="2");
    const all=await records();assert.equal(all.filter(r=>r.command==="command_independent_team_v2_session_probe").length,1);
    assert.equal(all.filter(r=>r.command==="preflight_independent_team_v2_session_probe").length,3);
    assert.ok(!all.some(r=>r.command==="command_independent_team_v2_probe"));
    await page.getByTestId("v2-session-receipt-source").scrollIntoViewIfNeeded();
    await page.screenshot({path:`${path}/390-dark-zh-CN.png`});
    await page.getByTestId("v2-developer-close").click();
    await entry.click();
    await panel.waitFor();
    assert.equal(await run.getAttribute("aria-disabled"),"true","same native scope spent across dialog remount");
    await page.goto(base+"?unsupported");
    await entry.waitFor();await entry.click();
    await page.waitForFunction(()=>window.__calls.some(r=>r.command==="preflight_independent_team_v2_session_probe"));
    assert.equal(await panel.count(),0);
    assert.equal((await records()).filter(r=>r.command==="command_independent_team_v2_session_probe").length,0);
    assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
    console.log("PASS: actual developer dialog, independent session capability, explicit one-use command, exact replay statistics, unsupported hidden");
  }finally{await page.close();}
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
