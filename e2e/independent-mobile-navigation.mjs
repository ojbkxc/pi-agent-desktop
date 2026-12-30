// Real workspace frame, actual start/search controls, modal stack and right
// overlay hook over synthetic retained UI. No model, files or real user state.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const source=`
import React,{useCallback,useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ConversationWorkspaceFrame} from "./components/ConversationWorkspaceFrame";
import {ConversationWorkspaceHeader} from "./components/ConversationWorkspaceHeader";
import {SidebarStartActions} from "./components/SidebarStartActions";
import {SidebarSearchControls} from "./components/SidebarSearchControls";
import {ProjectPickerModal} from "./components/ProjectPickerModal";
import {useIsMobile,useIsCompactWorkspace} from "./hooks/useIsMobile";
import {useResizablePanel} from "./hooks/useResizablePanel";
import {useWorkspaceOverlayFocus} from "./hooks/useWorkspaceOverlayFocus";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
const maxSidebar=()=>320,maxTools=()=>480;
function Fixture(){
 const {t,setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const mobile=useIsMobile(),compact=useIsCompactWorkspace();
 const [sidebar,setSidebar]=useState(!mobile),[right,setRight]=useState(false),[modal,setModal]=useState(false),[query,setQuery]=useState(""),[contentSearch,setContentSearch]=useState(false);
 useEffect(()=>setSidebar(!mobile),[mobile]);
 const closeSidebar=()=>setSidebar(false),closeRight=()=>setRight(false);
 const rightOverlay=right&&compact, rightFocus=useWorkspaceOverlayFocus(closeRight,rightOverlay,right,mobile);
 const sidebarWidth=useRef(250),toolWidth=useRef(400),centerRef=useRef(null),headerRef=useRef(null),draftRef=useRef(null);
 const sidebarResize=useResizablePanel({ariaLabel:t("layout.resizeSidebar"),cssVariable:"--sidebar-width",defaultWidth:250,maxWidth:320,minWidth:200,getMaxWidth:maxSidebar,growthDirection:"right",widthRef:sidebarWidth,storageKey:"mobile-nav-fixture-sidebar"});
 const rightResize=useResizablePanel({ariaLabel:t("layout.resizeFilePanel"),cssVariable:"--right-panel-width",defaultWidth:400,maxWidth:480,minWidth:300,getMaxWidth:maxTools,growthDirection:"left",widthRef:toolWidth,storageKey:"mobile-nav-fixture-tools"});
 const rightRef=useCallback(node=>{rightResize.panelRef.current=node;rightFocus.current=node},[rightResize.panelRef,rightFocus]);
 window.openFixtureTools=()=>setRight(true);
 useGlobalKeyboardShortcuts({onToggleSidebar:()=>setSidebar(v=>!v)});
 useEffect(()=>{registerAbortHandler(()=>window.aborts++);return()=>registerAbortHandler(null)},[]);
 return <ConversationWorkspaceFrame isMobile={mobile} sidebarOpen={sidebar} mobileSidebarReady
 rightPanelOpen={right} rightPanelFullWidth={false} rightPanelOverlay={rightOverlay} pageOpen={false}
 sidebarRef={sidebarResize.panelRef} centerColumnRef={centerRef} rightPanelRef={rightRef}
 sidebarResize={sidebarResize} rightPanelResize={rightResize} sidebarResizeTitle={t("layout.resizeSidebar")} rightPanelResizeTitle={t("layout.resizeFilePanel")}
 panelDialogLabel={t("workspace.panelDialog")} sidebarDialogLabel={t("sidebar.navigationDialog")}
 onSidebarClose={closeSidebar} onRightPanelClose={closeRight}
 notice={<button data-testid="fixture-notice">Notice action</button>}
 navigation={<div className="session-sidebar" style={{padding:10}}>
 <button data-autofocus data-testid="fixture-sidebar-close" onClick={closeSidebar}>{t("sidebar.hide")}</button>
 <SidebarStartActions chatCwd="/fixture/chat" project={null} onCreate={()=>window.creates++} onChooseProject={()=>setModal(true)}/>
 <SidebarSearchControls query={query} contentSearch={contentSearch} onChange={setQuery} onContentSearchChange={setContentSearch}/>
 <button data-testid="fixture-last-row" onClick={()=>window.rowActions++}>Fixture existing team row</button>
 {modal&&<ProjectPickerModal label={t("sidebar.startProjectSession")} onClose={()=>setModal(false)}><button>Fixture project choice</button></ProjectPickerModal>}
 </div>}
 header={<ConversationWorkspaceHeader headerRef={headerRef} macInset={false} isMobile={mobile} mobileFileToggleVisible={mobile} rightPanelOpen={right}
 title="Fixture conversation" subtitle="" chatContext
 navigationAction={!sidebar?{label:t("sidebar.show"),onSelect:()=>setSidebar(true)}:undefined}
 fileAction={!mobile?{label:t("workspace.showPanel"),shown:right,controls:"file-panel",onSelect:()=>setRight(true)}:undefined}/>}
 conversation={<section style={{padding:16}}><label>Fixture draft<textarea ref={draftRef} defaultValue="Keep the unsent message"/></label><button data-testid="fixture-main-action" onClick={()=>window.mainActions++}>Fixture conversation action</button></section>}
 mobilePanelToggle={mobile&&<button type="button" className="right-panel-toggle-button" inert={rightOverlay} onClick={()=>setRight(true)}>{t("workspace.showPanel")}</button>}
 toolPanel={<div style={{padding:16}}><button type="button" data-autofocus className="right-panel-close-button" onClick={closeRight}>{t("workspace.hidePanel")}</button><button>Fixture file row</button></div>}
 />;
}
window.aborts=0;window.creates=0;window.rowActions=0;window.mainActions=0;
createRoot(document.querySelector("#root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const widths=[1280,390,320],themes=["light","dark"];
const wf=process.env.MOBILE_NAV_WIDTH,tf=process.env.MOBILE_NAV_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid mobile navigation width");
assert.ok(!tf||themes.includes(tf),"invalid mobile navigation theme");
const labels={
 en:{nav:"Conversation navigation",show:"Show sidebar",hide:"Hide sidebar",project:"New project session",tools:"Workspace preview"},
 "zh-CN":{nav:"会话导航",show:"显示侧边栏",hide:"隐藏侧边栏",project:"新建项目会话",tools:"工作区预览"},
 "zh-TW":{nav:"會話導航",show:"顯示側邊欄",hide:"隱藏側邊欄",project:"新增專案會話",tools:"工作區預覽"}
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:740},hasTouch:width<=390,colorScheme:theme,reducedMotion:"reduce"});
  const errors=[],writes=[];await pinLocale(page,"en");page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{const r=route.request();if(!r.url().startsWith(base))return route.abort();if(r.method()!=="GET"){writes.push(r.url());return route.abort()}return route.continue()});
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
   const sidebar=page.locator("#session-sidebar"),main=page.locator(".app-main-column"),draft=page.getByRole("textbox",{name:"Fixture draft"}),opener=page.locator(".conversation-header-navigation");
   await sidebar.waitFor({state:"attached"});
   if(width===1280){
    assert.equal(await sidebar.getAttribute("role"),null);assert.equal(await main.evaluate(el=>el.inert),false);
    await page.setViewportSize({width:320,height:740});
   }
   await opener.waitFor();
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const show=page.getByRole("button",{name:copy.show,exact:true});
    await show.waitFor();await show.focus();await page.keyboard.press("Enter");
    const nav=page.getByRole("dialog",{name:copy.nav,exact:true});await nav.waitFor();
    assert.equal(await nav.getAttribute("aria-modal"),"true");
    assert.equal(await main.evaluate(el=>el.inert),true);
    assert.equal(await page.locator('[data-workspace-region="notice"]').evaluate(el=>el.inert),true);
    assert.equal(await page.locator(".workspace-mobile-panel-toggle-slot").evaluate(el=>el.inert),true);
    await page.waitForFunction(()=>document.activeElement?.hasAttribute("data-autofocus"));
    const close=nav.getByRole("button",{name:copy.hide,exact:true});
    assert.equal(await close.evaluate(el=>el===document.activeElement),true);
    // Shift+Tab wraps to the actual last sidebar control, not the background.
    await page.keyboard.press("Shift+Tab");
    assert.equal(await nav.getByTestId("fixture-last-row").evaluate(el=>el===document.activeElement),true);
    await page.keyboard.press("Tab");assert.equal(await close.evaluate(el=>el===document.activeElement),true);
    await page.evaluate(()=>document.querySelector(".app-main-column textarea").focus());
    assert.equal(await nav.evaluate(el=>el.contains(document.activeElement)),true,"background draft is inert");
    // Search clears its own query first; next Esc belongs to navigation.
    const search=nav.getByRole("searchbox");await search.fill("retained search");
    await search.press("Escape");assert.equal(await search.inputValue(),"");
    assert.equal(await nav.isVisible(),true);await search.press("Escape");
    await nav.waitFor({state:"detached"});await show.waitFor();
    await page.waitForFunction(()=>document.activeElement?.classList.contains("conversation-header-navigation"));
    assert.equal(await main.evaluate(el=>el.inert),false);
    assert.equal(await page.evaluate(()=>window.aborts),0);
    assert.equal(await draft.inputValue(),"Keep the unsent message");
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));await opener.click();
   let nav=page.getByRole("dialog",{name:labels.en.nav,exact:true});
   const project=nav.getByRole("button",{name:labels.en.project,exact:true});
   await project.click();const nested=page.getByRole("dialog",{name:labels.en.project,exact:true});await nested.waitFor();
   await page.waitForFunction(()=>document.activeElement?.hasAttribute("data-autofocus"));
   await page.keyboard.press("Escape");await nested.waitFor({state:"detached"});assert.equal(await nav.isVisible(),true);
   assert.equal(await project.evaluate(el=>el===document.activeElement),true,"nested dialog returns to its own opener");
   // A background artifact/tool reveal takes precedence over navigation.
   await page.evaluate(()=>window.openFixtureTools());
   const tools=page.getByRole("dialog",{name:labels.en.tools,exact:true});await tools.waitFor();
   assert.equal(await sidebar.getAttribute("role"),null);assert.equal(await sidebar.evaluate(el=>el.inert),true);
   await page.waitForFunction(()=>document.activeElement?.classList.contains("right-panel-close-button"));
   await page.keyboard.press("Escape");await tools.waitFor({state:"detached"});
   nav=page.getByRole("dialog",{name:labels.en.nav,exact:true});await nav.waitFor();
   // The still-mounted project action opened the temporary tools overlay;
   // reactivating navigation must preserve that exact surviving opener,
   // rather than stealing focus to the initial Close button.
   await page.waitForFunction(()=>document.activeElement?.textContent?.trim()==="New project session");
   assert.equal(await project.evaluate(el=>el===document.activeElement),true);
   await page.keyboard.press("Escape");await nav.waitFor({state:"detached"});
   assert.equal(await page.evaluate(()=>window.aborts),0);
   await page.getByTestId("fixture-main-action").click();assert.equal(await page.evaluate(()=>window.mainActions),1);
   assert.equal(await draft.inputValue(),"Keep the unsent message");
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log(`PASS: mobile navigation ${width}px ${theme}, three locales, real modal/free desktop, keyboard trap, nested/project/workspace precedence, exact focus and retained draft`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
