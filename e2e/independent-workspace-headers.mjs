// Actual independent frame, conversation header, tool strip, TabBar and
// overlay focus; synthetic title/tab content, no real trust, model, file or
// terminal operation. Controller callbacks only mutate fixture state.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useCallback,useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {createPortal} from "react-dom";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {ConversationWorkspaceFrame} from "./components/ConversationWorkspaceFrame";
import {ConversationWorkspaceHeader,MobileWorkspaceTrustNotice,WorkspaceToolTabHeader} from "./components/ConversationWorkspaceHeader";
import {TabBar} from "./components/TabBar";
import {useIsMobile,useIsCompactWorkspace} from "./hooks/useIsMobile";
import {useWorkspaceOverlayFocus} from "./hooks/useWorkspaceOverlayFocus";
import {useResizablePanel} from "./hooks/useResizablePanel";
const summary="↑125.7k · ↓34.8k · $12.34 · 82.4% ctx";
const title="A long conversation title that should use the whole available reading column rather than an arbitrary viewport maximum";
const project={projectLabel:"Customer migration / alpha workspace",path:"/fixture/projects/alpha",branchLabel:"feature/verified-routing"};
const initialTabs=[
 {id:"file",label:"requirements.md",filePath:"/fixture/requirements.md"},
 {id:"side",label:"Review conversation",filePath:"fixture-side",kind:"side"},
 {id:"artifact",label:"Evidence report",filePath:"fixture-artifact",kind:"artifact"},
 {id:"term",label:"Terminal 1",filePath:"fixture-terminal",kind:"terminal"}
];
const maxSidebar=()=>300,maxPanel=()=>520;
function Fixture(){
 const {t,setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const mobile=useIsMobile(),compact=useIsCompactWorkspace();
 const [sidebar,setSidebar]=useState(!mobile),[open,setOpen]=useState(false),[expanded,setExpanded]=useState(false),[cover,setCover]=useState(false);
 const [more,setMore]=useState(false),[stats,setStats]=useState(false),[tree,setTree]=useState(false),[tabs,setTabs]=useState(initialTabs),[active,setActive]=useState("file");
 const sidebarWidth=useRef(248),panelWidth=useRef(480),headerRef=useRef(null),centerRef=useRef(null);
 const sidebarResize=useResizablePanel({ariaLabel:t("layout.resizeSidebar"),cssVariable:"--sidebar-width",defaultWidth:248,getMaxWidth:maxSidebar,growthDirection:"right",maxWidth:300,minWidth:200,storageKey:"header-fixture-sidebar",widthRef:sidebarWidth});
 const rightResize=useResizablePanel({ariaLabel:t("layout.resizeFilePanel"),cssVariable:"--right-panel-width",defaultWidth:480,getMaxWidth:maxPanel,growthDirection:"left",maxWidth:520,minWidth:320,storageKey:"header-fixture-right",widthRef:panelWidth});
 const overlay=open&&(compact||expanded),close=()=>{setOpen(false);setExpanded(false)};
 const overlayRef=useWorkspaceOverlayFocus(close,overlay,open,mobile);
 const panelRef=useCallback(node=>{rightResize.panelRef.current=node;overlayRef.current=node},[rightResize.panelRef,overlayRef]);
 const trustAction={label:t("trust.resourcesNotLoaded"),onSelect:()=>window.__trust++};
 useEffect(()=>setSidebar(!mobile),[mobile]);
 const toggleFile=()=>{if(open)close();else setOpen(true)};
 const selectTab=id=>{window.__tabEvents.push(id);setActive(id)};
 const closeTab=id=>{window.__closedTabs.push(id);setTabs(list=>list.filter(tab=>tab.id!==id));if(active===id)setActive("file")};
 const fileAction={label:t(open?"workspace.hidePanel":"workspace.showPanel"),shown:open,controls:"file-panel",onSelect:toggleFile};
 return <ConversationWorkspaceFrame isMobile={mobile} sidebarOpen={sidebar} mobileSidebarReady={true}
 rightPanelOpen={open} rightPanelFullWidth={expanded} rightPanelOverlay={overlay} pageOpen={cover}
 sidebarRef={sidebarResize.panelRef} centerColumnRef={centerRef} rightPanelRef={panelRef}
 sidebarResize={sidebarResize} rightPanelResize={rightResize} sidebarResizeTitle={t("layout.resizeSidebar")} rightPanelResizeTitle={t("layout.resizeFilePanel")} panelDialogLabel={t("workspace.panelDialog")} sidebarDialogLabel={t("sidebar.navigationDialog")}
 onSidebarClose={()=>setSidebar(false)} onRightPanelClose={close}
 navigation={<div style={{padding:12}}><button data-autofocus onClick={()=>setSidebar(false)}>{t("sidebar.hide")}</button></div>}
 header={<ConversationWorkspaceHeader headerRef={headerRef} macInset={false} isMobile={mobile} mobileFileToggleVisible={mobile} rightPanelOpen={open}
 title={cover?t("teams.overview.workspace"):title} subtitle={t("workspace.chatTitle")} workspace={cover?null:project} chatContext={!cover} usageSummary={cover?undefined:summary}
 navigationAction={!sidebar?{label:t("sidebar.show"),onSelect:()=>setSidebar(true)}:undefined}
 backAction={cover?{label:t("appshell.backToChat"),onSelect:()=>setCover(false)}:undefined}
 trustAction={!mobile?trustAction:undefined}
 terminalAction={!mobile?{label:t("terminal.showDock"),shown:open&&active==="term",controls:"file-panel",onSelect:()=>{window.__terminal++;selectTab("term");setOpen(true)}}:undefined}
 fileAction={!mobile?fileAction:undefined}
 moreActions={!cover&&<div className="app-topbar-actions"><div className="app-topbar-more"><button className="native-toolbar-button app-topbar-more-trigger" aria-label={t("appshell.moreActions")} aria-expanded={more} aria-haspopup="menu" onClick={()=>setMore(value=>!value)}>···</button>
 {more&&createPortal(<div role="menu" className="native-popover app-menu app-topbar-more-menu" style={{position:"fixed",top:54,right:60,zIndex:700}}>
 <button role="menuitem" onClick={()=>{setStats(true);setMore(false)}}>{t("appshell.sessionStats")}<small>{summary}</small></button></div>,document.body)}
 </div></div>}
 featurePopover={stats&&createPortal(<div role="dialog" aria-label={t("appshell.sessionStats")} className="native-popover" style={{position:"fixed",top:58,right:16,zIndex:700}}><span>{summary}</span><button onClick={()=>setStats(false)}>{t("i18n.close")}</button></div>,document.body)}
 />}
 centerNotice={mobile&&<MobileWorkspaceTrustNotice action={trustAction}/>}
 conversation={<div style={{padding:20}}><button data-testid="fixture-cover-open" onClick={()=>setCover(true)}>{t("teams.overview.workspace")}</button><p>Fixture conversation only.</p><textarea aria-label="Fixture draft" defaultValue="retained draft"/></div>}
 coveringPage={cover&&<section className="scheduled-view" data-testid="fixture-cover-page"><p>{t("teams.overview.workspace")}</p></section>}
 terminalDock={null}
 mobilePanelToggle={mobile&&<button type="button" className="right-panel-toggle-button" inert={overlay} aria-label={fileAction.label} onClick={toggleFile}>▣</button>}
 toolPanel={<>
 <WorkspaceToolTabHeader macInset={false}
 tabs={<TabBar label={t("workspace.toolTabs")} tabs={tabs} activeTabId={active} onSelectTab={selectTab} onCloseTab={closeTab} onNewTerminal={()=>window.__newTerminal++}/>}
 treeAction={{label:t(tree?"contextPanel.hideFileList":"contextPanel.showFileList"),shown:tree,onSelect:()=>setTree(value=>!value)}}
 expandAction={{label:t(expanded?"files.restorePanelWidth":"files.expandPanel"),expanded,onSelect:()=>setExpanded(value=>!value)}}
 closeAction={{label:t("workspace.hidePanel"),shown:open,onSelect:close}}
 /><div style={{padding:16}}><p data-testid="fixture-active-tab">{active}</p><p data-testid="fixture-tree-state">{tree?"tree visible":"tree hidden"}</p></div>
 </>}
 />;
}
window.__trust=0;window.__terminal=0;window.__tabEvents=[];window.__closedTabs=[];window.__newTerminal=0;
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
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
const out="test-results/independent-workspace-headers";
await mkdir(out,{recursive:true});
const labels={
 en:{trust:"Restricted mode",preview:"Workspace preview",close:"Hide workspace",tabs:"Workspace tabs",tree:"Show file list"},
 "zh-CN":{trust:"受限模式",preview:"工作区预览",close:"隐藏工作区",tabs:"工作区标签页",tree:"显示文件列表"},
 "zh-TW":{trust:"受限模式",preview:"工作區預覽",close:"隱藏工作區",tabs:"工作區分頁",tree:"顯示檔案清單"},
};
const widths=[1280,800,320],themes=["light","dark"];
const widthFilter=process.env.WORKSPACE_HEADERS_WIDTH;
const themeFilter=process.env.WORKSPACE_HEADERS_THEME;
assert.ok(!widthFilter||widths.includes(Number(widthFilter)),"invalid workspace headers width");
assert.ok(!themeFilter||themes.includes(themeFilter),"invalid workspace headers theme");
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!widthFilter||w===Number(widthFilter)))for(const colorScheme of themes.filter(t=>!themeFilter||t===themeFilter)){
  const mobile=width<=640,compact=width<=959;
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:mobile,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],external=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
   const req=route.request(),url=new URL(req.url());
   if(url.origin!==base){external.push(req.url());return route.abort();}
   if(req.method()!=="GET"){writes.push(req.url());return route.abort();}
   return route.continue();
  });
  try{
   await page.goto(base);await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark");},colorScheme);
   const header=page.locator(".app-topbar"),identity=header.locator(".conversation-header-identity"),usage=header.locator(".conversation-header-usage");
   const panel=page.locator("#file-panel"),close=panel.getByRole("button",{name:"Hide workspace",exact:true}),trust=page.getByRole("button",{name:"Restricted mode",exact:true});
   const fileOpen=page.getByRole("button",{name:"Show workspace",exact:true}),more=header.getByRole("button",{name:"More session actions",exact:true});
   await header.waitFor();await trust.first().waitFor();
   assert.equal(await trust.count(),1,"exactly one real restricted-project permission action");
   assert.equal(await header.getByRole("button",{name:"Restricted mode",exact:true}).count(),mobile?0:1);
   assert.equal(await page.locator("[data-mobile-trust-banner]").count(),mobile?1:0);
   await trust.click();assert.equal(await page.evaluate(()=>window.__trust),1);
   // The fixture callback did not approve trust; warning must remain present.
   assert.equal(await trust.count(),1);
   const context=header.locator(".conversation-header-context");
   await context.waitFor();assert.match(await context.textContent(),/Customer migration \/ alpha workspace.*feature\/verified-routing/);
   assert.equal(await context.getAttribute("title"),"/fixture/projects/alpha · feature/verified-routing");
   if(!mobile){
    await page.getByRole("button",{name:"Hide sidebar",exact:true}).click();
    await page.getByRole("button",{name:"Show sidebar",exact:true}).waitFor();
    // Inert and the Show button commit immediately, but the real sidebar
    // still animates width/min-width. Wait for its actual collapsed geometry,
    // rather than measuring a transitioning title (especially on CI).
    await page.waitForFunction(()=>{
     const sidebar=document.querySelector("#session-sidebar");
     return sidebar?.inert===true&&sidebar.getBoundingClientRect().width<=1&&document.fonts.status==="loaded"&&
      !document.getAnimations().some(animation=>animation instanceof CSSTransition&&animation.playState==="running");
    },undefined,{timeout:5000});
    const idBox=await identity.boundingBox();assert.ok(idBox.width>300,"title must grow into the available column: "+JSON.stringify(idBox));
    await usage.waitFor();assert.ok(await usage.isVisible());
   }else{
    const nav=header.getByRole("button",{name:"Show sidebar",exact:true});
    const [navBox,moreBox,toggleBox,contextBox]=await Promise.all([nav.boundingBox(),more.boundingBox(),fileOpen.boundingBox(),context.boundingBox()]);
    assert.ok(navBox.width>=44&&navBox.height>=44);
    assert.ok(moreBox.x+moreBox.width<=toggleBox.x+2,JSON.stringify({moreBox,toggleBox}));
    assert.ok(contextBox.width>200&&contextBox.x>=0&&contextBox.x+contextBox.width<=width+1);
    assert.equal(await usage.isVisible(),false);
   }
   await page.screenshot({path:`${out}/${width}-${colorScheme}-conversation.png`});
   // Full usage is still accessible from the long-tail menu.
   await more.click();await page.getByRole("menuitem",{name:/Session stats/i}).click();
   const stats=page.getByRole("dialog",{name:"Session stats"});await stats.waitFor();
   assert.match(await stats.textContent(),/125.7k/);
   await stats.getByRole("button",{name:"Close",exact:true}).click();await stats.waitFor({state:"detached"});
   // Cover/back remains a common action even when the header gets narrow.
   await page.getByTestId("fixture-cover-open").click();await page.getByTestId("fixture-cover-page").waitFor();
   await header.getByRole("button",{name:"Back to chat",exact:true}).click();await page.getByTestId("fixture-cover-page").waitFor({state:"detached"});
   assert.equal(await page.getByRole("textbox",{name:"Fixture draft"}).inputValue(),"retained draft");
   if(!mobile)await page.getByRole("button",{name:"Show sidebar",exact:true}).click();
   await fileOpen.click();await close.waitFor();
   if(!compact){
    // With both rails open the real *local* header is narrow on a 1280px window.
    await page.waitForFunction(()=>{
     const sidebar=document.querySelector("#session-sidebar"),panel=document.querySelector("#file-panel");
     return sidebar?.classList.contains("sidebar-open")&&panel?.classList.contains("right-panel-open")&&
      !document.getAnimations().some(animation=>animation instanceof CSSTransition&&animation.playState==="running");
    },undefined,{timeout:5000});
    assert.ok(await header.evaluate(el=>el.getBoundingClientRect().width<640),"both open rails leave a narrow local header");
    assert.equal(await usage.isVisible(),false,"usage cannot squeeze out identity/actions in a narrow desktop split");
    assert.equal(await more.isVisible(),true);
    await panel.getByRole("button",{name:"Expand panel to full width"}).focus();await page.keyboard.press("Enter");
   }
   const dialog=page.getByRole("dialog",{name:"Workspace preview",exact:true});await dialog.waitFor();
   const tabs=dialog.getByRole("tablist",{name:"Workspace tabs",exact:true});
   const file=tabs.locator('[data-tab-id="file"]'),side=tabs.locator('[data-tab-id="side"]'),artifact=tabs.locator('[data-tab-id="artifact"]'),term=tabs.locator('[data-tab-id="term"]');
   await file.focus();await page.keyboard.press("ArrowRight");assert.equal(await side.getAttribute("aria-selected"),"true");
   await page.keyboard.press("ArrowRight");assert.equal(await artifact.getAttribute("aria-selected"),"true");
   await page.keyboard.press("ArrowRight");assert.equal(await term.getAttribute("aria-selected"),"true");
   assert.deepEqual(await page.evaluate(()=>window.__tabEvents.slice(-3)),["side","artifact","term"]);
   const tree=dialog.locator(".file-tree-toggle");await tree.click();assert.equal(await tree.getAttribute("aria-pressed"),"true");
   await tree.click();assert.equal(await tree.getAttribute("aria-pressed"),"false");
   if(mobile){
    const [closeBox,treeBox,tabBox]=await Promise.all([close.boundingBox(),tree.boundingBox(),tabs.boundingBox()]);
    assert.ok(closeBox.width>=44&&closeBox.height>=44&&treeBox.width>=44&&treeBox.height>=44);
    assert.ok(width-(closeBox.x+closeBox.width)<=12,"drawer close should be at the actual edge, no dead 52px gutter");
    assert.ok(tabBox.width>140,"scrollable tabs retain meaningful width");
   }
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const localizedDialog=page.getByRole("dialog",{name:copy.preview,exact:true});
    await localizedDialog.waitFor();
    await localizedDialog.getByRole("tablist",{name:copy.tabs,exact:true}).waitFor();
    await localizedDialog.getByRole("button",{name:copy.close,exact:true}).waitFor();
    await page.screenshot({path:`${out}/${width}-${colorScheme}-${locale}-tools.png`});
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));await close.waitFor();
   await close.focus();await page.keyboard.press("Escape");
   await page.waitForFunction(()=>!document.querySelector("#file-panel")?.classList.contains("right-panel-open"));
   assert.equal(await page.getByRole("textbox",{name:"Fixture draft"}).inputValue(),"retained draft");
   if(!mobile){
    // Common terminal action uses actual callback and keeps the same tab IDs.
    await header.getByRole("button",{name:/terminal/i}).click();await panel.locator('[data-tab-id="term"]').waitFor();
    assert.equal(await page.evaluate(()=>window.__terminal),1);
    assert.equal(await panel.locator('[data-tab-id="term"]').getAttribute("aria-selected"),"true");
    await panel.getByRole("button",{name:"Hide workspace",exact:true}).click();
   }
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
   console.log(`${width}/${colorScheme}: one trust action, local-width title/context/usage, real TabBar + workspace controls, three locales, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
