// Isolated real sidebar navigation controls and message-search results.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useState,useEffect} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SidebarNavigationFrame,SidebarNavigationViewport} from "./components/SidebarNavigationFrame";
import {SidebarSectionAction} from "./components/SidebarSectionAction";
import {WorkspaceSidebarGroup} from "./components/WorkspaceSidebarGroup";
import {SidebarSectionHeading} from "./components/SidebarSectionHeading";
import {SidebarSearchControls} from "./components/SidebarSearchControls";
import {SidebarStartActions} from "./components/SidebarStartActions";
import {SessionSearch} from "./components/SessionSearch";
import {handleSidebarTreeKeyDown} from "./lib/sidebar-navigation";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
function Section({labelKey,child,actions=false}){
 const {t}=useI18n();const label=t(labelKey);
 const [expanded,setExpanded]=useState(true),[menu,setMenu]=useState(false);
 return <section>
   <div className="sidebar-project-tree-header"><SidebarSectionHeading aria-expanded={expanded} title={label}
    onActivate={()=>setExpanded(v=>!v)} onExpand={()=>setExpanded(true)} onCollapse={()=>setExpanded(false)}>
    <span className="sidebar-project-tree-title">{label}</span>
   </SidebarSectionHeading>{actions&&<div className="sidebar-project-tree-tools">
     <SidebarSectionAction kind="menu" label={t("sidebar.projectViewMenu")} className="sidebar-project-tree-menu" expanded={menu} onClick={()=>setMenu(v=>!v)}/>
     <SidebarSectionAction kind="add" label={t("sidebar.addProject")} className="sidebar-project-tree-add" onClick={()=>{window.__projectAdd++;}}/>
   </div>}</div>
   {expanded&&<div className="sidebar-project-tree-children"><button type="button" data-sidebar-tree-row role="treeitem"
    onKeyDown={event=>handleSidebarTreeKeyDown(event,{activate:()=>{window.__select=child;}})}>{child}</button></div>}
 </section>;
}
function Fixture(){
 const [query,setQuery]=useState(""),[mode,setMode]=useState(false);
 useGlobalKeyboardShortcuts({});
 useEffect(()=>{registerAbortHandler(()=>{window.__stops++;});return()=>registerAbortHandler(null);},[]);
 return <I18nProvider><aside className="app-sidebar" style={{width:innerWidth<=640?"100%":280,height:"100dvh",display:"flex",flexDirection:"column",minWidth:0}}>
   <SidebarNavigationFrame desktopPlatform={null} startActions={<SidebarStartActions chatCwd="/fixture/chat" project={{cwd:"/fixture/project/worktree",name:"Fixture"}} onCreate={(cwd,kind)=>{window.__created={cwd,kind};}}/>}
     search={<SidebarSearchControls query={query} contentSearch={mode} onChange={setQuery} onContentSearchChange={setMode}/>}>
   <SidebarNavigationViewport><SessionSearch open={mode} query={query} selectedSessionId={null} onSelectSession={(s,e,b)=>{window.__selected={id:s.id,entry:e,block:b};}}>
     <div className="sidebar-project-tree" role="tree">
       <Section labelKey="needsYou.title" child="Needs one"/>
       <Section labelKey="resident.title" child="Resident one"/>
       <Section labelKey="sidebar.chats" child="Chat one"/>
       <Section labelKey="sidebar.projects" child="Project one" actions/>
     </div>
   </SessionSearch></SidebarNavigationViewport>
   <WorkspaceSidebarGroup activeLabel="Fixture" runningCount={2} teamsRunning>
     {Array.from({length:7},(_,i)=><button key={i} className="sidebar-header-row sidebar-scheduled-row">Tool {i+1}</button>)}
   </WorkspaceSidebarGroup>
   </SidebarNavigationFrame>
 </aside></I18nProvider>;
}
window.__stops=0;window.__projectAdd=0;
createRoot(document.querySelector("#root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const result=(id,name)=>({session:{id,name,cwd:"/fixture/chat",path:"/fixture/"+id,workspaceKind:"chat",firstMessage:"fixture",messageCount:2,created:"2026-01-01T00:00:00Z",modified:"2026-01-01T00:00:00Z"},entryId:"entry-"+id,blockIndex:1,before:"",match:"fixture",after:" result"});
const server=createServer((req,res)=>{
  if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
  if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
  if(req.url?.startsWith("/api/sessions/search?")){res.setHeader("Content-Type","application/json");return res.end(JSON.stringify({results:[result("a","First result"),result("b","Second result")],truncated:false}));}
  if(req.url!=="/"){res.statusCode=404;return res.end();}
  res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  await mkdir("test-results/independent-sidebar-navigation",{recursive:true});
  const labels={
    en:{needs:"Needs you",resident:"Always on",chats:"Chats",titles:"Titles & projects",messages:"Search messages",clear:"Clear search",add:"Add project",menu:"Projects menu"},
    "zh-CN":{needs:"需要你",resident:"常驻",chats:"对话",titles:"标题与项目",messages:"搜索对话内容",clear:"清除搜索",add:"添加项目",menu:"项目菜单"},
    "zh-TW":{needs:"需要你",resident:"常駐",chats:"對話",titles:"標題與專案",messages:"搜尋對話內容",clear:"清除搜尋",add:"新增專案",menu:"專案選單"},
  };
  for(const width of [1280,390])for(const theme of ["light","dark"])for(const locale of Object.keys(labels)){
    const label=labels[locale];
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:width===390,reducedMotion:"reduce"});
    const errors=[],writes=[];
    page.on("pageerror",e=>errors.push(e.message));
    await pinLocale(page,locale);
    await page.route("**/*",route=>{
      const r=route.request();
      if(!r.url().startsWith(base))return route.abort();
      if(r.method()!=="GET"){writes.push(r.url());return route.abort();}
      return route.continue();
    });
    try{
      await page.goto(base);
      await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
      const field=page.getByRole("searchbox");
      await field.waitFor();
      await field.focus();
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(":focus").textContent(),label.needs);
      await page.keyboard.press("ArrowLeft");
      assert.equal(await page.getByRole("treeitem",{name:label.needs,exact:true}).getAttribute("aria-expanded"),"false");
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(":focus").textContent(),label.resident);
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(":focus").textContent(),"Resident one");
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(":focus").textContent(),label.chats);
      await page.keyboard.press("End");
      assert.equal(await page.locator(":focus").textContent(),"Project one");
      await page.keyboard.press("Home");
      assert.equal(await page.locator(":focus").textContent(),label.needs);
      await page.keyboard.press("ArrowRight");
      assert.equal(await page.getByRole("treeitem",{name:label.needs,exact:true}).getAttribute("aria-expanded"),"true");
      await page.keyboard.press("ArrowUp");
      assert.ok(await field.evaluate(el=>el===document.activeElement));
      await field.fill("fixture");
      const titles=page.getByRole("button",{name:label.titles,exact:true});
      const messages=page.getByRole("button",{name:label.messages,exact:true});
      assert.equal(await titles.getAttribute("aria-pressed"),"true");
      for(const button of [titles,messages]){
        const rect=await button.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width);
        if(width===390)assert.ok(rect.height>=44,JSON.stringify(rect));
      }
      await page.screenshot({path:`test-results/independent-sidebar-navigation/${width}-${theme}-${locale}-titles.png`});
      await field.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",isComposing:true,bubbles:true})));
      assert.equal(await messages.getAttribute("aria-pressed"),"false","IME Enter must not start full-text search");
      await field.press("Enter");
      assert.equal(await messages.getAttribute("aria-pressed"),"true");
      const rows=page.locator("[data-sidebar-search-result]");
      await rows.last().waitFor();
      await field.press("ArrowDown");
      assert.ok(await rows.first().evaluate(el=>el===document.activeElement));
      await page.keyboard.press("End");
      assert.ok(await rows.last().evaluate(el=>el===document.activeElement));
      await page.keyboard.press("Home");
      assert.ok(await rows.first().evaluate(el=>el===document.activeElement));
      await page.keyboard.press("ArrowDown");
      assert.ok(await rows.last().evaluate(el=>el===document.activeElement));
      await page.keyboard.press("Enter");
      assert.deepEqual(await page.evaluate(()=>window.__selected),{id:"b",entry:"entry-b",block:1});
      await page.screenshot({path:`test-results/independent-sidebar-navigation/${width}-${theme}-${locale}-messages.png`});
      await page.keyboard.press("Escape");
      assert.ok(await field.evaluate(el=>el===document.activeElement));
      assert.equal(await messages.getAttribute("aria-pressed"),"true");
      assert.equal(await page.evaluate(()=>window.__stops),0);
      await page.keyboard.press("Escape");
      assert.equal(await titles.getAttribute("aria-pressed"),"true");
      assert.equal(await field.inputValue(),"fixture");
      await messages.click();
      await titles.click();
      assert.equal(await titles.getAttribute("aria-pressed"),"true");
      await page.getByRole("button",{name:label.clear,exact:true}).click();
      assert.equal(await field.inputValue(),"");
      assert.equal(await messages.count(),0);
      assert.ok(await field.evaluate(el=>el===document.activeElement));
      await page.locator(".sidebar-start-chat").click();
      assert.deepEqual(await page.evaluate(()=>window.__created),{cwd:"/fixture/chat",kind:"chat"});
      await page.locator(".sidebar-start-project").click();
      assert.deepEqual(await page.evaluate(()=>window.__created),{cwd:"/fixture/project/worktree",kind:"project"});
      const add=page.getByRole("button",{name:label.add,exact:true});
      const menu=page.getByRole("button",{name:label.menu,exact:true});
      await menu.focus();
      await menu.click();
      assert.equal(await menu.getAttribute("aria-expanded"),"true");
      await add.click();assert.equal(await page.evaluate(()=>window.__projectAdd),1);
      await page.setViewportSize({width,height:440});
      await page.locator(".sidebar-workspace-toggle").click();
      const nav=await page.locator(".sidebar-navigation-viewport").boundingBox();
      const dock=await page.locator(".sidebar-workspace-list").boundingBox();
      assert.ok(nav.height>80,JSON.stringify({nav,dock}));
      assert.ok(dock.height<=140,JSON.stringify(dock));
      assert.ok(await page.locator(".sidebar-workspace-list").evaluate(el=>el.scrollHeight>el.clientHeight));
      await page.locator(".sidebar-workspace-toggle").click();
      assert.deepEqual(errors,[]);
      assert.deepEqual(writes,[]);
      console.log(`PASS: independent sidebar at ${width}px ${theme} ${locale} (section navigation, explicit search scope, IME, result jump, Esc isolation)`);
    } finally {await page.close();}
  }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
