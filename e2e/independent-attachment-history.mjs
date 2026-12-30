// Actual historical text attachment history with synthetic file names and saved content. No upload, model, external requests or writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const names=["quarterly-evaluation-report-for-shared-workspace-long-prefix-accepted.txt","quarterly-evaluation-report-for-shared-workspace-long-prefix-rejected.txt"];
const content=names.map((name,index)=>Array.from({length:80},(_,i)=>`${index+1}: ${name} line ${i+1} — synthetic history`).join("\n"));
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {AttachedFileList} from "./components/AttachedFileList";
const files=${JSON.stringify(names.map((name,index)=>({name,text:content[index]})))};
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 return <main style={{width:"100%",maxWidth:720,padding:16,margin:"auto",boxSizing:"border-box",minWidth:0}}><button>Before attachments</button><AttachedFileList files={files}/><button>After attachments</button></main>;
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
 const widths=process.env.HISTORY_ATTACHMENT_WIDTH?[Number(process.env.HISTORY_ATTACHMENT_WIDTH)]:[1280,390,320];
 const themes=process.env.HISTORY_ATTACHMENT_THEME?[process.env.HISTORY_ATTACHMENT_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const theme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=640,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],external=[],apiReads=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.origin!==base){external.push(url.origin);return route.abort();}
   if(request.method()!=="GET"){writes.push(url.pathname);return route.abort();}
   if(url.pathname.startsWith("/api/")){apiReads.push(url.pathname);return route.fulfill({status:404,json:{}});}
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const headers=page.locator(".message-attached-file-head");await headers.first().waitFor();assert.equal(await headers.count(),2);
   const labels={en:{expand:"Expand",collapse:"Collapse"},"zh-CN":{expand:"展开",collapse:"收起"},"zh-TW":{expand:"展開",collapse:"收起"}};
   const measure=header=>header.evaluate(el=>{const r=el.getBoundingClientRect(),label=el.querySelector(".message-attached-file-name");return {width:r.width,height:r.height,nameWidth:label.clientWidth,fullNameWidth:label.scrollWidth,title:el.title};});
   for(const [locale,label] of Object.entries(labels)){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    for(let i=0;i<names.length;i++){
     const header=headers.nth(i),name=header.locator(".message-attached-file-name");
     await page.waitForFunction(({index,title})=>document.querySelectorAll(".message-attached-file-head")[index]?.title===title,{index:i,title:`${label.expand}: ${names[i]}`});
     assert.equal(await name.textContent(),names[i]);assert.equal(await header.getAttribute("aria-expanded"),"false");
     const closedGeometry=await measure(header);
     if(width<=640){assert.ok(closedGeometry.height>=44&&closedGeometry.nameWidth>=closedGeometry.fullNameWidth-1,"collapsed mobile name must be fully legible: "+JSON.stringify(closedGeometry));}
     await header.focus();await header.press("Enter");
     assert.equal(await header.getAttribute("aria-expanded"),"true");assert.equal(await header.getAttribute("title"),`${label.collapse}: ${names[i]}`);
     const geometry=await measure(header);assert.ok(geometry.nameWidth>=geometry.fullNameWidth-1,"expanded filename suffix must be readable: "+JSON.stringify(geometry));
     const body=page.getByRole("region",{name:names[i],exact:true});await body.waitFor();
     assert.equal(await header.getAttribute("aria-controls"),await body.getAttribute("id"));
     assert.equal(await body.textContent(),content[i]);assert.equal(await page.getByRole("region").count(),1);
     await header.focus();await page.keyboard.press("Tab");assert.equal(await body.evaluate(el=>el===document.activeElement),true,"history text has a named keyboard scroll target");
     await page.keyboard.press("End");await page.waitForFunction(id=>{const el=document.getElementById(id);return el&&el.scrollTop>0;},await body.getAttribute("id"));
     await page.keyboard.press("Shift+Tab");assert.equal(await header.evaluate(el=>el===document.activeElement),true);
     await header.press("Enter");await body.waitFor({state:"detached"});assert.equal(await header.evaluate(el=>el===document.activeElement),true);
    }
   }
   // Real pointer and touch choose one exact attachment, switching closes the previous body.
   if(width<=640)await headers.first().tap();else await headers.first().click();await page.getByRole("region",{name:names[0],exact:true}).waitFor();
   if(width<=640)await headers.nth(1).tap();else await headers.nth(1).click();await page.getByRole("region",{name:names[1],exact:true}).waitFor();
   assert.equal(await page.getByRole("region").count(),1);assert.equal(await headers.first().getAttribute("aria-expanded"),"false");
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(apiReads,[]);assert.deepEqual(errors,[]);
   console.log(`PASS ${width}/${theme}: distinct full attachment names, exact saved text, named keyboard scroll, touch/switch, three locales`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
