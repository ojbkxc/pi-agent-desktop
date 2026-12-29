// Isolated browser harness for developer-only capability-gated rehearsal. No production
// mount, native host invocation, journal writes, model or user-data reads.
// The bridge callback is deliberately mocked; the actual pinned consumer,
// replay verification and renderer are exercised unchanged.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const fixture=JSON.parse(await readFile("tests/fixtures/synthetic-v2-replay-receipts.json","utf8"));
const source=`
import React,{useState,useRef} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SyntheticV2ProbePanel,SyntheticV2ProbePanelWithContext} from "./components/AgentTeams/SyntheticV2ProbePanel";
import {queryNativeV2ReceiptWithContext,NATIVE_V2_PROBE_ROOT} from "./lib/team-contract/native-v2-probe";
import {queryNativeV2ProbeCapabilityWithContext} from "./lib/team-contract/native-v2-capability";
const fixture=${JSON.stringify(fixture)};
window.__calls=[];window.__preflights=[];window.__releases={};
const validEnv={independentDevelopment:true,nativeBridgePresent:true,href:NATIVE_V2_PROBE_ROOT};
function cap(id,overrides={}){
 return {schemaVersion:1,kind:"native-independent-v2-rehearsal-capability",edition:"independent-dev",root:NATIVE_V2_PROBE_ROOT,
  feature:"independent-v2-probe",queryFeature:true,queryOptIn:true,v2OptIn:true,isolatedRunner:true,
  instanceId:"a".repeat(64),capabilityId:Array.from(id).map(c=>c.charCodeAt(0).toString(16).padStart(2,"0")).join("").padEnd(64,"0"),...overrides};
}
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [capability,setCapability]=useState(null),[environment,setEnvironment]=useState(validEnv);
 const mode=useRef("valid");
 window.setMode=value=>{mode.current=value;};
 const issue=(raw,options={})=>queryNativeV2ProbeCapabilityWithContext({...validEnv,invoke:async(command,{requestId})=>{
   window.__preflights.push({command,requestId});
   return {status:"verified",requestId,capability:raw};
 }},options);
 window.setCapability=async(id,overrides)=>setCapability(id===null?null:await issue(cap(id,overrides)));
 const preflight=options=>capability?issue(JSON.parse(JSON.stringify(capability)),options):Promise.resolve(null);
 window.setEnvironment=overrides=>setEnvironment({...validEnv,...overrides});
 const query=options=>{
   const selectedMode=mode.current;
   return queryNativeV2ReceiptWithContext({
     desktop:true,href:NATIVE_V2_PROBE_ROOT,
     invoke:async(command,{serialized})=>{
       const request=JSON.parse(serialized);
       window.__calls.push({mode:selectedMode,command,request});
       if(selectedMode==="failure")throw Error("private test diagnostic");
       if(selectedMode.startsWith("held")||selectedMode==="timeout")
         await new Promise(resolve=>window.__releases[selectedMode]=resolve);
       return {status:"reply",requestId:selectedMode==="mismatch"?"foreign-request":request.requestId,
         serialized:fixture.cases[2].receiptJson};
     },
   },{...options,...(selectedMode==="timeout"?{timeoutMs:40}:{})});
 };
 return <main style={{maxWidth:1100,margin:"0 auto",padding:"12px",minWidth:0}}>
   <p data-testid="fixture-banner" style={{fontSize:12,marginBottom:10}}>Isolated browser fixture — caller capability and native bridge are simulated. No real native host invocation.</p>
   <div data-testid="ordinary-wrapper"><SyntheticV2ProbePanel capability={cap("denied")}/></div>
   <SyntheticV2ProbePanelWithContext capability={capability} getEnvironment={()=>environment} preflight={preflight} query={query}/>
 </main>;
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/synthetic-v2-probe-panel";
await mkdir(out,{recursive:true});
const copy={
 en:{heading:"Native V2 rehearsal",run:"Run synthetic rehearsal once",done:"The fixed synthetic receipt was verified.",cancel:"Stop waiting"},
 "zh-CN":{heading:"原生 V2 合成演练",run:"执行一次合成演练",done:"固定合成回执已核实。",cancel:"停止等待"},
 "zh-TW":{heading:"原生 V2 合成演練",run:"執行一次合成演練",done:"固定合成回執已核實。",cancel:"停止等待"},
};
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,384,320])for(const colorScheme of ["light","dark"]){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],unexpected=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin===base&&req.method()==="GET"&&["/","/bundle.js","/style.css","/favicon.ico"].includes(url.pathname))return route.continue();
   unexpected.push(req.method()+" "+req.url());return route.abort();
  });
  try {
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const panel=page.getByTestId("synthetic-v2-probe-panel"),run=panel.getByTestId("v2-run-probe"),cancel=panel.getByTestId("v2-cancel-probe"),
     status=panel.getByTestId("v2-probe-status"),accepted=panel.getByTestId("v2-accepted");
   const setCap=(id,overrides)=>page.evaluate(({id,overrides})=>window.setCapability(id,overrides),{id,overrides});
   const setEnv=overrides=>page.evaluate(overrides=>window.setEnvironment(overrides),overrides);
   const setMode=mode=>page.evaluate(mode=>window.setMode(mode),mode);
   const calls=()=>page.evaluate(()=>window.__calls);
   const phase=expected=>page.waitForFunction(expected=>document.querySelector('[data-testid="v2-probe-status"]')?.dataset.phase===expected,expected);
   const press=async locator=>{await locator.focus();await page.keyboard.press("Enter");};
   const repeat=()=>run.evaluate(el=>{el.click();el.click();});
   const release=mode=>page.evaluate(mode=>window.__releases[mode]?.(),mode);
   assert.equal(await panel.count(),0);assert.equal((await calls()).length,0);
   for(const bad of [{independentDevelopment:false},{nativeBridgePresent:false},{href:"http://127.0.0.1:30142/?probe=1"},{href:"http://localhost:30142/"},{href:"http://127.0.0.1:30141/"}]){
    await setEnv(bad);await setCap("bad-context");
    assert.equal(await panel.count(),0);
   }
   await setEnv({});
   for(const bad of [{queryFeature:false},{v2OptIn:false},{queryOptIn:false},{isolatedRunner:false},{edition:"compatible"}, {root:"http://127.0.0.1:30141/"}]){
    await setCap("invalid",bad);assert.equal(await panel.count(),0);
   }
   assert.equal((await calls()).length,0);
   await setCap("A");await phase("idle");assert.equal((await calls()).length,0);
   await setMode("held-cancel");await press(run);await phase("checking");
   assert.equal(await status.evaluate(el=>document.activeElement===el),true);
   await page.waitForFunction(()=>typeof window.__releases["held-cancel"]==="function");
   await repeat();assert.equal((await calls()).length,1);
   assert.equal(await run.getAttribute("aria-disabled"),"true");assert.equal(await accepted.count(),0);
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await panel.getByRole("button",{name:labels.cancel,exact:true}).waitFor();
    const rect=await cancel.boundingBox();if(width<=384)assert.ok(rect.height>=44);
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await press(cancel);await phase("cancelled");
   assert.equal(await status.evaluate(el=>document.activeElement===el),true);
   await release("held-cancel");await page.waitForTimeout(20);
   assert.equal(await accepted.count(),0);await repeat();assert.equal((await calls()).length,1);
   // Same capability cannot run after revoke/remount, including if a late reply arrived.
   await setCap(null);await panel.waitFor({state:"detached"});
   await setCap("A");await phase("spent");assert.equal(await run.getAttribute("aria-disabled"),"true");
   await repeat();assert.equal((await calls()).length,1);
   // An old in-flight result after capability replacement must not populate the new scope.
   await setCap("B");await phase("idle");await setMode("held-replace");await press(run);await phase("checking");
   await page.waitForFunction(()=>typeof window.__releases["held-replace"]==="function");
   await setEnv({href:"http://127.0.0.1:30142/#other"});await panel.waitFor({state:"detached"});
   await setEnv({});await setCap("C");await phase("idle");await setMode("valid");await press(run);await phase("finished");await accepted.waitFor();
   assert.equal(await accepted.textContent(),"2/4");
   const requestId=(await calls()).at(-1).request.requestId;
   await release("held-replace");await page.waitForTimeout(20);
   await panel.getByTestId("v2-provenance").locator("summary").focus();await page.keyboard.press("Enter");
   await panel.getByText(requestId,{exact:true}).waitFor();
   assert.equal(await panel.getByText((await calls())[1].request.requestId,{exact:true}).count(),0);
   await repeat();assert.equal((await calls()).length,3);
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await panel.getByRole("heading",{name:labels.heading,exact:true}).waitFor();
    await panel.getByText(labels.done,{exact:false}).waitFor();
    const bounds=await panel.boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width+1,JSON.stringify(bounds));
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth+1);assert.equal(overflow,false);
    const rect=await run.boundingBox();if(width<=384)assert.ok(rect.height>=44);
    await run.scrollIntoViewIfNeeded();await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   // Wrong identity, failed bridge, and timed-out native reply are never retried.
   for(const [id,mode] of [["D","mismatch"],["E","failure"],["F","timeout"]]){
    await setCap(id);await phase("idle");await setMode(mode);await press(run);await phase("unavailable");
    assert.equal(await accepted.count(),0);assert.equal(await run.getAttribute("aria-disabled"),"true");
    const count=(await calls()).length;await repeat();assert.equal((await calls()).length,count);
   }
   await release("timeout");await page.waitForTimeout(20);assert.equal(await accepted.count(),0);
   const all=await calls();
   assert.deepEqual(all.map(c=>c.mode),["held-cancel","held-replace","valid","mismatch","failure","timeout"]);
   assert.equal(new Set(all.map(c=>c.request.requestId)).size,6);
   for(const call of all){
    assert.equal(call.command,"command_independent_team_v2_probe");
    assert.equal(call.request.fixtureId,"fixture-v2-dag");
    assert.equal(call.request.planSha256,fixture.planSha256);
    assert.equal(call.request.incarnationId,fixture.plan.incarnationId);
   }
   assert.equal(await page.getByTestId("ordinary-wrapper").locator('[data-testid="synthetic-v2-probe-panel"]').count(),0);
   const reads=await page.evaluate(()=>window.__preflights);
   assert.ok(reads.length>all.length);assert.ok(reads.every(read=>read.command==="preflight_independent_team_v2_probe"&&/^cap-/.test(read.requestId)));
   assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: gated, one-shot, cancel/timeout, scope replacement, exact receipt, three locales, focus and zero real writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
