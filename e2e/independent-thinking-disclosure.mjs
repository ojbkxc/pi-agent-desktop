// Real recorded-detail presentation: synthetic fixture strings only. No model,
// hidden chain-of-thought generation, actual session reads or writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {ThinkingBlock} from "./components/MessageView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {setThinkingExpandedByDefault} from "./lib/thinking-expansion-preference";
function Fixture(){
 const {setLocale}=useI18n();window.setLocaleFixture=setLocale;window.setExpandedPreference=setThinkingExpandedByDefault;
 return <main style={{width:"100%",maxWidth:820,margin:"auto",padding:16,boxSizing:"border-box"}}>
 <section data-testid="inline"><ThinkingBlock block={{type:"thinking",thinking:"Recorded fixture label\\nRecorded fixture detail "+ "wide-token".repeat(40)}} duration={3} blockIndex={0}/></section>
 <section data-testid="deferred"><ThinkingBlock block={{type:"thinking",thinking:"Deferred fixture label",deferred:true}} duration={9} sessionId="fixture-session" entryId="fixture-entry" blockIndex={2}/></section>
 <p data-testid="answer">Final fixture response stays below the detail.</p>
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
 const widths=process.env.THINKING_WIDTH?[Number(process.env.THINKING_WIDTH)]:[1280,390,320];
 const themes=process.env.THINKING_THEME?[process.env.THINKING_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const theme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=640,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],reads=[],external=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.origin!==base){external.push(url.origin);return route.abort();}
   if(request.method()!=="GET"){writes.push(url.pathname);return route.abort();}
   if(url.pathname==="/api/sessions/fixture-session/entries/fixture-entry/thinking"){
    reads.push(url.search);assert.equal(url.search,"?blockIndex=2");
    return route.fulfill(reads.length===1?{status:503,json:{}}:{json:{thinking:"Deferred fixture record"}});
   }
   if(url.pathname.startsWith("/api/"))return route.fulfill({status:404,json:{}});
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const inline=page.getByTestId("inline"),deferred=page.getByTestId("deferred"),button=inline.getByRole("button"),deferredButton=deferred.getByRole("button");
   await button.waitFor();assert.equal(await button.getAttribute("aria-expanded"),"false");assert.equal(reads.length,0);
   await button.focus();await button.press("Enter");assert.equal(await button.getAttribute("aria-expanded"),"true");
   const expanded=await button.boundingBox(),section=await inline.boundingBox();
   assert.ok(expanded.width>=section.width-2&&expanded.height>=(width<=640?44:34),"expanded detail must retain a full-width reachable collapse header: "+JSON.stringify(expanded));
   const body=inline.locator(".message-thinking-body");
   await body.getByText(/Recorded fixture detail/).waitFor();
   const bodyRect=await body.boundingBox();
   assert.ok(bodyRect.y>=expanded.y+expanded.height-1&&bodyRect.width>=section.width-2,JSON.stringify({bodyRect,expanded}));
   assert.equal(await body.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true,"long recorded detail wraps without horizontal clipping");
   assert.equal(await page.getByTestId("answer").isVisible(),true);
   assert.equal(await button.getAttribute("aria-controls"),await body.getAttribute("id"));
   assert.equal(await button.evaluate(el=>el===document.activeElement),true);
   for(const [locale,label] of Object.entries({en:"Thinking","zh-CN":"思考","zh-TW":"思考"})){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    await button.getByText(label,{exact:true}).waitFor();assert.equal(await button.getByText("3s",{exact:true}).count(),1);
    if(width<=640)await button.tap();else await button.press("Space");
    await body.waitFor({state:"detached"});assert.equal(await button.getAttribute("aria-expanded"),"false");
    assert.equal(await button.getByText("Recorded fixture label",{exact:true}).count(),1);
    await button.focus();await button.press("Enter");await body.waitFor();
    assert.equal(await button.evaluate(el=>el===document.activeElement),true);
   }
   await page.evaluate(()=>window.setLocaleFixture("en"));
   // Deferred history follows the existing explicit expansion/cache/error path.
   assert.equal(reads.length,0);
   await deferredButton.focus();await deferredButton.press("Enter");
   await deferred.getByText("HTTP 503",{exact:true}).waitFor();assert.equal(reads.length,1);
   await deferredButton.press("Enter");assert.equal(await deferredButton.getAttribute("aria-expanded"),"false");
   await deferredButton.press("Enter");await deferred.getByText("Deferred fixture record",{exact:true}).waitFor();assert.equal(reads.length,2);
   await page.evaluate(()=>window.setExpandedPreference(false));
   await page.waitForFunction(()=>[...document.querySelectorAll(".message-thinking-trigger")].every(el=>el.getAttribute("aria-expanded")==="false"));
   await page.evaluate(()=>window.setExpandedPreference(true));
   await deferred.getByText("Deferred fixture record",{exact:true}).waitFor();
   assert.equal(reads.length,2,"expanded preference must retain already read exact record");
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
   console.log(`PASS ${width}/${theme}: full-width recorded-detail collapse, long body, duration, three locales, exact deferred read/error/retry/cache, preference, no writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
