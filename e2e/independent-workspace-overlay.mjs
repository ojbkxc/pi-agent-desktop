// Production conversation workspace frame, attachment/artifact trigger, composer
// and shared modal/keyboard hooks
// in a local fixture. Viewer content and its references are synthetic; no file
// API, model, terminal process or actual user conversation is accessed.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useCallback,useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {ArtifactCard} from "./components/ArtifactCard";
import {ChatInput} from "./components/ChatInput";
import {ConversationWorkspaceFrame} from "./components/ConversationWorkspaceFrame";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {setArtifactOpener,setActiveArtifactSession} from "./lib/artifact-store";
import {useIsMobile,useIsCompactWorkspace} from "./hooks/useIsMobile";
import {useWorkspaceOverlayFocus} from "./hooks/useWorkspaceOverlayFocus";
import {useResizablePanel} from "./hooks/useResizablePanel";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
const maxSidebar=()=>320,maxPanel=()=>500;
function Fixture(){
 const {t,setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [open,setOpen]=useState(false),[expanded,setExpanded]=useState(false),[sidebarOpen,setSidebarOpen]=useState(true),[cover,setCover]=useState(false);
 const mobile=useIsMobile(),compact=useIsCompactWorkspace();
 useEffect(()=>setSidebarOpen(!mobile),[mobile]);
 const overlay=open&&(compact||expanded);
 const close=()=>{setOpen(false);setExpanded(false)};
 const overlayRef=useWorkspaceOverlayFocus(close,overlay,open,mobile);
 const sidebarWidth=useRef(248),panelWidth=useRef(420),centerRef=useRef(null);
 const sidebarResize=useResizablePanel({ariaLabel:t("layout.resizeSidebar"),cssVariable:"--sidebar-width",defaultWidth:248,getMaxWidth:maxSidebar,growthDirection:"right",maxWidth:320,minWidth:200,storageKey:"fixture-sidebar",widthRef:sidebarWidth});
 const rightPanelResize=useResizablePanel({ariaLabel:t("layout.resizeFilePanel"),cssVariable:"--right-panel-width",defaultWidth:420,getMaxWidth:maxPanel,growthDirection:"left",maxWidth:500,minWidth:320,storageKey:"fixture-panel",widthRef:panelWidth});
 const panelRef=useCallback(node=>{rightPanelResize.panelRef.current=node;overlayRef.current=node},[rightPanelResize.panelRef,overlayRef]);
 window.openPreview=()=>setOpen(true);
 useEffect(()=>{
  setActiveArtifactSession("fixture");
  return setArtifactOpener(request=>{if(request.reveal!==false)setOpen(true)});
 },[]);
 useEffect(()=>{registerAbortHandler(()=>window.__abort++);return()=>registerAbortHandler(null)},[]);
 useGlobalKeyboardShortcuts({onCloseRightPanel:open?close:undefined});
 return <ConversationWorkspaceFrame isMobile={mobile} sidebarOpen={sidebarOpen} mobileSidebarReady={true}
 rightPanelOpen={open} rightPanelFullWidth={expanded} rightPanelOverlay={overlay} pageOpen={cover}
 sidebarRef={sidebarResize.panelRef} rightPanelRef={panelRef} centerColumnRef={centerRef}
 sidebarResize={sidebarResize} rightPanelResize={rightPanelResize} sidebarResizeTitle={t("layout.resizeSidebar")} rightPanelResizeTitle={t("layout.resizeFilePanel")}
 panelDialogLabel={t("workspace.panelDialog")} sidebarDialogLabel={t("sidebar.navigationDialog")} onSidebarClose={()=>setSidebarOpen(false)} onRightPanelClose={close}
 navigation={<div style={{padding:10}}><button data-autofocus data-testid="fixture-sidebar-close" onClick={()=>setSidebarOpen(false)}>{t("sidebar.hide")}</button><input aria-label="Fixture navigation" defaultValue="retained navigation state"/></div>}
 header={<div className="app-topbar" style={{display:"flex",alignItems:"center",flexShrink:0,height:"36px",background:"var(--bg-panel)"}}>
 {!sidebarOpen&&<button className="conversation-header-navigation" data-testid="fixture-sidebar-open" onClick={()=>setSidebarOpen(true)}>{t("sidebar.show")}</button>}
 {!mobile&&<button className="main-file-toggle" onClick={()=>setOpen(true)}>{t("workspace.showPanel")}</button>}
 <button data-testid="fixture-team-open" onClick={()=>setCover(true)}>{t("teams.overview.workspace")}</button></div>}
 conversation={<div style={{height:"100%",display:"flex",flexDirection:"column",minWidth:0}}>
 <div style={{padding:16}}><ArtifactCard block={{identifier:"fixture-preview",title:"Local preview",type:"code",content:"fixture text",complete:true}}/></div>
 <div style={{flex:1}}/>
 <ChatInput draftKey="workspace-fixture" chatOnly isStreaming={true}
 onSend={()=>window.__send++} onSteer={()=>window.__send++} onFollowUp={()=>window.__send++} onAbort={()=>window.__abort++}
 thinkingLevel="high" onThinkingLevelChange={()=>{}} onToolPresetChange={()=>{}} toolPreset="configured"
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]}/>
 </div>}
 coveringPage={cover?<section className="scheduled-view" data-testid="fixture-team-page"><h2>{t("teams.overview.workspace")}</h2><button data-testid="fixture-team-back" onClick={()=>setCover(false)}>{t("appshell.backToChat")}</button></section>:null}
 terminalDock={<div data-testid="fixture-terminal-dock" style={{flex:"none",height:28,background:"var(--bg-panel)"}}>Fixture dock (no terminal process)</div>}
 mobilePanelToggle={mobile&&<button className="right-panel-toggle-button" inert={overlay} onClick={()=>setOpen(true)}>{t("workspace.showPanel")}</button>}
 toolPanel={<>
 <div className="right-panel-tab-strip">
 <div className="file-tab-bar-slot">Local preview</div>
 {!mobile&&<button className="file-panel-expand-button" onClick={()=>setExpanded(x=>!x)}>{t(expanded?"files.restorePanelWidth":"files.expandPanel")}</button>}
 <button className="file-workbench-icon-button right-panel-close-button" data-autofocus onClick={close} aria-label={t("workspace.hidePanel")}>×</button>
 </div>
 <div style={{padding:16}}>
 <label>Preview note <input aria-label="Preview note" defaultValue="fixture note"/></label>
 <div className="xterm" tabIndex={0} onKeyDown={e=>{if(e.key==="Escape")window.__terminalEscape++}}>Fixture terminal</div>
 <button>Last preview control</button>
 </div></>}
 />;
}
window.__send=0;window.__abort=0;window.__terminalEscape=0;
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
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
   const frame=page.locator("[data-workspace-frame]"),sidebar=page.locator("#session-sidebar"),dock=page.getByTestId("fixture-terminal-dock"),center=page.locator('[data-workspace-region="center"]');
   await frame.waitFor();
   assert.ok(await frame.evaluate(el=>{
    const row=el.querySelector("[data-workspace-row]"),main=el.querySelector(".app-main-column");
    const left=el.querySelector("#session-sidebar"),right=el.querySelector("#file-panel"),center=el.querySelector('[data-workspace-region="center"]');
    const header=el.querySelector(".app-topbar"),content=el.querySelector(".center-content"),dock=el.querySelector('[data-testid="fixture-terminal-dock"]');
    return row.parentElement===el&&left.parentElement===row&&right.parentElement===row&&main.parentElement===row&&header.parentElement===main&&center.parentElement.parentElement===main&&content.parentElement===center&&dock.parentElement===center;
   }),"production frame owns sibling geometry and dock order");
   await page.waitForFunction(expected=>document.querySelector("#session-sidebar")?.inert===expected,mobile);
   assert.equal(await sidebar.evaluate(el=>el.inert),mobile);
   if(mobile)await page.getByTestId("fixture-sidebar-open").click();
   const nav=page.getByRole("textbox",{name:"Fixture navigation"});
   await nav.fill("navigation state survives");
   if(!mobile){
    const resize=page.getByRole("separator",{name:"Resize sidebar"});
    const before=Number(await resize.getAttribute("aria-valuenow"));
    await resize.focus();await page.keyboard.press("ArrowRight");
    await page.waitForFunction(value=>Number(document.querySelector('[data-resize-handle="sidebar"]')?.getAttribute("aria-valuenow"))>value,before);
   }
   await page.getByTestId("fixture-sidebar-close").click();
   await page.waitForFunction(()=>document.querySelector("#session-sidebar")?.inert===true);
   assert.equal(await sidebar.evaluate(el=>el.inert),true);
   await page.getByTestId("fixture-sidebar-open").click();assert.equal(await nav.inputValue(),"navigation state survives");
   if(mobile)await page.getByTestId("fixture-sidebar-close").click();
   await textarea.fill("existing unsent draft");
   await textarea.evaluate(el=>{el.dataset.retainedConversation="true"});
   await page.getByTestId("fixture-team-open").click();
   const cover=page.getByTestId("fixture-team-page");
   await cover.waitFor();
   assert.equal(await page.locator('[data-workspace-region="conversation"]').evaluate(el=>el.inert),true);
   assert.equal(await dock.evaluate(el=>el.closest("[inert]")!==null),false);
   assert.equal(await textarea.getAttribute("data-retained-conversation"),"true");
   await page.getByTestId("fixture-team-back").click();await cover.waitFor({state:"detached"});
   assert.equal(await textarea.inputValue(),"existing unsent draft");
   assert.equal(await page.locator('[data-workspace-region="conversation"]').evaluate(el=>el.inert),false);
   assert.ok(await center.evaluate(el=>el.getBoundingClientRect().width>0));
   await artifact.focus();await page.keyboard.press("Enter");
   await close.waitFor();
   if(!compact){
    assert.equal(await panel.getAttribute("role"),null,"desktop split should not claim modal semantics");
    assert.equal(await page.locator(".app-main-column").evaluate(e=>e.inert),false);
    await page.waitForFunction(()=>{
      const bounds=selector=>document.querySelector(selector)?.getBoundingClientRect();
      const row=bounds("[data-workspace-row]"),nav=bounds("#session-sidebar"),main=bounds(".app-main-column"),tools=bounds("#file-panel"),top=bounds(".app-topbar");
      return row&&nav&&main&&tools&&top&&nav.width>0&&tools.width>0
        && Math.abs(nav.height-row.height)<=2&&Math.abs(tools.height-row.height)<=2
        && nav.right<=main.left+2&&main.right<=tools.left+2
        && Math.abs(top.left-main.left)<=2&&Math.abs(top.right-main.right)<=2;
    });
    const resize=page.getByRole("separator",{name:"Resize file panel"});
    const before=Number(await resize.getAttribute("aria-valuenow"));
    await resize.focus();await page.keyboard.press("ArrowLeft");
    await page.waitForFunction(value=>Number(document.querySelector('[data-resize-handle="right-panel"]')?.getAttribute("aria-valuenow"))>value,before);
    await page.getByRole("button",{name:"Expand panel to full width"}).click();
   }
   const dialog=page.getByRole("dialog",{name:"Workspace preview"});
   await dialog.waitFor();
   assert.equal(await dialog.getAttribute("aria-modal"),"true");
   assert.equal(await page.locator(".app-main-column").evaluate(e=>e.inert),true);
   assert.equal(await sidebar.evaluate(el=>el.inert),true);
   assert.equal(await frame.getAttribute("data-workspace-layout"),"overlay");
   assert.equal(await page.locator('[data-resize-handle="right-panel"]').evaluate(el=>el.inert),true);
   if(compact){
    await page.waitForFunction(()=>document.activeElement?.classList.contains("right-panel-close-button"));
   }
   const panelBounds=await panel.boundingBox();
   assert.ok(panelBounds.x>=-1&&panelBounds.x+panelBounds.width<=width+1&&panelBounds.y>=-1&&panelBounds.y+panelBounds.height<=801,JSON.stringify(panelBounds));
   const rect=await close.boundingBox();
   assert.ok(rect.x>=0&&rect.x+rect.width<=width&&rect.y>=0,JSON.stringify(rect));
   if(mobile)assert.ok(rect.width>=44&&rect.height>=44,JSON.stringify(rect));
   for(const [locale,copy] of Object.entries({
    en:["Workspace preview","Hide workspace"],
    "zh-CN":["工作区预览","隐藏工作区"],
    "zh-TW":["工作區預覽","隱藏工作區"],
   })){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await page.getByRole("dialog",{name:copy[0],exact:true}).waitFor();
    await page.getByRole("button",{name:copy[1],exact:true}).waitFor();
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));await close.waitFor();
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
   const first=compact&&mobile?close:page.getByRole("button",{name:compact?"Expand panel to full width":"Restore panel width"});
   assert.ok(await first.evaluate(el=>el===document.activeElement),"Tab wrapped to first overlay control");
   await page.keyboard.press("Shift+Tab");
   assert.ok(await page.getByRole("button",{name:"Last preview control"}).evaluate(el=>el===document.activeElement));
   if(!compact){
    const restore=page.getByRole("button",{name:"Restore panel width"});
    await restore.focus();await page.keyboard.press("Enter");
    assert.equal(await dialog.count(),0);
    assert.ok(await page.getByRole("button",{name:"Expand panel to full width"}).evaluate(el=>el===document.activeElement),"expanding/collapsing doesn't steal viewer focus");
    assert.equal(await note.inputValue(),"notes survive closing and expansion");
    assert.equal(await restore.count(),0);
    await page.getByRole("button",{name:"Expand panel to full width"}).click();
   }
   await close.focus();await page.keyboard.press("Escape");
   await page.waitForFunction(()=>!document.querySelector("#file-panel")?.classList.contains("right-panel-open"));
   const expected=compact?artifact:page.getByRole("button",{name:"Show workspace"});
   await page.waitForFunction(sel=>document.activeElement?.matches(sel),compact?".artifact-card":".main-file-toggle");
   assert.ok(await expected.evaluate(el=>el===document.activeElement));
   assert.equal(await textarea.inputValue(),"existing unsent draft");
   assert.equal(await textarea.getAttribute("data-retained-conversation"),"true");
   assert.equal(await frame.getAttribute("data-workspace-layout"),"conversation");
   assert.equal(await panel.evaluate(el=>el.inert),true);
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
   console.log(`PASS: workspace overlay ${width}px ${colorScheme}: production frame slots, nav and resize, retained covering page, overlay/focus/draft/viewer state, three locales`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
