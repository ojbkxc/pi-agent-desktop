// Real sidebar search field and content search against a controlled GET fixture.
// This contains no user sessions, native calls, model requests or mutations.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SidebarSearchControls} from "./components/SidebarSearchControls";
import {SessionSearch} from "./components/SessionSearch";
import {listAvailableProjectRoots} from "./lib/project-group";
const catalog=[
 {id:"alpha",name:"Needle",cwd:"/fixture/alpha",modified:"2021-01-02",workspaceKind:"project"},
 {id:"beta",name:"Other project",cwd:"/fixture/beta",modified:"2021-01-01",workspaceKind:"project"}
];
function Fixture(){
 const [query,setQuery]=useState(""),[open,setOpen]=useState(false),[selected,setSelected]=useState(null);
 const {setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const inventory=listAvailableProjectRoots(catalog,null,new Set(),new Set());
 return <aside className="session-sidebar" style={{width:innerWidth>640?280:"100%",height:"100dvh",display:"flex",flexDirection:"column",minWidth:0}}>
 <SidebarSearchControls query={query} contentSearch={open} onChange={setQuery} onContentSearchChange={setOpen}/>
 <output data-testid="fixture-project-choices">{inventory.join("|")}</output>
 <SessionSearch open={open} query={query} selectedSessionId={selected} onSelectSession={(s,e,b)=>{window.selected={id:s.id,entry:e,block:b};setSelected(s.id)}}>
  <div className="sidebar-project-tree" role="tree">{catalog.filter(s=>s.name.toLowerCase().includes(query.toLowerCase())).map(s=><button key={s.id} data-sidebar-tree-row>{s.name}</button>)}</div>
 </SessionSearch></aside>;
}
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
const wf=process.env.SEARCH_RECOVERY_WIDTH,tf=process.env.SEARCH_RECOVERY_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid search recovery width");
assert.ok(!tf||themes.includes(tf),"invalid search recovery theme");
const labels={
 en:{messages:"Search messages",titles:"Titles & projects",retry:"Retry",failed:"Could not search conversations"},
 "zh-CN":{messages:"搜索对话内容",titles:"标题与项目",retry:"重试"},
 "zh-TW":{messages:"搜尋對話內容",titles:"標題與專案",retry:"重試"},
};
function response(id){
  return {results:[{session:{id,name:`Result ${id}`,workspaceKind:"project",cwd:"/fixture/alpha",path:"/fixture/"+id,firstMessage:"Needle",messageCount:1,created:"2021-01-01",modified:"2021-01-02"},entryId:"entry-"+id,blockIndex:3,before:"",match:"needle",after:" fixture"}],truncated:false};
}
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(v=>!wf||v===Number(wf)))for(const theme of themes.filter(v=>!tf||v===tf)){
  const page=await browser.newPage({viewport:{width,height:700},hasTouch:width<640,reducedMotion:"reduce",colorScheme:theme});
  const requests=[],writes=[],errors=[];
  const blocked=[];
  await pinLocale(page,"en");
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{
   const request=route.request(),url=new URL(request.url());
   if(url.origin!==base)return route.abort();
   if(request.method()!=="GET"){writes.push(request.url());return route.abort();}
   if(url.pathname!=="/api/sessions/search")return route.continue();
   requests.push(url.searchParams.get("q"));
   if(requests.length===1)return route.fulfill({status:503,body:"fixture failure"});
   if(requests.length===2)return route.fulfill({json:response("initial")});
   if(requests.length===3){blocked.push(route);return;}
   if(requests.length===4)return route.fulfill({json:response("current")});
   return route.fulfill({status:500,body:"fixture unexpected request"});
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.classList.toggle("dark",theme==="dark");document.documentElement.dataset.theme=theme},theme);
   const field=page.getByRole("searchbox"),rows=page.locator("[data-sidebar-search-result]");
   await field.fill("needle");await page.getByRole("button",{name:labels.en.messages,exact:true}).click();
   await page.getByText(labels.en.failed,{exact:true}).waitFor();
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const retry=page.getByRole("button",{name:copy.retry,exact:true});
    await retry.waitFor();
    const box=await retry.boundingBox();
    assert.ok(box.width>100&&box.x>=0&&box.x+box.width<=width+1);
    if(width<640)assert.ok(box.height>=44,"retry touch target too small");
    assert.equal(await rows.count(),0);
    assert.equal(requests.length,1,"locale and focus cannot silently retry");
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   const retry=page.getByRole("button",{name:"Retry",exact:true});
   await retry.waitFor();await field.press("ArrowDown");
   assert.equal(await retry.evaluate(el=>el===document.activeElement),true);
   await page.keyboard.press("Escape");assert.equal(await field.evaluate(el=>el===document.activeElement),true);
   await field.press("ArrowDown");await page.keyboard.press("Enter");
   assert.equal(await field.evaluate(el=>el===document.activeElement),true,"keyboard retry returns focus to search");
   await page.getByText("Result initial",{exact:true}).waitFor();
   assert.deepEqual(requests,["needle","needle"]);
   assert.equal(await page.getByTestId("fixture-project-choices").textContent(),"/fixture/alpha|/fixture/beta");
   await page.getByRole("button",{name:"Titles & projects",exact:true}).click();
   await page.getByRole("button",{name:"Search messages",exact:true}).click();
   await page.getByText("Searching...",{exact:true}).waitFor();
   assert.equal(await rows.count(),0,"reopening identical query cannot expose initial result");
   await page.waitForFunction(()=>document.querySelector(".sidebar-content-search-results")!==null);
   // Wait until the controlled old query has actually started (not a sleep).
   await Promise.race([new Promise(resolve=>{const timer=setInterval(()=>{if(blocked.length){clearInterval(timer);resolve()}},10);setTimeout(()=>{clearInterval(timer);resolve()},4000)}),page.waitForTimeout(4100)]);
   assert.equal(blocked.length,1);
   await page.getByRole("button",{name:"Titles & projects",exact:true}).click();
   await page.getByRole("button",{name:"Search messages",exact:true}).click();
   await page.getByText("Result current",{exact:true}).waitFor();
   await blocked[0].fulfill({json:response("late")}).catch(()=>{});
   assert.equal(await page.getByText("Result late",{exact:true}).count(),0);
   await field.press("ArrowDown");await page.keyboard.press("Enter");
   assert.deepEqual(await page.evaluate(()=>window.selected),{id:"current",entry:"entry-current",block:3});
   assert.deepEqual(requests,["needle","needle","needle","needle"]);
   assert.equal(await page.getByTestId("fixture-project-choices").textContent(),"/fixture/alpha|/fixture/beta");
   assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
   console.log(`PASS: search recovery ${width}px ${theme}, three locales, explicit retry, same-query scope, stale abort, result navigation`);
  }finally{for(const route of blocked)await route.abort().catch(()=>{});await page.close();}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
