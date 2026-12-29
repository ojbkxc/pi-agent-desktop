// Real attachment/artifact trigger, composer and shared modal/keyboard hooks
// in a local fixture. Viewer content and its references are synthetic; no file
// API, model, terminal process or actual user conversation is accessed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {ArtifactCard} from "./components/ArtifactCard";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider} from "./hooks/useI18n";
import {setArtifactOpener,setActiveArtifactSession} from "./lib/artifact-store";
import {useIsMobile,useIsCompactWorkspace} from "./hooks/useIsMobile";
import {useWorkspaceOverlayFocus} from "./hooks/useWorkspaceOverlayFocus";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
function Fixture(){
 const [open,setOpen]=useState(false),[expanded,setExpanded]=useState(false);
 const mobile=useIsMobile(),compact=useIsCompactWorkspace();
 const overlay=open&&(compact||expanded);
 const close=()=>{setOpen(false);setExpanded(false)};
 const panelRef=useWorkspaceOverlayFocus(close,overlay,open,mobile);
 window.openPreview=()=>setOpen(true);
 useEffect(()=>{
  setActiveArtifactSession("fixture");
  return setArtifactOpener(request=>{if(request.reveal!==false)setOpen(true)});
 },[]);
 useEffect(()=>{registerAbortHandler(()=>window.__abort++);return()=>registerAbortHandler(null)},[]);
 useGlobalKeyboardShortcuts({onCloseRightPanel:open?close:undefined});
 return <I18nProvider><main className="app-shell" style={{height:"100dvh",display:"flex",overflow:"hidden",minWidth:0}}>
 <section className="app-main-column" inert={overlay} style={{flex:1,display:"flex",flexDirection:"column",minWidth:0}}>
 {!mobile&&<button className="main-file-toggle" onClick={()=>setOpen(true)}>Show workspace</button>}
 <div style={{padding:16}}><ArtifactCard block={{identifier:"fixture-preview",title:"Local preview",type:"code",content:"fixture text",complete:true}}/></div>
 <div style={{flex:1}}/>
 <ChatInput draftKey="workspace-fixture" chatOnly isStreaming={true}
 onSend={()=>window.__send++} onSteer={()=>window.__send++} onFollowUp={()=>window.__send++} onAbort={()=>window.__abort++}
 thinkingLevel="high" onThinkingLevelChange={()=>{}} onToolPresetChange={()=>{}} toolPreset="configured"
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]}/>
 </section>
 {mobile&&<button className="right-panel-toggle-button" inert={overlay} onClick={()=>setOpen(true)}>Show workspace</button>}
 <div ref={panelRef} id="file-panel" inert={!open} role={overlay?"dialog":undefined} aria-modal={overlay||undefined}
 aria-label={overlay?"Workspace preview":undefined} className={"right-panel-container "+(open?"right-panel-open":"right-panel-closed")+(expanded?" right-panel-full-width":"")}
 style={{"--right-panel-width":"420px",display:"flex",flexDirection:"column",background:"var(--bg-panel)"}}>
 <div className="right-panel-tab-strip">
 <div className="file-tab-bar-slot">Local preview</div>
 {!mobile&&<button className="file-panel-expand-button" onClick={()=>setExpanded(x=>!x)}>{expanded?"Restore panel width":"Expand panel"}</button>}
 <button className="file-workbench-icon-button right-panel-close-button" data-autofocus onClick={close} aria-label="Hide workspace">×</button>
 </div>
 <div style={{padding:16}}>
 <label>Preview note <input aria-label="Preview note" defaultValue="fixture note"/></label>
 <div className="xterm" tabIndex={0} onKeyDown={e=>{if(e.key==="Escape")window.__terminalEscape++}}>Fixture terminal</div>
 <button>Last preview control</button>
 </div>
 </div>
 </main></I18nProvider>
}
window.__send=0;window.__abort=0;window.__terminalEscape=0;
createRoot(document.getElementById("root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents)}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css)}
 if(req.url!=="/"){res.statusCode=404;res.setHeader("Content-Type","application/json");return res.end("{}")}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/independent-workspace-overlay";
await mkdir(out,{recursive:true});
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,800,390])for(const colorScheme of ["light","dark"]){
  const mobile=width===390,compact=width<960;
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:mobile,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
   const request=route.request();
   if(!request.url().startsWith(base))return route.abort();
   if(request.method()!=="GET"){writes.push(request.url());return route.abort()}
   return route.continue();
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const artifact=page.getByRole("button",{name:/Local preview/});
   const textarea=page.locator(".chat-input-textarea");
   const panel=page.locator("#file-panel");
   const close=page.getByRole("button",{name:"Hide workspace",exact:true});
   const note=page.getByRole("textbox",{name:"Preview note"});
   await textarea.fill("existing unsent draft");
   await artifact.focus();await page.keyboard.press("Enter");
   await close.waitFor();
   if(!compact){
    assert.equal(await panel.getAttribute("role"),null,"desktop split should not claim modal semantics");
    assert.equal(await page.locator(".app-main-column").evaluate(e=>e.inert),false);
    await page.getByRole("button",{name:"Expand panel"}).click();
   }
   const dialog=page.getByRole("dialog",{name:"Workspace preview"});
   await dialog.waitFor();
   assert.equal(await dialog.getAttribute("aria-modal"),"true");
   assert.equal(await page.locator(".app-main-column").evaluate(e=>e.inert),true);
   if(compact){
    await page.waitForFunction(()=>document.activeElement?.classList.contains("right-panel-close-button"));
   }
   const rect=await close.boundingBox();
   assert.ok(rect.x>=0&&rect.x+rect.width<=width&&rect.y>=0,JSON.stringify(rect));
   if(mobile)assert.ok(rect.width>=44&&rect.height>=44,JSON.stringify(rect));
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   await note.fill("notes survive closing and expansion");
   await page.keyboard.press("Escape");
   assert.equal(await dialog.count(),1,"editing input retains Escape");
   const terminal=page.getByText("Fixture terminal");
   await terminal.focus();await page.keyboard.press("Escape");
   assert.equal(await dialog.count(),1,"terminal retains Escape");
   assert.equal(await page.evaluate(()=>window.__terminalEscape),1);
   // An actual Tab from the final target returns to the first; Shift+Tab
   // reverses, and the hidden chat never receives focus.
   await page.getByRole("button",{name:"Last preview control"}).focus();
   await page.keyboard.press("Tab");
   const first=compact&&mobile?close:page.getByRole("button",{name:compact?"Expand panel":"Restore panel width"});
   assert.ok(await first.evaluate(el=>el===document.activeElement),"Tab wrapped to first overlay control");
   await page.keyboard.press("Shift+Tab");
   assert.ok(await page.getByRole("button",{name:"Last preview control"}).evaluate(el=>el===document.activeElement));
   if(!compact){
    const restore=page.getByRole("button",{name:"Restore panel width"});
    await restore.focus();await page.keyboard.press("Enter");
    assert.equal(await dialog.count(),0);
    assert.ok(await page.getByRole("button",{name:"Expand panel"}).evaluate(el=>el===document.activeElement),"expanding/collapsing doesn't steal viewer focus");
    assert.equal(await note.inputValue(),"notes survive closing and expansion");
    assert.equal(await restore.count(),0);
    await page.getByRole("button",{name:"Expand panel"}).click();
   }
   await close.focus();await page.keyboard.press("Escape");
   await page.waitForFunction(()=>!document.querySelector("#file-panel")?.classList.contains("right-panel-open"));
   const expected=compact?artifact:page.getByRole("button",{name:"Show workspace"});
   await page.waitForFunction(sel=>document.activeElement?.matches(sel),compact?".artifact-card":".main-file-toggle");
   assert.ok(await expected.evaluate(el=>el===document.activeElement));
   assert.equal(await textarea.inputValue(),"existing unsent draft");
   if(mobile){
    // If opened while editing, don't automatically summon the phone
    // keyboard on close: restore to the non-editable workspace toggle.
    await textarea.focus();
    await page.evaluate(()=>window.openPreview());
    await close.waitFor();
    await close.focus();await page.keyboard.press("Escape");
    await page.waitForFunction(()=>document.activeElement?.classList.contains("right-panel-toggle-button"));
   }
   assert.deepEqual(await page.evaluate(()=>[window.__send,window.__abort]),[0,0]);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS: workspace overlay ${width}px ${colorScheme}: modal only when covering, wrap, content Escape, origin focus, draft/viewer state`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
