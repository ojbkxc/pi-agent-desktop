// Actual MarkdownBody table output with synthetic markdown only.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const headers=Array.from({length:48},(_,i)=>"Column "+(i+1));
const data=headers.map((_,i)=>i===0?"[Local details](#details)":i===47?"Last cell":"Value "+i);
const markdown="| "+headers.join(" | ")+" |\n| "+headers.map(()=> "---").join(" | ")+" |\n| "+data.join(" | ")+" |\n\n| A | B |\n| --- | --- |\n| One | Two |\n\n"+makeTable(Array.from({length:14},(_,i)=>"Medium "+(i+1)))+"\n\n"+makeTable(Array.from({length:35},(_,i)=>"عمود "+(i+1)))+"\n\n## Details";
function makeTable(labels){return "| "+labels.join(" | ")+" |\n| "+labels.map(()=> "---").join(" | ")+" |\n| "+labels.map((_,i)=>String(i+1)).join(" | ")+" |";}
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {MarkdownBody} from "./components/MarkdownBody";
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 return <main style={{width:"100%",maxWidth:820,padding:16,margin:"auto",boxSizing:"border-box",minWidth:0}}><button>Before</button><MarkdownBody>{${JSON.stringify(markdown)}}</MarkdownBody><button>After</button></main>;}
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
 const widths=process.env.TABLE_READING_WIDTH?[Number(process.env.TABLE_READING_WIDTH)]:[1280,390,320];
 const themes=process.env.TABLE_READING_THEME?[process.env.TABLE_READING_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 const names={en:"Table, scroll horizontally","zh-CN":"表格，可横向滚动","zh-TW":"表格，可橫向捲動"};
 for(const width of widths)for(const theme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=640,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const external=[],writes=[],errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.origin!==base){external.push(url.origin);return route.abort();}
   if(request.method()!=="GET"){writes.push(url.pathname);return route.abort();}
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const tables=page.locator(".markdown-table-wrap"),wide=tables.nth(0),small=tables.nth(1),medium=tables.nth(2),rtl=tables.nth(3);
   await wide.getByRole("table").waitFor();await page.waitForFunction(()=>document.querySelector(".markdown-table-wrap")?.getAttribute("tabindex")==="0");
   const size=await wide.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth}));
   assert.ok(size.scroll>size.width+20,"fixture actually overflows");
   assert.equal(await small.getAttribute("tabindex"),null);
   assert.equal(await small.getAttribute("role"),null);
   assert.equal(await wide.getByRole("columnheader").count(),48);
   assert.equal(await wide.getByRole("cell",{name:"Last cell"}).count(),1);
   for(const [locale,name] of Object.entries(names)){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    await page.getByRole("region",{name,exact:true}).first().waitFor();
    assert.equal(await wide.getAttribute("aria-label"),name);
   }
   await page.getByRole("button",{name:"Before"}).focus();
   await page.keyboard.press("Tab");
   assert.equal(await wide.evaluate(el=>el===document.activeElement),true,"wide table gets a dedicated native keyboard reading target even with a real internal link");
   const focusStyle=await wide.evaluate(el=>({style:getComputedStyle(el).outlineStyle,width:getComputedStyle(el).outlineWidth}));
   assert.deepEqual(focusStyle,{style:"solid",width:"2px"});
   const outerBefore=await page.evaluate(()=>({x:scrollX,y:scrollY}));
   await page.keyboard.press("ArrowRight");await page.waitForFunction(()=>document.querySelector(".markdown-table-wrap").scrollLeft>0);
   assert.deepEqual(await page.evaluate(()=>({x:scrollX,y:scrollY})),outerBefore);
   await page.keyboard.press("Tab");
   assert.equal(await wide.getByRole("link",{name:"Local details"}).evaluate(el=>el===document.activeElement),true);
   // Overflow-only tab stop. Both ResizeObserver targets must update on actual reflow.
   const after=page.getByRole("button",{name:"After"});await after.focus();
   await page.setViewportSize({width:320,height:800});
   await page.waitForFunction(()=>document.querySelectorAll(".markdown-table-wrap")[2]?.getAttribute("tabindex")==="0");
   assert.equal(await medium.getAttribute("tabindex"),"0");
   assert.equal(await after.evaluate(el=>el===document.activeElement),true);
   await page.setViewportSize({width:1280,height:800});
   await page.waitForFunction(()=>!document.querySelectorAll(".markdown-table-wrap")[2]?.hasAttribute("tabindex"));
   assert.equal(await medium.getAttribute("role"),null);
   assert.equal(await after.evaluate(el=>el===document.activeElement),true);
   // Native RTL keyboard direction is unchanged: starting from logical right, ArrowLeft reveals more.
   await page.setViewportSize({width,height:800});
   await rtl.waitFor();
   assert.equal(await rtl.evaluate(el=>getComputedStyle(el).direction),"rtl");
   if(await rtl.evaluate(el=>el.scrollWidth>el.clientWidth+1)){
    await rtl.focus();await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(()=>document.querySelectorAll(".markdown-table-wrap")[3].scrollLeft<0);
   }
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   assert.deepEqual(external,[]);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS ${width}/${theme}: local keyboard reading ${size.width}/${size.scroll}px, native links/table, overflow-only reflow, RTL, 3 locales`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
