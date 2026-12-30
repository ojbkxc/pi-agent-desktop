// Actual recorded shell output card, synthetic read-only scoped receipt, no shell, model, or data writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const fullText=scope=>Array.from({length:80},(_,i)=>`${scope}: recorded synthetic output line ${i+1}`).join("\n");
const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {MessageView} from "./components/MessageView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 const [scope,setScope]=useState("fixture-a-en");window.setScope=setScope;
 const message={role:"bashExecution",command:"synthetic recorded command",output:"Truncated fixture output",exitCode:0,truncated:true,fullOutputPath:scope+".log",timestamp:1000};
 return <main className="chat-window" style={{width:"100%",maxWidth:820,margin:"auto",padding:16,boxSizing:"border-box"}}>
 <section data-testid="record"><MessageView message={message} sessionId={scope}/></section><button data-testid="outside">Following transcript action</button>
 </main>;
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(path=>readFile(path,"utf8")))).map(value=>value.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base="http://127.0.0.1:"+server.address().port;
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.BASH_OUTPUT_WIDTH?[Number(process.env.BASH_OUTPUT_WIDTH)]:[1280,390,320];
 const themes=process.env.BASH_OUTPUT_THEME?[process.env.BASH_OUTPUT_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const theme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=640,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],reads=[],external=[];let mode="failure",held=null;
  page.on("pageerror",error=>errors.push(error.message));
  const waitForHeld=async()=>{
   const deadline=Date.now()+10000;
   while(!held&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
   assert.ok(held,"expected exact pending recorded-output GET");
  };
  await page.route("**/*",route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.origin!==base){external.push(url.origin);return route.abort();}
   if(request.method()!=="GET"){writes.push(url.pathname);return route.abort();}
   const matched=/^\/api\/agent\/(fixture-[ab]-(?:en|zh-CN|zh-TW))\/bash-output$/.exec(url.pathname);
   if(matched){
    const scope=matched[1];assert.equal(url.search,"?path="+scope+".log");reads.push({scope,mode});
    if(mode==="hold"){held=route;return;}
    if(mode==="failure")return route.fulfill({status:503,json:{success:false,error:"Synthetic denied receipt"}});
    if(mode==="malformed")return route.fulfill({json:{success:true,data:{}}});
    return route.fulfill({json:{success:true,data:{output:fullText(scope)}}});
   }
   if(url.pathname.startsWith("/api/")){reads.push(url.pathname);return route.fulfill({status:404,json:{}});}
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const record=page.getByTestId("record"),header=record.locator(".message-tool-disclosure"),outside=page.getByTestId("outside");
   const labels={en:{view:"view full output",download:"download full output"},"zh-CN":{view:"查看完整输出",download:"下载完整输出"},"zh-TW":{view:"檢視完整輸出",download:"下載完整輸出"}};
   const touchSize=async button=>{const box=await button.boundingBox();if(width<=640)assert.ok(box.width>=44&&box.height>=44,JSON.stringify(box));assert.ok(box.x>=0&&box.x+box.width<=width+1,JSON.stringify(box));};
   const getView=copy=>record.getByRole("button",{name:copy.view,exact:true});
   for(const [locale,copy] of Object.entries(labels)){
    const a="fixture-a-"+locale,b="fixture-b-"+locale;
    await page.evaluate(({locale,a})=>{window.setLocaleFixture(locale);window.setScope(a);},{locale,a});
    const view=getView(copy),download=record.getByRole("button",{name:copy.download,exact:true});await view.waitFor();await download.waitFor();await touchSize(view);await touchSize(download);
    const before=reads.length;assert.equal(await header.getAttribute("aria-expanded"),"false");assert.equal(await record.locator(".message-tool-output").count(),0);
    for(const testMode of ["failure","malformed"]){
     mode=testMode;await view.focus();await view.press("Enter");await record.getByRole("alert").waitFor();
     await view.waitFor();assert.equal(await view.getAttribute("aria-disabled"),"false");assert.equal(await view.evaluate(el=>el===document.activeElement),true);
     assert.equal(await header.getAttribute("aria-expanded"),"false");assert.equal(await record.locator(".message-tool-output").count(),0);
    }
    assert.equal(reads.length,before+2,"failures do not cause automatic reads");
    // Keep the actual same-record read pending: additional activation must
    // not duplicate GETs, and its verified success reveals the card once.
    mode="hold";held=null;await view.focus();await view.press("Enter");
    await page.waitForFunction(()=>document.querySelector(".message-bash-output-action").getAttribute("aria-busy")==="true");
    await waitForHeld();
    const pending=reads.length;await page.keyboard.press("Enter");assert.equal(reads.length,pending);
    await held.fulfill({json:{success:true,data:{output:fullText(a)}}});held=null;
    await view.waitFor({state:"detached"});const result=record.locator(".message-tool-output");await result.waitFor();
    assert.equal(await result.textContent(),fullText(a));assert.equal(await header.getAttribute("aria-expanded"),"true");
    assert.equal(await header.evaluate(el=>el===document.activeElement),true);await download.waitFor();
    await header.press("Space");await result.waitFor({state:"detached"});assert.equal(await header.getAttribute("aria-expanded"),"false");
    await header.press("Enter");await result.waitFor();assert.equal(await result.textContent(),fullText(a));assert.equal(reads.length,pending);
    // Switch exact scope while an explicit prior output request is pending.
    await page.evaluate(b=>window.setScope(b),b);await view.waitFor();assert.equal(await header.getAttribute("aria-expanded"),"false");
    mode="hold";held=null;await view.focus();await view.press("Enter");await waitForHeld();
    const late=held;held=null;await page.evaluate(a=>window.setScope(a),a);await view.waitFor();
    await page.waitForFunction(()=>document.querySelector(".message-bash-output-action").getAttribute("aria-disabled")==="false");
    try{await late.fulfill({json:{success:true,data:{output:fullText(b)}}});}catch{/* Old scoped request may already have been aborted. */}
    await header.focus();await header.press("Enter");await result.waitFor();assert.equal(await result.textContent(),"Truncated fixture output");assert.equal(await view.isVisible(),true);
    await header.press("Enter");await result.waitFor({state:"detached"});
    // A later deliberate user focus remains untouched by the successful read.
    mode="hold";held=null;if(width<=640)await view.tap();else await view.click();await waitForHeld();
    await outside.focus();await held.fulfill({json:{success:true,data:{output:fullText(a)}}});held=null;
    await result.waitFor();assert.equal(await result.textContent(),fullText(a));assert.equal(await outside.evaluate(el=>el===document.activeElement),true);
    assert.equal(reads.filter(read=>read.scope===b).length,1,"no automatic read of another scope");
   }
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.equal(reads.length,15);
   console.log(`PASS ${width}/${theme}: exact explicit full read and reveal, failed/malformed refusal, no duplicate read, scoped late refusal, manual collapse and local focus, three locales`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
