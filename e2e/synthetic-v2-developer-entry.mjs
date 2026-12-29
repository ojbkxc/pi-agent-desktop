// Isolated browser harness for the gated native developer root entry. No production
// mount, native host invocation, journal writes, model or user-data reads.
// The bridge callback is deliberately mocked; the actual pinned consumer,
// replay verification and renderer are exercised unchanged.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

// Optional focused repetitions are for local reproduction; invalid values
// must not produce a zero-case green run.
const widthFilter=process.env.E2E_V2_DEVELOPER_WIDTH;
const themeFilter=process.env.E2E_V2_DEVELOPER_THEME;
const repeats=Number(process.env.E2E_V2_DEVELOPER_REPEATS??1);
assert.ok(widthFilter===undefined||["1280","384","320"].includes(widthFilter),"E2E_V2_DEVELOPER_WIDTH must be 1280, 384 or 320");
assert.ok(themeFilter===undefined||["light","dark"].includes(themeFilter),"E2E_V2_DEVELOPER_THEME must be light or dark");
assert.ok(Number.isInteger(repeats)&&repeats>=1&&repeats<=20,"E2E_V2_DEVELOPER_REPEATS must be an integer in 1..20");

const fixture=JSON.parse(await readFile("tests/fixtures/synthetic-v2-replay-receipts.json","utf8"));
const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SyntheticV2DeveloperEntry,SyntheticV2DeveloperEntryWithContext} from "./components/AgentTeams/SyntheticV2DeveloperEntry";
import {queryNativeV2ReceiptWithContext,NATIVE_V2_PROBE_ROOT} from "./lib/team-contract/native-v2-probe";
import {queryNativeV2ProbeCapabilityWithContext} from "./lib/team-contract/native-v2-capability";
const fixture=${JSON.stringify(fixture)};
window.__events=[];window.__release={};window.__escaped=0;
window.addEventListener("keydown",event=>{if(event.key==="Escape"&&!event.defaultPrevented)window.__escaped++;});
const validEnv={independentDevelopment:true,nativeBridgePresent:true,href:NATIVE_V2_PROBE_ROOT};
function cap(scenario,replace=false){
 return {schemaVersion:1,kind:"native-independent-v2-rehearsal-capability",edition:"independent-dev",root:NATIVE_V2_PROBE_ROOT,
 feature:"independent-v2-probe",queryFeature:true,queryOptIn:true,v2OptIn:true,isolatedRunner:true,
 instanceId:(replace?"c":"a").repeat(64),capabilityId:Array.from(scenario).map(c=>c.charCodeAt(0).toString(16)).join("").padEnd(64,"0")};
}
function Mock({scenario}){
 const environment=scenario==="ordinary"?{...validEnv,independentDevelopment:false}:scenario==="wrong-root"?{...validEnv,href:NATIVE_V2_PROBE_ROOT+"#x"}:validEnv;
 const preflight=options=>queryNativeV2ProbeCapabilityWithContext({...environment,invoke:async(command,{requestId})=>{
   const n=window.__events.filter(e=>e.scenario===scenario&&e.kind==="preflight").length+1;
   window.__events.push({scenario,kind:"preflight",command,requestId,n});
   if(scenario==="unsupported"||scenario==="revoked-before"&&n===2||scenario==="revoked-after"&&n===3)return {status:"unsupported",requestId};
   if(scenario==="failed")throw Error("private native diagnostic");
   if(scenario==="read-timeout")await new Promise(resolve=>window.__release[scenario]=resolve);
   return {status:"verified",requestId:scenario==="foreign"?"foreign":requestId,capability:cap(scenario,scenario==="different-after"&&n===3)};
 }},{...options,...(scenario==="read-timeout"?{timeoutMs:40}:{})});
 const query=options=>queryNativeV2ReceiptWithContext({desktop:true,href:NATIVE_V2_PROBE_ROOT,invoke:async(command,{serialized})=>{
   const request=JSON.parse(serialized);
   window.__events.push({scenario,kind:"probe",command,request});
   if(scenario==="cancel")await new Promise(resolve=>window.__release[scenario]=resolve);
   return {status:"reply",requestId:request.requestId,serialized:fixture.cases[2].receiptJson};
 }},options);
 return <SyntheticV2DeveloperEntryWithContext getEnvironment={()=>environment} preflight={preflight} query={query}/>;
}
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [scenario,setScenario]=useState("ordinary");
 // Deliberately allow stale previous-scenario DOM to survive the trigger.
 // A scenario transition is asynchronous in React; waiting for any matching
 // entry is insufficient when both old and new scenarios expose it.
 window.setScenario=next=>setTimeout(()=>setScenario(next),next==="cancel"?120:0);
 return <main style={{padding:12,minWidth:0}}>
  <p data-testid="fixture-banner">Isolated browser fixture — native preflight and rehearsal bridge are simulated. No real native host invocation.</p>
  <input aria-label="Ordinary app input" defaultValue="Existing unmodified draft"/>
  <div data-testid="ordinary-root"><SyntheticV2DeveloperEntry/></div>
  <div data-testid="mock-scenario" data-scenario={scenario}><Mock key={scenario} scenario={scenario}/></div>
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
const out="test-results/synthetic-v2-developer-entry";
await mkdir(out,{recursive:true});
const copy={
 en:{title:"Isolated V2 developer rehearsal",done:"The fixed synthetic receipt was verified."},
 "zh-CN":{title:"隔离 V2 开发演练",done:"固定合成回执已核实。"},
 "zh-TW":{title:"隔離 V2 開發演練",done:"固定合成回執已核實。"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,384,320].filter(value=>widthFilter===undefined||String(value)===widthFilter))
 for(const colorScheme of ["light","dark"].filter(value=>themeFilter===undefined||value===themeFilter))
 for(let repeat=0;repeat<repeats;repeat++){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=384,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],unexpected=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin===base&&req.method()==="GET"&&["/","/bundle.js","/style.css","/favicon.ico"].includes(url.pathname))return route.continue();
   unexpected.push(req.method()+" "+req.url());return route.abort();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const entry=page.getByTestId("v2-developer-entry"),dialog=page.getByTestId("v2-developer-dialog"),run=dialog.getByTestId("v2-run-probe"),close=dialog.getByTestId("v2-developer-close"),accepted=dialog.getByTestId("v2-accepted");
   const committedScenario=scenario=>page.locator(`[data-testid="mock-scenario"][data-scenario="${scenario}"]`);
   const set=async scenario=>{
    await page.evaluate(scenario=>window.setScenario(scenario),scenario);
    // A visible entry belonging to the previous eligible capability is not
    // evidence that the new React mount exists or has read native preflight.
    await committedScenario(scenario).waitFor({state:"attached"});
   };
   const events=()=>page.evaluate(()=>window.__events);
   const kinds=async scenario=>(await events()).filter(e=>e.scenario===scenario).map(e=>e.kind);
   const waitReads=(scenario,n)=>page.waitForFunction(({scenario,n})=>window.__events.filter(e=>e.scenario===scenario&&e.kind==="preflight").length>=n,{scenario,n});
   const activate=async locator=>{await locator.focus();await page.keyboard.press("Enter");};
   const open=async scenario=>{
    await set(scenario);
    await waitReads(scenario,1);
    const scopedEntry=committedScenario(scenario).getByTestId("v2-developer-entry");
    const scopedDialog=committedScenario(scenario).getByTestId("v2-developer-dialog");
    await scopedEntry.waitFor();
    await activate(scopedEntry);
    await scopedDialog.waitFor();
    await scopedDialog.getByTestId("v2-developer-close").waitFor();
   };
   await page.getByTestId("fixture-banner").waitFor();
   assert.equal(await entry.count(),0);assert.deepEqual(await events(),[]);
   await set("wrong-root");await page.waitForTimeout(20);assert.equal(await entry.count(),0);assert.deepEqual(await events(),[]);
   for(const scenario of ["unsupported","failed","foreign","read-timeout"]){
    await set(scenario);await waitReads(scenario,1);await page.waitForTimeout(80);
    assert.equal(await entry.count(),0);
    if(scenario==="read-timeout"){await page.evaluate(()=>window.__release["read-timeout"]?.());await page.waitForTimeout(30);assert.equal(await entry.count(),0);}
    assert.deepEqual(await kinds(scenario),["preflight"]);
   }
   // Revoke before user execution; no probe RPC is permitted.
   await open("revoked-before");assert.deepEqual(await kinds("revoked-before"),["preflight"]);
   await activate(run);await entry.waitFor({state:"detached"});assert.deepEqual(await kinds("revoked-before"),["preflight","preflight"]);
   // Revoke or replace after a real verified mock probe; old capability cannot display receipt.
   for(const scenario of ["revoked-after","different-after"]){
    await open(scenario);await activate(run);await entry.waitFor({state:"detached"});
    assert.deepEqual(await kinds(scenario),["preflight","preflight","probe","preflight"]);assert.equal(await accepted.count(),0);
   }
   await open("valid");assert.deepEqual(await kinds("valid"),["preflight"]);assert.equal(await close.evaluate(el=>document.activeElement===el),true);
   await activate(run);await accepted.waitFor();assert.equal(await accepted.textContent(),"2/4");
   assert.deepEqual(await kinds("valid"),["preflight","preflight","probe","preflight"]);
   assert.equal(await run.getAttribute("aria-disabled"),"true");
   await run.evaluate(el=>{el.click();el.click();});assert.deepEqual(await kinds("valid"),["preflight","preflight","probe","preflight"]);
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await dialog.getByRole("heading",{name:labels.title,exact:true}).waitFor();
    await dialog.getByText(labels.done,{exact:false}).waitFor();
    const bounds=await dialog.boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width+1,JSON.stringify(bounds));
    const rect=await close.boundingBox();if(width<=384)assert.ok(rect.height>=44);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await page.keyboard.press("Escape");await dialog.waitFor({state:"detached"});assert.equal(await entry.evaluate(el=>document.activeElement===el),true);
   assert.equal(await page.evaluate(()=>window.__escaped),0,"dialog Escape must not stop underlying chat");
   assert.equal(await page.getByRole("textbox",{name:"Ordinary app input"}).inputValue(),"Existing unmodified draft");
   // Closing a pending modal aborts local waiting; late response is discarded.
   await open("cancel");await activate(run);
   await page.waitForFunction(()=>typeof window.__release.cancel==="function");await page.keyboard.press("Escape");
   await dialog.waitFor({state:"detached"});await page.evaluate(()=>window.__release.cancel());await page.waitForTimeout(30);
   assert.deepEqual(await kinds("cancel"),["preflight","preflight","probe"]);
   await activate(entry);await dialog.waitFor();await dialog.getByText("This capability has already been used.",{exact:false}).waitFor();
   assert.equal(await accepted.count(),0);await run.evaluate(el=>el.click());assert.deepEqual(await kinds("cancel"),["preflight","preflight","probe"]);
   await activate(close);await dialog.waitFor({state:"detached"});
   const all=await events();
   for(const record of all){
    if(record.kind==="preflight"){assert.equal(record.command,"preflight_independent_team_v2_probe");assert.match(record.requestId,/^cap-/);}
    else {assert.equal(record.command,"command_independent_team_v2_probe");assert.equal(record.request.fixtureId,"fixture-v2-dag");assert.equal(record.request.planSha256,fixture.planSha256);}
   }
   assert.equal(await page.getByTestId("ordinary-root").locator("[data-testid=v2-developer-entry]").count(),0);
   assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: native preflight gate, before/after revocation, one explicit synthetic rehearsal, modal focus and no real writes; three locales`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
