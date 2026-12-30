// Actual tool call and standalone result cards with synthetic recorded details only. No real tool, model or network writes.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const toolName="mcp__fixture_long_workspace_server__"+"recorded_tool_name_".repeat(5)+"suffix";
const output=Array.from({length:80},(_,i)=>`Recorded line ${i+1}: `+"wide-token".repeat(20)).join("\n");
const source=`
import React from "react";
import {createRoot} from "react-dom/client";
import {MessageView} from "./components/MessageView";
import {I18nProvider,useI18n} from "./hooks/useI18n";
const toolName=${JSON.stringify(toolName)},output=${JSON.stringify(output)};
const message=id=>({role:"assistant",provider:"fixture",model:"fixture",timestamp:1000,content:[{type:"toolCall",toolCallId:id,toolName,input:{query:"recorded argument"}}]});
const result={role:"toolResult",toolCallId:"completed",toolName,content:[{type:"text",text:output}],isError:false,timestamp:4000,details:{kind:"pi-web-subagent",sessionId:"fixture-subagent"}};
function Fixture(){const {setLocale}=useI18n();window.setLocaleFixture=setLocale;
 return <main className="chat-window" style={{width:"100%",maxWidth:820,margin:"auto",padding:16,boxSizing:"border-box"}}>
 <section data-testid="pending"><MessageView message={message("pending")} toolsPending/></section>
 <section data-testid="cancelled"><MessageView message={message("cancelled")}/></section>
 <section data-testid="completed"><MessageView message={message("completed")} toolResults={new Map([["completed",result]])} onOpenSession={id=>window.opened.push(id)}/></section>
 <section data-testid="orphan"><MessageView message={{...result,toolCallId:"orphan",isError:true}} knownToolCallIds={new Set()}/></section>
 <section data-testid="empty"><MessageView message={{...result,toolCallId:"empty",content:[],isError:true}} knownToolCallIds={new Set()}/></section>
 </main>;
}
window.opened=[];createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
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
 const widths=process.env.TOOL_CARD_WIDTH?[Number(process.env.TOOL_CARD_WIDTH)]:[1280,390,320];
 const themes=process.env.TOOL_CARD_THEME?[process.env.TOOL_CARD_THEME]:["light","dark"];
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
   const labels={en:{pending:"running",cancelled:"cancelled",failed:"failed",receipt:"Tool result",open:"Open sub-agent session"},"zh-CN":{pending:"运行中",cancelled:"已取消",failed:"失败",receipt:"工具结果",open:"打开子代理会话"},"zh-TW":{pending:"執行中",cancelled:"已取消",failed:"失敗",receipt:"工具結果",open:"開啟子代理工作階段"}};
   const measure=header=>header.evaluate(el=>{const r=el.getBoundingClientRect(),children=[...el.children].map(child=>({tag:child.tagName,text:child.textContent,rect:child.getBoundingClientRect().toJSON()}));return {header:r.toJSON(),children};});
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setLocaleFixture(locale),locale);
    for(const kind of ["pending","cancelled","completed","orphan"]){
     const section=page.getByTestId(kind),header=section.locator("button.message-tool-disclosure");await header.waitFor();
     const name=header.locator(".message-tool-label");assert.equal(await name.getAttribute("title"),toolName);
     assert.ok((await name.textContent()).includes(toolName),"full tool identity remains in accessible DOM text");
     const geometry=await measure(header);assert.ok(geometry.children.every(({rect})=>rect.x>=geometry.header.x-1&&rect.right<=geometry.header.right+1),"real status/chevron must fit: "+JSON.stringify(geometry));
     if(width<=640)assert.ok(geometry.header.height>=44);
     if(kind==="pending"||kind==="cancelled"){await header.getByText(copy[kind],{exact:true}).waitFor();assert.equal(await header.getByText(copy[kind],{exact:true}).count(),1);}
     if(kind==="orphan"){await header.getByText(copy.failed,{exact:true}).waitFor();assert.equal(await header.getByText(copy.failed,{exact:true}).count(),1);}
     if(kind==="completed"){await header.getByText("3s",{exact:true}).waitFor();assert.equal(await header.getByText("3s",{exact:true}).count(),1,"preserve the real recorded duration");}
     assert.equal(await header.getAttribute("aria-expanded"),"false");
     await header.focus();await header.press("Enter");assert.equal(await header.getAttribute("aria-expanded"),"true");
     if(kind==="completed"||kind==="orphan"){
      const body=section.getByRole("region",{name:copy.receipt+" · "+toolName,exact:true});await body.waitFor();assert.equal(await body.textContent(),output);
      await body.focus();assert.equal(await body.evaluate(el=>el===document.activeElement),true);await page.keyboard.press("End");await page.waitForFunction(kind=>document.querySelector('[data-testid="'+kind+'"] .message-tool-output').scrollTop>0,kind);
     }else assert.ok(await section.getByText("recorded argument",{exact:true}).count()>=1);
     await header.focus();await header.press("Space");assert.equal(await header.getAttribute("aria-expanded"),"false");assert.equal(await header.evaluate(el=>el===document.activeElement),true);
     if(width<=640){await header.tap();assert.equal(await header.getAttribute("aria-expanded"),"true");await header.tap();assert.equal(await header.getAttribute("aria-expanded"),"false");}
    }
    const empty=page.getByTestId("empty"),emptyHeader=empty.locator(".message-tool-disclosure");await emptyHeader.waitFor();assert.equal(await emptyHeader.evaluate(el=>el.tagName),"DIV");assert.equal(await empty.getByRole("button").count(),0);
    await emptyHeader.getByText(copy.failed,{exact:true}).waitFor();assert.equal(await emptyHeader.getByText(copy.failed,{exact:true}).count(),1);
    const open=page.getByTestId("completed").getByRole("button",{name:copy.open,exact:true});await open.waitFor();
    const box=await open.boundingBox(),headerBox=await page.getByTestId("completed").locator(".message-tool-disclosure").boundingBox();assert.ok(box.x>=headerBox.x+headerBox.width-1&&box.x+box.width<=width+1);if(width<=640)assert.ok(box.width>=44&&box.height>=44);
    await open.focus();await open.press("Enter");assert.equal((await page.evaluate(()=>window.opened)).at(-1),"fixture-subagent");
   }
   assert.deepEqual(await page.evaluate(()=>window.opened),Array(3).fill("fixture-subagent"));
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);assert.deepEqual(reads,[]);assert.deepEqual(external,[]);
   assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
   console.log(`PASS ${width}/${theme}: truthfully visible tool status/disclosure, exact result text scroll, separate session action, 3 locales`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
