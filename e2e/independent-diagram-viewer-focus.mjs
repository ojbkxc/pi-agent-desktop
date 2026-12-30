// Synthetic SVG and Mermaid diagrams rendered by actual viewer components. No models, external requests or writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SvgBlock} from "./components/SvgBlock";
import {MermaidBlock} from "./components/MermaidBlock";
window.escaped=0;
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 return <main onKeyDown={event=>{if(event.key==="Escape")window.escaped++;}} style={{width:"100%",maxWidth:820,padding:16,margin:"auto",boxSizing:"border-box",minWidth:0}}><section data-testid="svg"><SvgBlock code={'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 120"><rect width="500" height="120" fill="blue"/></svg>'}/></section><section data-testid="mermaid"><MermaidBlock defaultPreview code={'flowchart LR\\nA[Start] --> B[Done]'}/></section><button>After previews</button></main>;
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
 const widths=process.env.DIAGRAM_WIDTH?[Number(process.env.DIAGRAM_WIDTH)]:[1280,390,320];
 const themes=process.env.DIAGRAM_THEME?[process.env.DIAGRAM_THEME]:["light","dark"];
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
   const labels={en:{close:"Close",in:"Zoom in",out:"Zoom out",fit:"Fit to width",svg:"Open image viewer",mermaid:"Open diagram viewer"},"zh-CN":{close:"关闭",in:"放大",out:"缩小",fit:"适应宽度",svg:"打开图片查看器",mermaid:"打开图表查看器"},"zh-TW":{close:"關閉",in:"放大",out:"縮小",fit:"符合寬度",svg:"開啟圖片檢視器",mermaid:"開啟圖表檢視器"}};
   for(const [locale,label] of Object.entries(labels)){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    for(const kind of ["svg","mermaid"]){
     const section=page.getByTestId(kind),trigger=section.getByRole("button",{name:label[kind],exact:true});
     await trigger.waitFor();await trigger.focus();await trigger.press("Enter");
     const dialog=section.getByRole("dialog");await dialog.waitFor();
     assert.equal(await trigger.count(),0,"preview is not duplicated in fullscreen");
     const zoomIn=dialog.getByRole("button",{name:label.in,exact:true}),zoomOut=dialog.getByRole("button",{name:label.out,exact:true}),fit=dialog.getByRole("button",{name:label.fit,exact:true}),close=dialog.getByRole("button",{name:label.close,exact:true});
     for(const button of [zoomIn,zoomOut,fit,close]){
      const rect=await button.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width+1,JSON.stringify({rect,details:await dialog.locator(".mermaid-zoom-toolbar").evaluate(el=>[el,...el.querySelectorAll(".mermaid-zoom-title,.mermaid-zoom-actions,.mermaid-zoom-stepper")].map(el=>({cls:el.className,width:el.getBoundingClientRect().width,x:el.getBoundingClientRect().x,flex:getComputedStyle(el).flex,min:getComputedStyle(el).minWidth})))}));
      if(width<=640)assert.ok(rect.width>=44&&rect.height>=44,"actual touch control must have a 44px target: "+JSON.stringify(rect));
     }
     await zoomIn.focus();await zoomIn.press("Enter");assert.notEqual(await dialog.locator(".mermaid-zoom-value").textContent(),"100%");
     await fit.focus();await fit.press("Enter");assert.equal(await dialog.locator(".mermaid-zoom-value").textContent(),"100%");
     await page.keyboard.press("Escape");await dialog.waitFor({state:"detached"});await trigger.waitFor();
     await page.waitForFunction(kind=>document.activeElement===document.querySelector('[data-testid="'+kind+'"] .mermaid-preview-button'),kind);
     assert.equal(await page.evaluate(()=>window.escaped),0,"Escape must not reach outer workspace handlers");
     // Pointer close returns to that same preview and restores native body scrolling.
     if(width<=640)await trigger.tap();else await trigger.click();await dialog.waitFor();
     if(width<=640)await close.tap();else await close.click();await dialog.waitFor({state:"detached"});
     await page.waitForFunction(kind=>document.activeElement===document.querySelector('[data-testid="'+kind+'"] .mermaid-preview-button'),kind);
     assert.notEqual(await page.evaluate(()=>document.body.style.overflow),"hidden");
    }
   }
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(apiReads,[]);assert.deepEqual(errors,[]);
   console.log(`PASS ${width}/${theme}: exact SVG + Mermaid focus, keyboard zoom/fit, touch targets, locale and Escape confinement`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
