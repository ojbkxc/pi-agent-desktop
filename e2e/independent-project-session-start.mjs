// Actual start controls, canonical project inventory, and shared modal in an
// isolated synthetic fixture. No model, directory access, or real sessions.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchSessionContents } from "../lib/session-search.ts";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";
const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SidebarStartActions,ProjectSessionChoices} from "./components/SidebarStartActions";
import {ProjectPickerModal} from "./components/ProjectPickerModal";
import {ProjectPicker} from "./components/ProjectPicker";
import {SessionSearch} from "./components/SessionSearch";
import {listAvailableProjectRoots,projectRootIndex,resolveProjectSelection} from "./lib/project-group";
const catalog=[
 {id:"a",cwd:"/fixture/north/workshop",projectRoot:"/fixture/north/workshop",projectKey:"project:north",modified:"2021-02-01",workspaceKind:"project"},
 {id:"alias",cwd:"/fixture/north/workshop/",projectRoot:"/fixture/north/workshop/",projectKey:"project:north",modified:"2021-02-03",workspaceKind:"project"},
 {id:"linked",cwd:"/fixture/north/workshop-wt",projectRoot:"/fixture/north/workshop",projectKey:"project:north",modified:"2021-02-02",workspaceKind:"project"},
 {id:"b",cwd:"/fixture/south/workshop",modified:"2021-01-01",workspaceKind:"project"},
 {id:"chat",cwd:"/private/hidden-chat-root",modified:"2021-03-01",workspaceKind:"chat"},
 {id:"archived",cwd:"/fixture/archived",modified:"2021-03-01",workspaceKind:"project"}
];
function Fixture(){
 const {t,setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [mode,setMode]=useState(null),[project,setProject]=useState(null),[empty,setEmpty]=useState(false);
 const [searchOpen,setSearchOpen]=useState(false);
 const [selectedSession,setSelectedSession]=useState(null);
 const [recentCwd,setRecentCwd]=useState("/fixture/north/workshop/");
 const recentIdentity=resolveProjectSelection(recentCwd,projectRootIndex(catalog),null);
 const [windowsCwd,setWindowsCwd]=useState("C:/Workspace/Alpha");
 const windowsRows=[{cwd:"C:/Workspace/Alpha",projectRoot:"C:/Workspace/Alpha",projectKey:"c:/workspace/alpha",modified:"2021-02-01"},{cwd:"c:/workspace/alpha/",projectRoot:"c:/workspace/alpha/",projectKey:"c:/workspace/alpha",modified:"2021-02-03"},{cwd:"D:/Other/Alpha",projectRoot:"D:/Other/Alpha",projectKey:"d:/other/alpha",modified:"2021-01-01"}].map(row=>({...row,id:row.cwd,workspaceKind:"project",cwd:row.cwd.replaceAll("/",String.fromCharCode(92)),projectRoot:row.projectRoot.replaceAll("/",String.fromCharCode(92))}));
 const winRoot=resolveProjectSelection(windowsCwd.replaceAll("/",String.fromCharCode(92)),projectRootIndex(windowsRows),null).root;
 const winRoots=listAvailableProjectRoots(windowsRows,null,new Set(),new Set());
 window.setFixtureEmpty=setEmpty;
 const roots=listAvailableProjectRoots(empty?[]:catalog,"/private/hidden-chat-root",new Set(["/fixture/archived"]),new Set());
 const create=(cwd,kind)=>{window.starts.push({cwd,kind});setProject(kind==="chat"?null:{cwd,name:"Workshop"});};
 return <main style={{width:"100%",maxWidth:300,padding:8}} className="session-sidebar">
 <SidebarStartActions chatCwd="/private/hidden-chat-root" project={project} onCreate={create}
 onChooseProject={roots.length?()=>setMode("start"):undefined} onAddProject={()=>setMode("add")}/>
 <section data-testid="fixture-recent"><ProjectPicker recentProjects={roots} selectedCwd={recentCwd} selectedProject={recentIdentity.root} homeDir="" onSelectCwd={cwd=>{window.recentSelections.push(cwd);setRecentCwd(cwd)}}/></section>
 <section data-testid="fixture-windows"><ProjectPicker recentProjects={winRoots} selectedCwd={windowsCwd} selectedProject={winRoot} homeDir="" onSelectCwd={cwd=>{window.recentSelections.push(cwd);setWindowsCwd(cwd)}}/></section>
 <button data-testid="fixture-search" onClick={()=>setSearchOpen(v=>!v)}>Fixture search</button>
 <SessionSearch open={searchOpen} query="needle" selectedSessionId={selectedSession} onSelectSession={(session,entryId,blockIndex)=>{window.searchSelection={session,entryId,blockIndex};setSelectedSession(session.id)}}><span/></SessionSearch>
 <button data-testid="fixture-checkout" onClick={()=>setProject({cwd:"/fixture/north/workshop-wt",name:"Workshop branch"})}>Fixture checkout</button>
 {mode&&<ProjectPickerModal label={t(mode==="start"?"sidebar.startProjectSession":"sidebar.addProject")} contentKey={mode} onClose={()=>setMode(null)}>
  {mode==="start"?<ProjectSessionChoices roots={roots} onChoose={root=>{if(roots.includes(root)){setMode(null);create(root,"project")}}} onAdd={()=>setMode("add")}/>:<p>Fixture directory picker (no file access)</p>}
 </ProjectPickerModal>}
 </main>;
}
window.starts=[];window.recentSelections=[];
createRoot(document.querySelector("#root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
// Actual content-search projection reads only our disposable fixture files.
const transcriptDir=await mkdtemp(join(tmpdir(),"pixh-project-search-e2e-"));
const searchRows=[
 {id:"root",name:"Root conversation",cwd:"/fixture/north/workshop",projectRoot:"/fixture/north/workshop",projectKey:"project:north"},
 {id:"alias",name:"Alias conversation",cwd:"/fixture/north/workshop/",projectRoot:"/fixture/north/workshop/",projectKey:"project:north"},
 {id:"peer",name:"Peer conversation",cwd:"/fixture/south/workshop",projectRoot:"/fixture/south/workshop",projectKey:"project:south"},
].map(row=>({...row,path:join(transcriptDir,row.id+".jsonl"),workspaceKind:"project",modified:"2021-02-01",created:"2021-02-01",firstMessage:"needle",messageCount:1}));
let searchResult;
try {
 for(const row of searchRows)await writeFile(row.path,JSON.stringify({type:"message",id:"entry-"+row.id,message:{role:"user",content:[{type:"text",text:"needle fixture"}]}})+"\n");
 searchResult=await searchSessionContents(searchRows,"needle");
 assert.equal(searchResult.results.length,3);
}finally{await rm(transcriptDir,{recursive:true,force:true});}
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url?.startsWith("/api/sessions/search?")){res.setHeader("Content-Type","application/json");return res.end(JSON.stringify(searchResult));}
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const widths=[1280,390,320],themes=["light","dark"];
const wf=process.env.PROJECT_START_WIDTH,tf=process.env.PROJECT_START_THEME;
assert.ok(!wf||widths.includes(Number(wf)),"invalid project start width");
assert.ok(!tf||themes.includes(tf),"invalid project start theme");
const labels={
 en:{start:"New project session",choose:"Choose project for new session",cancel:"Cancel",add:"Add project",chat:"New chat"},
 "zh-CN":{start:"新建项目会话",choose:"选择新会话的项目",cancel:"取消",add:"添加项目",chat:"新建对话"},
 "zh-TW":{start:"新增專案會話",choose:"選擇新會話的專案",cancel:"取消",add:"新增專案",chat:"新增對話"},
};
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of widths.filter(w=>!wf||w===Number(wf)))for(const theme of themes.filter(t=>!tf||t===tf)){
  const page=await browser.newPage({viewport:{width,height:680},hasTouch:width<=390,colorScheme:theme,reducedMotion:"reduce"});
  const errors=[],writes=[];
  await pinLocale(page,"en");page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{const r=route.request();if(!r.url().startsWith(base))return route.abort();if(r.method()!=="GET"){writes.push(r.url());return route.abort()}return route.continue()});
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},theme);
   for(const [locale,copy] of Object.entries(labels)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    const start=page.getByRole("button",{name:copy.start,exact:true});
    await start.waitFor();await start.focus();await page.keyboard.press("Enter");
    const dialog=page.getByRole("dialog",{name:copy.start});
    await dialog.waitFor();
    const filter=dialog.getByRole("searchbox");
    await page.waitForFunction(()=>document.activeElement?.hasAttribute("data-autofocus"));
    await page.keyboard.press("Tab");assert.equal(await filter.evaluate(e=>e===document.activeElement),true);
    const choices=dialog.locator(".project-session-choice");assert.equal(await choices.count(),2);
    const box=await dialog.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1);
    if(width<=390){assert.ok((await start.boundingBox()).height>=44);assert.ok((await choices.first().boundingBox()).height>=44);}
    assert.ok(!(await dialog.textContent()).includes("hidden-chat-root"));
    assert.ok(!(await dialog.textContent()).includes("/fixture/archived"));
    await filter.fill("south");assert.equal(await choices.count(),1);
    assert.equal(await choices.first().getAttribute("title"),"/fixture/south/workshop");
    await filter.press("Escape");assert.equal(await filter.inputValue(),"");
    await filter.press("Escape");await dialog.waitFor({state:"detached"});
    assert.equal(await start.evaluate(e=>e===document.activeElement),true,"cancel returns to exact opener");
    assert.deepEqual(await page.evaluate(()=>window.starts),[]);
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   const recent=page.getByTestId("fixture-recent");
   const recentTrigger=recent.locator(":scope > div > button");
   assert.equal(await recentTrigger.textContent(),"north/workshop","block picker must distinguish same-basename projects");
   await recentTrigger.click();
   const recentRows=recent.locator(".project-picker-option[title]");
   await recentRows.first().waitFor();
   assert.equal(await recentRows.count(),2,"canonical alias and worktree do not duplicate recent choices");
   assert.equal(await recent.locator('.project-picker-option[aria-current="true"]').getAttribute("title"),"/fixture/north/workshop");
   await recent.locator('.project-picker-option[title="/fixture/south/workshop"]').click();
   assert.deepEqual(await page.evaluate(()=>window.recentSelections),["/fixture/south/workshop"]);
   const windows=page.getByTestId("fixture-windows"),winTrigger=windows.locator(":scope > div > button");
   const windowsRoot="C:"+String.fromCharCode(92)+"Workspace"+String.fromCharCode(92)+"Alpha";
   assert.equal(await winTrigger.getAttribute("title"),windowsRoot);
   assert.equal(await winTrigger.textContent(),"Workspace/Alpha","Windows label must be a readable disambiguated suffix, not the entire filesystem path");
   await winTrigger.click();
   const winChoices=windows.locator(".project-picker-option[title]");
   await winChoices.first().waitFor();
   assert.equal(await winChoices.count(),2);
   assert.equal(await windows.locator('.project-picker-option[aria-current="true"]').getAttribute("title"),windowsRoot);
   const other=winChoices.filter({hasText:"Other"});
   await other.click();
   assert.deepEqual(await page.evaluate(()=>window.recentSelections),["/fixture/south/workshop","D:"+String.fromCharCode(92)+"Other"+String.fromCharCode(92)+"Alpha"]);
   await page.getByTestId("fixture-search").click();
   const aliasHit=page.getByRole("button",{name:/Alias conversation/});
   await aliasHit.waitFor();
   assert.equal(await aliasHit.locator(".sidebar-content-search-location").textContent(),"north/workshop");
   assert.equal(await aliasHit.locator(".sidebar-content-search-location").getAttribute("title"),"/fixture/north/workshop/");
   assert.equal(await page.getByRole("button",{name:/Root conversation/}).locator(".sidebar-content-search-location").textContent(),"north/workshop");
   assert.equal(await page.getByRole("button",{name:/Peer conversation/}).locator(".sidebar-content-search-location").textContent(),"south/workshop");
   await aliasHit.click();
   const selected=await page.evaluate(()=>window.searchSelection);
   assert.equal(selected.session.cwd,"/fixture/north/workshop/");
   assert.equal(selected.session.projectRoot,"/fixture/north/workshop");
   assert.equal(selected.session.projectKey,"project:north");
   assert.equal(selected.session.path,searchRows.find(row=>row.id==="alias").path);
   assert.equal(selected.entryId,"entry-alias");assert.equal(selected.blockIndex,0);
   await page.getByTestId("fixture-search").click();
   const start=page.getByRole("button",{name:labels.en.start,exact:true});
   await start.click();
   let dialog=page.getByRole("dialog",{name:labels.en.start});
   let south=dialog.locator(".project-session-choice[title='/fixture/south/workshop']");
   await south.focus();await page.keyboard.press("Enter");await dialog.waitFor({state:"detached"});
   assert.deepEqual(await page.evaluate(()=>window.starts),[{cwd:"/fixture/south/workshop",kind:"project"}]);
   await page.getByTestId("fixture-checkout").click();
   const direct=page.getByRole("button",{name:"New session in Workshop branch",exact:true});
   await direct.click();
   assert.deepEqual((await page.evaluate(()=>window.starts)).at(-1),{cwd:"/fixture/north/workshop-wt",kind:"project"});
   const choose=page.getByRole("button",{name:labels.en.choose,exact:true});
   await choose.click();
   dialog=page.getByRole("dialog",{name:labels.en.start});
   await dialog.getByRole("button",{name:labels.en.add,exact:true}).click();
   const addDialog=page.getByRole("dialog",{name:labels.en.add});
   await addDialog.waitFor();await page.waitForFunction(()=>document.activeElement?.hasAttribute("data-autofocus"));
   await page.keyboard.press("Escape");await addDialog.waitFor({state:"detached"});
   await page.getByRole("button",{name:labels.en.chat,exact:true}).click();
   await page.evaluate(()=>window.setFixtureEmpty(true));
   await page.getByRole("button",{name:labels.en.add,exact:true}).waitFor();
   assert.deepEqual((await page.evaluate(()=>window.starts)).at(-1),{cwd:"/private/hidden-chat-root",kind:"chat"});
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS: project session start ${width}px ${theme} (three locales, canonical labels/recent/search selection and original paths, explicit root/checkout/chat scopes, keyboard focus, no writes)`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
