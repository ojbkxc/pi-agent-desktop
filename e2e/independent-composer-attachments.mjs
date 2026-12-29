// Exercise the actual composer and FileReader in Chromium. No live model,
// server workspace, or user draft is read; the fixture owns its origin.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source = `
import React,{useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider} from "./hooks/useI18n";
function Fixture(){
 const [key,setKey]=useState("fixture-one");
 const composer=useRef(null);
 window.switchDraft=()=>setKey(k=>k==="fixture-one"?"fixture-two":"fixture-one");
 window.addText=()=>composer.current.addTextFiles([new File(["local fixture text"],"very-long-attachment-name-for-a-narrow-touch-screen.txt",{type:"text/plain"})]);
 return <I18nProvider><main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"hidden"}}>
 <div style={{flex:1}}/>
 <ChatInput ref={composer} draftKey={key} chatOnly isStreaming={false}
  onAbort={()=>{window.__abort++}} onSend={()=>{window.__send++}}
  thinkingLevel="high" onThinkingLevelChange={()=>{}} onToolPresetChange={()=>{}} toolPreset="configured"
  model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture",input:["text","image"]}]}/>
 </main></I18nProvider>
}
window.__abort=0;window.__send=0;
createRoot(document.getElementById("root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8"))))
 .map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;res.setHeader("Content-Type","application/json");return res.end("{}");}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR5sAAAAASUVORK5CYII=","base64");
const image=index=>({name:`fixture-${index}.png`,mimeType:"image/png",buffer:png});
const oversized={name:"fixture-oversized.png",mimeType:"image/png",buffer:Buffer.alloc(10*1024*1024+1)};
const out="test-results/independent-composer-attachments";
await mkdir(out,{recursive:true});
let browser, casesRun=0;
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,390]) for(const colorScheme of ["light","dark"]){
  if(process.env.E2E_COMPOSER_CASE && process.env.E2E_COMPOSER_CASE!==`${width}-${colorScheme}`)continue;
  casesRun++;
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width===390,colorScheme,reducedMotion:"reduce"});
  // Optional slow-machine budget; the ordinary full-suite default remains.
  if(process.env.E2E_ACTION_TIMEOUT_MS)page.setDefaultTimeout(Number(process.env.E2E_ACTION_TIMEOUT_MS));
  const errors=[],writes=[];
  await pinLocale(page,"en");
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
   const request=route.request();
   if(!request.url().startsWith(base))return route.abort();
   if(request.method()!=="GET"){writes.push(request.url());return route.abort();}
   return route.continue();
  });
  try {
   await page.goto(base);
   await page.evaluate(theme=>document.documentElement.dataset.theme=theme,colorScheme);
   const textarea=page.locator(".chat-input-textarea");
   await textarea.fill("my unsent draft");
   const fileInput=page.locator("input[type=file]");
   await fileInput.setInputFiles([image(1),oversized]);
   const warning=page.getByRole("status").filter({hasText:"1 attachment(s) not added"});
   await warning.waitFor();
   const remove=page.getByRole("button",{name:"Remove Image 1",exact:true});
   await remove.waitFor();
   const preview=page.getByRole("button",{name:"Preview image: Image 1",exact:true});
   await preview.waitFor();
   const removeBox=await remove.boundingBox(), previewBox=await preview.boundingBox();
   assert.ok(removeBox.x>=previewBox.x+previewBox.width,"Remove target must not overlap preview");
   if(width===390)assert.ok(removeBox.width>=44&&removeBox.height>=44,JSON.stringify(removeBox));
   await preview.focus();
   await page.keyboard.press("Enter");
   await page.getByRole("dialog",{name:"Preview image"}).waitFor();
   await page.keyboard.press("Escape");
   await page.waitForFunction(()=>document.activeElement?.getAttribute("aria-label")==="Preview image: Image 1");
   await remove.focus();
   await page.keyboard.press("Enter");
   await remove.waitFor({state:"detached"});
   assert.ok(await textarea.evaluate(el=>document.activeElement===el),"Keyboard removal must restore typing focus");
   assert.equal(await textarea.inputValue(),"my unsent draft");
   await fileInput.setInputFiles(Array.from({length:11},(_,i)=>image(i)));
   await page.waitForFunction(()=>document.querySelectorAll(".composer-image-remove").length===10);
   await warning.waitFor();
   // The second item's remove action must actually remove only that item.
   // All thumbnails share valid image bytes, but their object URLs identify
   // the individual attachment instances. The selection must not drift.
   const thumbnails=page.locator(".composer-image-chip > button:first-child img");
   const beforeRemoval=await thumbnails.evaluateAll(nodes=>nodes.map(node=>node.getAttribute("src")));
   assert.equal(beforeRemoval.length,10);
   const secondRemove=page.getByRole("button",{name:"Remove Image 2",exact:true});
   await secondRemove.focus();
   await page.keyboard.press("Enter");
   await page.waitForFunction(()=>document.querySelectorAll(".composer-image-remove").length===9);
   assert.deepEqual(await thumbnails.evaluateAll(nodes=>nodes.map(node=>node.getAttribute("src"))), beforeRemoval.filter((_,i)=>i!==1));
   assert.ok(await textarea.evaluate(el=>document.activeElement===el));
   assert.equal(await textarea.inputValue(),"my unsent draft");
   await page.evaluate(()=>window.addText());
   const textRemove=page.getByRole("button",{name:"Remove very-long-attachment-name-for-a-narrow-touch-screen.txt"});
   await textRemove.waitFor();
   const textBox=await textRemove.boundingBox();
   if(width===390)assert.ok(textBox.width>=44&&textBox.height>=44,JSON.stringify(textBox));
   const strip=await page.locator(".composer-image-chips").boundingBox();
   assert.ok(strip.height<=146&&strip.x>=0&&strip.x+strip.width<=width,JSON.stringify(strip));
   const composer=await page.locator(".chat-composer").boundingBox();
   assert.ok(composer.y>=0&&composer.y+composer.height<=800,JSON.stringify(composer));
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   await textRemove.focus();
   await page.keyboard.press("Enter");
   assert.ok(await textarea.evaluate(el=>document.activeElement===el));
   await page.evaluate(()=>window.switchDraft());
   await page.waitForFunction(()=>document.querySelector(".chat-input-textarea")?.value==="");
   assert.equal(await page.locator(".composer-image-remove").count(),0);
   assert.equal(await warning.count(),0);
   await page.evaluate(()=>window.switchDraft());
   await page.waitForFunction(()=>document.querySelector(".chat-input-textarea")?.value==="my unsent draft");
   assert.equal(await page.locator(".composer-image-remove").count(),9);
   assert.deepEqual(await page.evaluate(()=>[window.__send,window.__abort]),[0,0]);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS: attachments ${width}px ${colorScheme}: partial rejection, capacity, preview, focus, bounded touch, scope isolation`);
  } finally {await page.close();}
 }
 assert.ok(casesRun>0,"E2E_COMPOSER_CASE did not select a case");
} finally {await browser?.close();await new Promise(resolve=>server.close(resolve));}
