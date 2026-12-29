// Isolated browser harness for the synthetic V2 receipt view. No production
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
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SyntheticV2ReplayEvidence} from "./components/AgentTeams/SyntheticV2ReplayEvidence";
import {queryNativeV2ReceiptWithContext,NATIVE_V2_PROBE_ROOT} from "./lib/team-contract/native-v2-probe";
const fixture=${JSON.stringify(fixture)};
window.__bridgeCalls=[];
function Fixture(){
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [result,setResult]=useState(null),[checking,setChecking]=useState(false);
 const run=async mode=>{
  if(mode==="reset"){setResult(null);return;}
  if(mode==="forged"){setResult({status:"ready",receipt:JSON.parse(fixture.cases[2].receiptJson),counts:{accepted:4}});return;}
  setChecking(true);
  const next=await queryNativeV2ReceiptWithContext({
   desktop:mode!=="unsupported",href:NATIVE_V2_PROBE_ROOT,
   invoke:async(command,{serialized})=>{
    const request=JSON.parse(serialized);
    window.__bridgeCalls.push({mode,command,request});
    if(mode==="unavailable")throw Error("fixture private diagnostic");
    if(mode==="held")await new Promise(resolve=>window.releaseProbe=resolve);
    if(mode==="scope")return {status:"rejected",code:"scope_mismatch"};
    return {status:"reply",requestId:mode==="mismatch"?"foreign-request":request.requestId,
     serialized:fixture.cases[mode==="old"?1:2].receiptJson};
   },
  });
  setResult(next);setChecking(false);
 };
 window.runProbe=run;
 return <main style={{maxWidth:1100,margin:"0 auto",padding:"12px",minWidth:0}}>
   <p data-testid="fixture-banner" style={{fontSize:12,marginBottom:10}}>Isolated browser fixture — simulated bridge only; no native host invocation.</p>
   <SyntheticV2ReplayEvidence receiptResult={result} checking={checking}/>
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
const out="test-results/synthetic-v2-replay-evidence";
await mkdir(out,{recursive:true});
const copy={
 en:{heading:"Synthetic V2 replay evidence",scope:"Scope and pinned provenance",wait:"A dependency was rejected; downstream task remains pending.",reported:"Reported result",unavailable:"Replay evidence unavailable."},
 "zh-CN":{heading:"V2 合成回放证据",scope:"范围与固定证据来源",wait:"依赖任务已被拒绝，下游任务仍待处理。",reported:"报告结果",unavailable:"回放证据不可用"},
 "zh-TW":{heading:"V2 合成重播證據",scope:"範圍與固定證據來源",wait:"依賴任務已被拒絕，下游任務仍待處理。",reported:"報告結果",unavailable:"重播證據無法使用"},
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
   const panel=page.getByTestId("synthetic-v2-replay-evidence");
   const accepted=panel.getByTestId("v2-accepted"),unavailable=panel.getByTestId("v2-unavailable");
   const run=mode=>page.evaluate(mode=>window.runProbe(mode),mode);
   await panel.getByText("No native replay receipt has been requested.").waitFor();
   assert.equal(await page.evaluate(()=>window.__bridgeCalls.length),0);
   assert.equal(await panel.getByRole("button").count(),0);
   for(const [mode,message] of [["forged",copy.en.unavailable],["unsupported","V2 replay evidence is not supported"],["unavailable",copy.en.unavailable],
    ["mismatch","Receipt identity, revision or head does not match"],["scope","Receipt identity, revision or head does not match"],["old","The replay evidence failed verification"]]){
    await run(mode);await panel.getByText(message,{exact:false}).waitFor();
    assert.equal(await accepted.count(),0);
    assert.equal(await panel.locator("[data-task-state]").count(),0);
    assert.equal(await panel.getByRole("button").count(),0);
   }
   await run("valid");
   await accepted.waitFor();
   assert.equal(await accepted.textContent(),"2/4");
   assert.equal(await panel.getByTestId("v2-reported").textContent(),"0");
   assert.equal(await panel.getByTestId("v2-rejected").textContent(),"1");
   assert.equal(await panel.getByTestId("v2-occupied").textContent(),"0/2");
   assert.equal(await panel.getByTestId("v2-revision").textContent(),"9");
   assert.equal(await panel.locator('[data-task-id="fixture-v2-dag:task:a"]').getAttribute("data-task-state"),"accepted");
   assert.equal(await panel.locator('[data-task-id="fixture-v2-dag:task:b"]').getAttribute("data-task-state"),"rejected");
   assert.equal(await panel.locator('[data-task-id="fixture-v2-dag:task:c"]').getAttribute("data-task-state"),"pending");
   assert.equal(await panel.locator("[data-event-revision]").count(),9);
   assert.equal(await panel.locator("[data-member-id]").count(),4);
   assert.equal(await panel.getByRole("progressbar").getAttribute("value"),"2");
   for(const [locale,labels] of Object.entries(copy)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await panel.getByRole("heading",{name:labels.heading}).waitFor();
    await panel.getByText(labels.wait,{exact:true}).waitFor();
    assert.ok(await panel.getByText(labels.reported,{exact:true}).count()>0);
    const summary=panel.getByTestId("v2-provenance").locator("summary");
    await summary.focus();await page.keyboard.press("Enter");
    assert.equal(await summary.evaluate(el=>el.parentElement.open),true);
    assert.equal(await summary.evaluate(el=>document.activeElement===el),true);
    await panel.getByText(fixture.planSha256,{exact:true}).waitFor();
    await panel.getByText(fixture.cases[2].headSha256,{exact:true}).waitFor();
    const bounds=await panel.boundingBox();assert.ok(bounds.x>=0&&bounds.x+bounds.width<=width+1,JSON.stringify(bounds));
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth+1);
    assert.equal(overflow,false);
    const rect=await summary.boundingBox();if(width<=384)assert.ok(rect.height>=44);
    await summary.scrollIntoViewIfNeeded();
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
    await page.keyboard.press("Enter");assert.equal(await summary.evaluate(el=>el.parentElement.open),false);
   }
   // Starting another explicit mock request must mask the previous ready view.
   await page.evaluate(()=>{void window.runProbe("held");});
   await panel.getByRole("status").waitFor();
   assert.equal(await accepted.count(),0);
   await page.waitForFunction(()=>typeof window.releaseProbe==="function");
   await page.evaluate(()=>window.releaseProbe());await accepted.waitFor();
   await run("reset");await unavailable.waitFor();assert.equal(await accepted.count(),0);
   const calls=await page.evaluate(()=>window.__bridgeCalls);
   assert.deepEqual(calls.map(c=>c.mode),["unavailable","mismatch","scope","old","valid","held"]);
   for(const call of calls){
    assert.equal(call.command,"command_independent_team_v2_probe");
    assert.equal(call.request.fixtureId,"fixture-v2-dag");
    assert.equal(call.request.planSha256,fixture.planSha256);
    assert.equal(call.request.incarnationId,fixture.plan.incarnationId);
   }
   assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: verified synthetic receipt, negative capability/identity/old/forged outcomes, all three locales, focus and no writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
