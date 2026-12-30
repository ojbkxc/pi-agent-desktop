// Actual extension transcript cards with synthetic previously recorded content; no model, tool, or writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const note="Recorded synthetic extension message";
const detail={items:Array.from({length:75},(_,i)=>({index:i,source:"fixture"}))};
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {MessageView} from "./components/MessageView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
const note=${JSON.stringify(note)},detail=${JSON.stringify(detail)};
window.copies=[];Object.defineProperty(navigator,"clipboard",{value:{writeText:async(text)=>window.copies.push(text)}});
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 return <main className="chat-window" style={{width:"100%",maxWidth:820,margin:"auto",padding:16,boxSizing:"border-box"}}>
 <section data-testid="hidden"><MessageView message={{role:"custom",customType:"fixture-extension",content:note,display:false,details:detail,timestamp:1000}}/></section>
 <section data-testid="visible"><MessageView message={{role:"custom",customType:"fixture-other",content:note,display:true,details:detail,timestamp:2000}}/></section>
 <button>Following transcript action</button>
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
 const widths=process.env.EXTENSION_MESSAGE_WIDTH?[Number(process.env.EXTENSION_MESSAGE_WIDTH)]:[1280,390,320];
 const themes=process.env.EXTENSION_MESSAGE_THEME?[process.env.EXTENSION_MESSAGE_THEME]:["light","dark"];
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
   if(url.pathname.startsWith("/api/")){reads.push(url.pathname);return route.fulfill({status:404,json:{}});}
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const hidden=page.getByTestId("hidden"),visible=page.getByTestId("visible");
   const labels={en:{expand:"Expand",collapse:"Collapse",show:"Show details",hide:"Hide details",details:"Extension message details"},"zh-CN":{expand:"展开",collapse:"收起",show:"显示详情",hide:"隐藏详情",details:"扩展消息详情"},"zh-TW":{expand:"展開",collapse:"收起",show:"顯示詳細資料",hide:"隱藏詳細資料",details:"擴充功能訊息詳細資料"}};
   const actualDetails=JSON.stringify(detail,null,2);
   const touchSize=async control=>{const box=await control.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1,JSON.stringify(box));if(width<=640)assert.ok(box.width>=44&&box.height>=44,"real control must be touch-sized: "+JSON.stringify(box));};
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    const preview=hidden.getByRole("button",{name:note,exact:true});await preview.waitFor();
    const expand=hidden.getByRole("button",{name:copy.expand,exact:true}),collapse=hidden.getByRole("button",{name:copy.collapse,exact:true}),copyButton=hidden.locator(".message-extension-copy");
    await expand.waitFor();assert.equal(await expand.getAttribute("aria-expanded"),"false");
    assert.equal(await hidden.locator(".markdown-custom-message").count(),0);assert.equal(await hidden.getByRole("region").count(),0);
    await touchSize(preview);await touchSize(expand);await touchSize(copyButton);
    await preview.focus();await preview.press("Enter");await collapse.waitFor();assert.equal(await collapse.getAttribute("aria-expanded"),"true");
    assert.equal(await collapse.evaluate(el=>el===document.activeElement),true);
    const body=hidden.getByRole("region",{name:copy.details+": fixture-extension",exact:true});await body.waitFor();assert.equal(await body.textContent(),actualDetails);
    assert.equal(await hidden.locator(".markdown-custom-message").textContent(),note);
    await page.keyboard.press("Tab");assert.equal(await body.evaluate(el=>el===document.activeElement),true);await page.keyboard.press("End");await page.waitForFunction(()=>document.querySelector('[data-testid="hidden"] .message-extension-details').scrollTop>0);
    await page.keyboard.press("Shift+Tab");assert.equal(await collapse.evaluate(el=>el===document.activeElement),true);await collapse.press("Enter");await body.waitFor({state:"detached"});assert.equal(await expand.evaluate(el=>el===document.activeElement),true);
    // An explicit pointer or touch open still shows precisely the same data;
    // it does not force a keyboard focus transfer to the footer.
    if(width<=640)await preview.tap();else await preview.click();await body.waitFor();assert.equal(await collapse.evaluate(el=>el===document.activeElement),false);
    if(width<=640)await collapse.tap();else await collapse.click();await body.waitFor({state:"detached"});
    const before=await page.evaluate(()=>window.copies.length);await copyButton.focus();await copyButton.press("Enter");await page.waitForFunction(n=>window.copies.length===n+1,before);assert.equal((await page.evaluate(()=>window.copies)).at(-1),note);
    const show=visible.getByRole("button",{name:copy.show,exact:true}),hide=visible.getByRole("button",{name:copy.hide,exact:true});await show.waitFor();await touchSize(show);
    assert.equal(await show.getAttribute("aria-expanded"),"false");assert.equal(await visible.getByRole("region").count(),0);
    await show.focus();await show.press("Enter");await hide.waitFor();assert.equal(await hide.getAttribute("aria-expanded"),"true");
    const visibleDetails=visible.getByRole("region",{name:copy.details+": fixture-other",exact:true});await visibleDetails.waitFor();assert.equal(await visibleDetails.textContent(),actualDetails);
    await hide.press("Space");await visibleDetails.waitFor({state:"detached"});assert.equal(await show.evaluate(el=>el===document.activeElement),true);
   }
   assert.deepEqual(await page.evaluate(()=>window.copies),Array(3).fill(note));
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.deepEqual(reads,[]);assert.deepEqual(external,[]);
   console.log(`PASS ${width}/${theme}: hidden extension explicit reveal, local focus, exact copy/recorded details, real touch controls, three locales`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
