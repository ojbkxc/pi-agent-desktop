// Actual MarkdownBody + CodeBlock with synthetic saved-file metadata.
// No actual project file, clipboard, upload, model, external network or write.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const lang="fixture-language-"+"long-identifier-".repeat(12);
const code=Array.from({length:60},(_,i)=>`line-${i} ${"wide-token".repeat(40)}`).join("\n");
const markdown="Saved to `example.txt`\n\n```"+lang+"\n"+code+"\n```\n\nEnd of synthetic answer.";
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {MarkdownBody} from "./components/MarkdownBody";
const text=${JSON.stringify(markdown)};
window.receipts=[];
Object.defineProperty(navigator,"clipboard",{value:{writeText:async(text)=>window.receipts.push(["copy",text])}});
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 return <main style={{width:"100%",maxWidth:820,padding:16,margin:"auto",boxSizing:"border-box",minWidth:0}}><MarkdownBody cwd="/fixture/project" onOpenFile={path=>window.receipts.push(["open",path])}>{text}</MarkdownBody></main>;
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
const copies={en:{open:"Open",copy:"Copy",noWrap:"No wrap",wrap:"Wrap",expand:"Show all 60 lines",collapse:"Collapse"},"zh-CN":{open:"打开",copy:"复制",noWrap:"不换行",wrap:"自动换行",expand:"展开全部 60 行",collapse:"收起"},"zh-TW":{open:"開啟",copy:"複製",noWrap:"不換行",wrap:"自動換行",expand:"展開全部 60 行",collapse:"收起"}};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.CODE_READING_WIDTH?[Number(process.env.CODE_READING_WIDTH)]:[1280,390,320];
 const themes=process.env.CODE_READING_THEME?[process.env.CODE_READING_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const theme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=640,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],external=[],reads=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.origin!==base){external.push(url.origin);return route.abort();}
   if(request.method()!=="GET"){writes.push(url.pathname);return route.abort();}
   if(url.pathname.startsWith("/api/files/")&&url.searchParams.get("type")==="meta"){reads.push(url.pathname);return route.fulfill({json:{size:code.length}});}
   if(url.pathname.startsWith("/api/"))return route.fulfill({status:404,json:{}});
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const card=page.locator(".markdown-code-block"),header=card.locator(".markdown-code-header"),body=card.locator(".markdown-code-body"),pre=body.locator("pre");
   await card.getByRole("button",{name:"Open",exact:true}).waitFor();
   const initialGeometry=await header.evaluate(el=>{
    const lang=el.querySelector(".markdown-code-lang"),rect=el.getBoundingClientRect(),label=lang.getBoundingClientRect();
    return {headerHeight:rect.height,headerWidth:rect.width,labelHeight:label.height,labelWidth:label.width,labelScroll:lang.scrollWidth,buttons:[...el.querySelectorAll("button")].map(button=>({text:button.textContent,width:button.getBoundingClientRect().width,height:button.getBoundingClientRect().height}))};
   });
   assert.ok(initialGeometry.labelHeight<=32&&initialGeometry.headerHeight<=120,"language and three genuine actions must keep a compact two-row header: "+JSON.stringify(initialGeometry));
   for(const [locale,copy] of Object.entries(copies)){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    const open=card.getByRole("button",{name:copy.open,exact:true}),wrap=card.getByRole("button",{name:copy.noWrap,exact:true}),copyButton=card.getByRole("button",{name:copy.copy,exact:true});
    await open.waitFor();await wrap.waitFor();await copyButton.waitFor();
    for(const control of [open,wrap,copyButton]){
     const rect=await control.boundingBox(),h=await header.boundingBox();
     assert.ok(rect.x>=h.x-1&&rect.x+rect.width<=h.x+h.width+1&&rect.y>=h.y-1&&rect.y+rect.height<=h.y+h.height+1,"visible real code header action must fit: "+JSON.stringify({rect,h,locale}));
     if(width<=640)assert.ok(rect.height>=44&&rect.width>=44,JSON.stringify(rect));
     await control.focus();assert.equal(await control.evaluate(el=>el===document.activeElement),true);
    }
    assert.equal(await card.locator(".markdown-code-lang").getAttribute("title"),lang);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    const fold=card.getByRole("button",{name:copy.expand,exact:true});await fold.waitFor();
    if(width<=640)assert.ok((await fold.boundingBox()).height>=44);
   }
   await page.evaluate(()=>window.setLocaleFixture("en"));
   const copy=copies.en;
   const open=card.getByRole("button",{name:copy.open,exact:true}),wrap=card.getByRole("button",{name:copy.noWrap,exact:true}),copyButton=card.getByRole("button",{name:copy.copy,exact:true});
   await open.focus();await open.press("Enter");assert.deepEqual(await page.evaluate(()=>window.receipts),[["open","/fixture/project/example.txt"]]);
   await wrap.focus();await wrap.press("Enter");await card.getByRole("button",{name:copy.wrap,exact:true}).waitFor();assert.equal(await body.evaluate(el=>el.classList.contains("is-wrapped")),false);
   const fold=card.getByRole("button",{name:copy.expand,exact:true});await fold.focus();await fold.press("Enter");assert.equal(await body.evaluate(el=>el.classList.contains("is-folded")),false);
   await page.waitForFunction(()=>{const el=document.querySelector(".markdown-code-body pre");return el&&el.scrollWidth>el.clientWidth+100;});
   await pre.evaluate(el=>el.scrollLeft=120);assert.ok(await pre.evaluate(el=>el.scrollLeft)>0,"long unwrapped code still scrolls horizontally");
   if(width<=640)await copyButton.tap();else{await copyButton.focus();await copyButton.press("Enter");}
   await card.getByRole("button",{name:"Copied",exact:true}).waitFor();
   assert.deepEqual(await page.evaluate(()=>window.receipts),[["open","/fixture/project/example.txt"],["copy",code]]);
   await card.getByRole("button",{name:copy.collapse,exact:true}).press("Enter");assert.equal(await body.evaluate(el=>el.classList.contains("is-folded")),true);
   assert.ok(reads.length>=1);assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
   console.log(`PASS ${width}/${theme}: ${Math.round(initialGeometry.headerHeight)}px header, real Open/Copy/Wrap/fold, long horizontal scroll, three locales, no writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
