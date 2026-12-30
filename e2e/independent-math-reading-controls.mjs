// Actual MarkdownBody / KaTeX with synthetic display and inline formulas.
// No actual project file, clipboard, upload, model, external network or write.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const formula=String.raw`\sum_{k=0}^{N} \frac{a_k + b_k}{c_k + d_k} + `+Array.from({length:24},(_,i)=>`x_{${i}}`).join(" + ");
const markdown="A synthetic wide display formula:\n\n$$\n"+formula+"\n$$\n\nInline $x + y$.";
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {MarkdownBody} from "./components/MarkdownBody";
const text=${JSON.stringify(markdown)};
window.receipts=[];
Object.defineProperty(navigator,"clipboard",{value:{writeText:async(text)=>window.receipts.push(["copy",text])}});
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 return <main style={{width:"100%",maxWidth:820,padding:16,margin:"auto",boxSizing:"border-box",minWidth:0}}><MarkdownBody cwd="/fixture/project" >{text}</MarkdownBody></main>;
}
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["node_modules/katex/dist/katex.min.css","app/globals.css","app/settings.css","app/native-theme.css"].map(path=>readFile(path,"utf8")))).map(value=>value.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer(async (req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(/^\/fonts\/KaTeX_[A-Za-z0-9_-]+\.woff2$/.test(req.url)){
  try{res.setHeader("Content-Type","font/woff2");return res.end(await readFile("node_modules/katex/dist"+req.url));}catch{res.statusCode=404;return res.end();}
 }
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base="http://127.0.0.1:"+server.address().port;
const copies={en:"Copy","zh-CN":"复制","zh-TW":"複製"};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.MATH_READING_WIDTH?[Number(process.env.MATH_READING_WIDTH)]:[1280,390,320];
 const themes=process.env.MATH_READING_THEME?[process.env.MATH_READING_THEME]:["light","dark"];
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
   const card=page.locator(".markdown-math-display"),formulaBody=card.locator(".katex-display"),button=card.getByRole("button",{name:"Copy",exact:true});
   await button.waitFor();await page.evaluate(()=>document.fonts.ready);
   assert.equal(await page.locator(".markdown-math-copy").count(),1,"inline math must not acquire a Copy control");
   const measure=()=>card.evaluate(el=>{
    const formula=el.querySelector(".katex-display"),copy=el.querySelector("button"),f=formula.getBoundingClientRect(),c=copy.getBoundingClientRect();
    return {formula:f.toJSON(),button:c.toJSON(),scrollWidth:formula.scrollWidth,clientWidth:formula.clientWidth,overlap:Math.max(0,Math.min(f.right,c.right)-Math.max(f.left,c.left))*Math.max(0,Math.min(f.bottom,c.bottom)-Math.max(f.top,c.top))};
   });
   for(const [locale,copyLabel] of Object.entries(copies)){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    const control=card.getByRole("button",{name:copyLabel,exact:true});await control.waitFor();await control.focus();
    assert.equal(await control.evaluate(el=>el===document.activeElement),true);
    await page.waitForFunction(()=>getComputedStyle(document.querySelector(".markdown-math-copy")).opacity==="1");
    const geometry=await measure();
    assert.equal(geometry.overlap,0,"Copy must not obstruct the formula's readable/scrollable area: "+JSON.stringify(geometry));
    assert.ok(geometry.formula.width>150,"equation must retain useful readable width");
    assert.ok(geometry.scrollWidth>geometry.clientWidth+40,"wide expression must remain actually scrollable");
    if(width<=640)assert.ok(geometry.button.width>=44&&geometry.button.height>=44,JSON.stringify(geometry));
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   }
   await page.evaluate(()=>window.setLocaleFixture("en"));await button.waitFor();
   // Scrolling to the final term must not move the independent action or hide any part of the viewport.
   const before=await button.boundingBox();
   await formulaBody.evaluate(el=>el.scrollLeft=el.scrollWidth);
   assert.ok(await formulaBody.evaluate(el=>el.scrollLeft>=el.scrollWidth-el.clientWidth-1));
   assert.deepEqual(await button.boundingBox(),before);
   if(width<=640){await button.tap();}else{await button.focus();await button.press("Enter");}
   await card.getByRole("button",{name:"Copied",exact:true}).waitFor();
   assert.deepEqual(await page.evaluate(()=>window.receipts),[["copy",formula]]);
   // Hover/focus reveal remains intact on desktop. Touch stays visible without hover/focus.
   await page.locator("main").click({position:{x:4,y:4}});await page.mouse.move(0,0);
   await page.waitForFunction(touch=>getComputedStyle(document.querySelector(".markdown-math-copy")).opacity===(touch?"1":"0"),width<=640);
   if(width>640){await card.hover();await page.waitForFunction(()=>getComputedStyle(document.querySelector(".markdown-math-copy")).opacity==="1");}
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(apiReads,[]);assert.deepEqual(errors,[]);
   const geometry=await measure();console.log(`PASS ${width}/${theme}: ${Math.round(geometry.formula.width)}px scroll viewport, zero Copy overlap, exact LaTeX clipboard, three locales, no writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
