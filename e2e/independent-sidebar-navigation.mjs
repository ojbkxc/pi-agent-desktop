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
import {I18nProvider} from "./hooks/useI18n";
import {SidebarSectionHeading} from "./components/SidebarSectionHeading";
import {SidebarSearchControls} from "./components/SidebarSearchControls";
import {SidebarStartActions} from "./components/SidebarStartActions";
import {SessionSearch} from "./components/SessionSearch";
import {handleSidebarTreeKeyDown} from "./lib/sidebar-navigation";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
function Section({label,child}){
 const [expanded,setExpanded]=useState(true);
 return <section>
   <div className="sidebar-project-tree-header"><SidebarSectionHeading aria-expanded={expanded} title={label}
    onActivate={()=>setExpanded(v=>!v)} onExpand={()=>setExpanded(true)} onCollapse={()=>setExpanded(false)}>
    <span className="sidebar-project-tree-title">{label}</span>
   </SidebarSectionHeading></div>
   {expanded&&<div className="sidebar-project-tree-children"><button type="button" data-sidebar-tree-row role="treeitem"
    onKeyDown={event=>handleSidebarTreeKeyDown(event,{activate:()=>{window.__select=child;}})}>{child}</button></div>}
 </section>;
}
function Fixture(){
 const [query,setQuery]=useState(""),[mode,setMode]=useState(false);
 useGlobalKeyboardShortcuts({});
 useEffect(()=>{registerAbortHandler(()=>{window.__stops++;});return()=>registerAbortHandler(null);},[]);
 return <I18nProvider><aside className="app-sidebar session-sidebar" style={{width:innerWidth<=640?"100%":260,height:"100dvh",display:"flex",flexDirection:"column",minWidth:0}}>
   <div className="session-sidebar-header"><SidebarStartActions chatCwd="/fixture/chat" project={{cwd:"/fixture/project",name:"Fixture"}} onCreate={()=>{}}/></div>
   <SidebarSearchControls query={query} contentSearch={mode} onChange={setQuery} onContentSearchChange={setMode}/>
   <SessionSearch open={mode} query={query} selectedSessionId={null} onSelectSession={(s,e,b)=>{window.__selected={id:s.id,entry:e,block:b};}}>
     <div className="sidebar-project-tree" role="tree">
       <Section label="Needs you" child="Needs one"/>
       <Section label="Resident" child="Resident one"/>
       <Section label="Chats" child="Chat one"/>
       <Section label="Projects" child="Project one"/>
     </div>
   </SessionSearch>
 </aside></I18nProvider>;
}
window.__stops=0;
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
  for(const width of [1280,390])for(const theme of ["light","dark"]){
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:width===390,reducedMotion:"reduce"});
    const errors=[],writes=[];
    page.on("pageerror",e=>errors.push(e.message));
    await pinLocale(page,"en");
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
      assert.equal(await page.locator(":focus").textContent(),"Needs you");
      await page.keyboard.press("ArrowLeft");
      assert.equal(await page.getByRole("treeitem",{name:"Needs you",exact:true}).getAttribute("aria-expanded"),"false");
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(":focus").textContent(),"Resident");
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(":focus").textContent(),"Resident one");
      await page.keyboard.press("ArrowDown");
      assert.equal(await page.locator(":focus").textContent(),"Chats");
      await page.keyboard.press("End");
      assert.equal(await page.locator(":focus").textContent(),"Project one");
      await page.keyboard.press("Home");
      assert.equal(await page.locator(":focus").textContent(),"Needs you");
      await page.keyboard.press("ArrowRight");
      assert.equal(await page.getByRole("treeitem",{name:"Needs you",exact:true}).getAttribute("aria-expanded"),"true");
      await page.keyboard.press("ArrowUp");
      assert.ok(await field.evaluate(el=>el===document.activeElement));
      await field.fill("fixture");
      const titles=page.getByRole("button",{name:"Titles",exact:true});
      const messages=page.getByRole("button",{name:"Search messages",exact:true});
      assert.equal(await titles.getAttribute("aria-pressed"),"true");
      for(const button of [titles,messages]){
        const rect=await button.boundingBox();assert.ok(rect.x>=0&&rect.x+rect.width<=width);
        if(width===390)assert.ok(rect.height>=44,JSON.stringify(rect));
      }
      await page.screenshot({path:`test-results/independent-sidebar-navigation/${width}-${theme}-titles.png`});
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
      await page.screenshot({path:`test-results/independent-sidebar-navigation/${width}-${theme}-messages.png`});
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
      await page.getByRole("button",{name:"Clear search",exact:true}).click();
      assert.equal(await field.inputValue(),"");
      assert.equal(await messages.count(),0);
      assert.ok(await field.evaluate(el=>el===document.activeElement));
      assert.deepEqual(errors,[]);
      assert.deepEqual(writes,[]);
      console.log(`PASS: independent sidebar at ${width}px ${theme} (section navigation, explicit search scope, IME, result jump, Esc isolation)`);
    } finally {await page.close();}
  }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
