// Render the actual SessionSidebar controller and all existing section/action
// components against synthetic read-only HTTP fixtures. No Pi/model/session IO.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider,useI18n} from "./hooks/useI18n";
import {SessionSidebar} from "./components/SessionSidebar";
import {registerAbortHandler,useGlobalKeyboardShortcuts} from "./hooks/useKeyboardShortcuts";
function Fixture(){
  // Actual global Esc routing with a synthetic counter, never a running model.
  useGlobalKeyboardShortcuts({});
  useEffect(()=>{
    window.__abortCount=0;
    registerAbortHandler(()=>{window.__abortCount++;});
    return ()=>registerAbortHandler(null);
  },[]);
  const [selected,setSelected]=useState("fixture-project");
  const [refresh,setRefresh]=useState(0);
  const [sidebarMount,setSidebarMount]=useState(0);
  window.__refresh=()=>setRefresh(v=>v+1);
  window.__remountSidebar=()=>setSidebarMount(v=>v+1);
  const {setLocale}=useI18n();window.__setLocale=setLocale;
  return <aside className="app-sidebar" style={{width:innerWidth<=640?"100%":280,height:"100dvh",display:"flex",flexDirection:"column",minWidth:0}}>
    <SessionSidebar key={sidebarMount} selectedSessionId={selected} selectedCwd="/fixture/project/worktree" refreshKey={refresh} skipInitialProjectSelection
      onSelectSession={(session,restore,entry,block)=>{window.__selected={id:session.id,entry,block};setSelected(session.id);}}
      onNewSession={(id,cwd,kind)=>{window.__created={cwd,kind};}} onOpenTeams={()=>{window.__teams=true;}}
      onOpenTasks={()=>{}} onOpenScheduled={()=>{}} onOpenArtifacts={()=>{}} onOpenAutofix={()=>{}} onOpenCampaigns={()=>{}} onOpenMarket={()=>{}}
      headerControls={<button type="button" className="sidebar-chrome-button">×</button>}
    />
  </aside>
}
createRoot(document.querySelector("#root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",
  format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8"))))
  .map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const session=(id,name,kind,cwd)=>({id,name,cwd,workspaceKind:kind,path:"/fixture/"+id+".jsonl",
  projectRoot:kind==="project"?"/fixture/project":cwd,projectKey:kind==="project"?"/fixture/project":cwd,
  firstMessage:name,created:"2026-01-01T00:00:00Z",modified:"2026-12-20T00:00:00Z",messageCount:2});
const chat=session("fixture-chat","Fixture chat","chat","/fixture/chat");
const project={...session("fixture-project","Fixture project task","project","/fixture/project/worktree"),branch:"feature",worktreeBranch:"feature",isWorktree:true};
const resident=session("fixture-resident","Fixture resident","chat","/fixture/chat");
const worker={...session("fixture-worker","Private worker-only title","project",project.cwd),relation:{kind:"subagent",parentSessionId:project.id}};
const other={...session("fixture-other","Review invoices","project","/other/project/worktree"),projectRoot:"/other/project",projectKey:"/other/project",worktreeBranch:"release"};
const archived=session("fixture-archive","Archived conversation fixture","chat",chat.cwd);
const sessions=[chat,project,resident,worker,other,archived];
const writes=[];
const streams=new Set();
const json=(res,value)=>{res.setHeader("Content-Type","application/json");res.end(JSON.stringify(value));};
const server=createServer((req,res)=>{
  if(req.method!=="GET"){writes.push(req.url);res.statusCode=403;return res.end();}
  const path=new URL(req.url,"http://localhost").pathname;
  switch(path){
    case "/bundle.js":res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);
    case "/style.css":res.setHeader("Content-Type","text/css");return res.end(css);
    case "/api/sessions":return json(res,{sessions,sessionListVersion:1,runningSessionIds:[project.id,worker.id],awaitingInputSessionIds:[project.id],chatWorkspaceCwd:chat.cwd});
    case "/api/sessions/ui-state":return json(res,{state:{version:1,revision:1,sessions:{[archived.id]:{archivedAt:1735689600000}},projects:{},projectOrder:["/fixture/project"]}});
    case "/api/sessions/search":return json(res,{results:[{session:chat,entryId:"fixture-entry",blockIndex:2,before:"",match:"Fixture",after:" result"}],truncated:false});
    case "/api/agent/running/events":
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
      res.write("data: "+JSON.stringify({type:"running",runningSessionIds:[project.id,worker.id],awaitingInputSessionIds:[project.id],sessionListVersion:1,sessionUiStateRevision:1})+"\n\n");
      streams.add(res);res.on("close",()=>streams.delete(res));return;
    case "/api/pinned-sessions":return json(res,{sessions:[{sessionId:resident.id,role:"worker"}]});
    case "/api/teams":return json(res,{teams:[{memberSessionIds:[worker.id]}]});
    case "/api/home":return json(res,{home:"/fixture"});
    case "/api/worktrees":return json(res,{projectRoot:"/fixture/project",projectKey:"/fixture/project",isGit:true,isTopLevel:true,currentWorktreePath:project.cwd,worktrees:[]});
    case "/api/open-in-explorer":return json(res,{supported:false,reason:null,platform:"linux"});
    case "/":return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
    default:res.statusCode=404;return json(res,{error:"fixture only"});
  }
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  await mkdir("test-results/sidebar-navigation-frame",{recursive:true});
  const widths=process.env.SIDEBAR_FRAME_WIDTH?[Number(process.env.SIDEBAR_FRAME_WIDTH)]:[1280,390,320];
  const themes=process.env.SIDEBAR_FRAME_THEME?[process.env.SIDEBAR_FRAME_THEME]:["light","dark"];
  assert.ok(widths.every(w=>[1280,390,320].includes(w))&&themes.every(t=>["light","dark"].includes(t)),"invalid fixture viewport/theme");
  for(const width of widths)for(const theme of themes){
    const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=390,reducedMotion:"reduce"});
    const errors=[];
    page.on("pageerror",e=>errors.push(e.message));
    await pinLocale(page,"en");
    await page.route("**/*",route=>route.request().url().startsWith(base)?route.continue():route.abort());
    let failList=true, listReads=0, forcedReads=0, forcedFailures=0, forcedSuccesses=0;
    await page.route(url=>new URL(url).pathname==="/api/sessions",async route=>{
      listReads++;
      const force=new URL(route.request().url()).searchParams.has("force");
      if(force) forcedReads++;
      if(failList){
        await route.fulfill({status:503,contentType:"application/json",body:'{"error":"fixture unavailable"}'});
        if(force) forcedFailures++;
        return;
      }
      if(force) forcedSuccesses++;
      return route.continue();
    });
    try{
      await page.goto(base);
      await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
      const listStatus=page.locator("[data-sidebar-list-status]");
      const projectTree=page.getByRole("tree", {name:"Chats / Projects",exact:true});
      const retry=page.locator("[data-sidebar-list-retry]");
      await listStatus.locator('[data-list-state="failed"]').waitFor({timeout:5000});
      assert.match(await listStatus.innerText(),/Could not load conversations/);
      assert.equal(await projectTree.getAttribute("aria-busy"),"true","failed initial list cannot be reported ready");
      assert.equal(await page.locator(".sidebar-chats-empty").count(),0);
      assert.equal(await page.locator(".sidebar-empty-action").count(),0);
      assert.ok((await retry.boundingBox()).height>=44);
      const field=page.getByRole("searchbox");
      // The controller schedules one initial detail hydrate. Let that actual
      // forced read fail as well, then permit only the keyboard retry to
      // recover. Otherwise a slow browser can auto-recover before focus.
      const deadline=Date.now()+10000;
      while(forcedFailures===0&&Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,20));
      assert.ok(forcedFailures>0,"initial detailed hydrate must have finished failing before explicit retry");
      await retry.focus();
      assert.equal(await retry.evaluate(el=>document.activeElement===el),true);
      const beforeExplicitRetry=forcedReads;
      assert.equal(forcedSuccesses,0);
      failList=false;await page.keyboard.press("Enter");
      await listStatus.waitFor({state:"hidden"});
      assert.equal(forcedReads,beforeExplicitRetry+1,"exactly one forced keyboard retry recovered the catalog");
      assert.equal(forcedSuccesses,1,"background non-forced session refreshes cannot stand in for the explicit retry");
      assert.equal(await field.evaluate(e=>e===document.activeElement),true);
      await page.locator(".sidebar-needs-you-list .session-item").waitFor();
      await page.locator(".sidebar-resident-list .session-item").waitFor();
      await page.locator(".sidebar-chats-list .session-item").first().waitFor();
      await page.locator(".sidebar-project-tree-group .session-item").first().waitFor();
      await page.waitForFunction(()=>document.querySelector(".sidebar-project-tree")?.getAttribute("aria-busy")==="false");
      // Use the actual loaded sidebar at a short viewport, not a synthetic
      // scroll event: demonstrate the DOM scrollport really overflows and
      // the real 800ms scrollbar timer hides its thumb without hiding rows.
      await page.setViewportSize({width,height:400});
      await page.waitForFunction(()=>{
        const el=document.querySelector(".sidebar-project-tree");
        return el && el.scrollHeight>el.clientHeight && !el.classList.contains("is-scrolling");
      },undefined,{timeout:5000});
      const hiddenColor=await projectTree.evaluate(el=>getComputedStyle(el).scrollbarColor);
      assert.match(hiddenColor,/rgba\(0, 0, 0, 0\) rgba\(0, 0, 0, 0\)/);
      await projectTree.evaluate(el=>el.scrollTo({top:Math.min(120,el.scrollHeight-el.clientHeight),behavior:"instant"}));
      await page.waitForFunction(()=>{
        const el=document.querySelector(".sidebar-project-tree");
        return el?.scrollTop>0 && el.classList.contains("is-scrolling");
      });
      const visibleColor=await projectTree.evaluate(el=>getComputedStyle(el).scrollbarColor);
      assert.notEqual(visibleColor,hiddenColor,"active scrolling must reveal the actual scrollbar thumb");
      await page.waitForFunction(()=>!document.querySelector(".sidebar-project-tree")?.classList.contains("is-scrolling"),undefined,{timeout:3000});
      assert.equal(await projectTree.evaluate(el=>getComputedStyle(el).scrollbarColor),hiddenColor,"scrollbar thumb returns to transparent after real inactivity");
      assert.ok(await projectTree.evaluate(el=>el.scrollTop>0),"hide does not reset the user's scroll");
      assert.equal(await field.evaluate(el=>document.activeElement===el),true,"scrolling and timer keep keyboard focus");
      await projectTree.evaluate(el=>el.scrollTo({top:0,behavior:"instant"}));
      await page.setViewportSize({width,height:800});
      await page.screenshot({path:`test-results/sidebar-navigation-frame/${width}-${theme}.png`});
      // A preference write denied by private mode/quota cannot make the
      // read-only section heading unusable. Deny only these fixture keys,
      // leave the rest of the synthetic browser state undisturbed.
      await page.evaluate(()=>{
        const keys=new Set(["pi-web:collapsed-needs-you","pi-web:collapsed-resident","pi-web:collapsed-chats"]);
        const set=Storage.prototype.setItem,remove=Storage.prototype.removeItem;
        Storage.prototype.setItem=function(key,value){if(keys.has(key))throw new DOMException("fixture quota","QuotaExceededError");return set.call(this,key,value);};
        Storage.prototype.removeItem=function(key){if(keys.has(key))throw new DOMException("fixture quota","QuotaExceededError");return remove.call(this,key);};
        window.__restoreFoldStorage=()=>{Storage.prototype.setItem=set;Storage.prototype.removeItem=remove;};
      });
      const sections=[
        [".sidebar-needs-you-header .sidebar-chats-title",".sidebar-needs-you-list"],
        [".sidebar-resident-header .sidebar-chats-title",".sidebar-resident-list"],
        [".sidebar-chats-header .sidebar-chats-title",".sidebar-chats-list"],
      ];
      for(const [headingSelector,rowsSelector] of sections){
        const heading=page.locator(headingSelector),rows=page.locator(rowsSelector);
        assert.equal(await heading.getAttribute("aria-expanded"),"true");
        await heading.press("ArrowLeft");
        assert.equal(await heading.getAttribute("aria-expanded"),"false",`blocked preference write must not prevent keyboard fold: ${headingSelector}`);
        assert.equal(await rows.count(),0);
        for(const [otherHeading] of sections.filter(([other])=>other!==headingSelector)){
          assert.equal(await page.locator(otherHeading).getAttribute("aria-expanded"),"true","other sections remain independent");
        }
        assert.equal(await heading.evaluate(el=>document.activeElement===el),true);
        await heading.press("ArrowRight");
        assert.equal(await heading.getAttribute("aria-expanded"),"true");
        await rows.waitFor();
        await heading.click();
        assert.equal(await heading.getAttribute("aria-expanded"),"false",`pointer fold must remain responsive: ${headingSelector}`);
        await heading.click();
        assert.equal(await heading.getAttribute("aria-expanded"),"true");
        await rows.waitFor();
      }
      // A component remount in this page must retain the denied-storage
      // choices, but a fresh page is not promised persistence.
      for(const [headingSelector] of sections)await page.locator(headingSelector).press("ArrowLeft");
      await page.evaluate(()=>window.__remountSidebar());
      for(const [headingSelector,rowsSelector] of sections){
        const heading=page.locator(headingSelector);
        await heading.waitFor();
        assert.equal(await heading.getAttribute("aria-expanded"),"false","page-local fold survives actual Sidebar remount");
        assert.equal(await page.locator(rowsSelector).count(),0);
        await heading.press("ArrowRight");
        await page.locator(rowsSelector).waitFor();
      }
      await page.evaluate(()=>window.__restoreFoldStorage());
      for(const [[headingSelector,rowsSelector],key] of sections.map((section,i)=>[section,["pi-web:collapsed-needs-you","pi-web:collapsed-resident","pi-web:collapsed-chats"][i]])){
        const heading=page.locator(headingSelector);
        await heading.click();
        assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),"1","ordinary preference persistence still works");
        await heading.click();
        assert.equal(await page.evaluate(key=>localStorage.getItem(key),key),null);
        await page.locator(rowsSelector).waitFor();
      }
      assert.ok(await page.locator(".sidebar-project-tree-group").count()>=1);
      await page.locator(".sidebar-start-project").click();
      assert.deepEqual(await page.evaluate(()=>window.__created),{cwd:project.cwd,kind:"project"});
      await page.locator(".sidebar-start-chat").click();
      assert.deepEqual(await page.evaluate(()=>window.__created),{cwd:chat.cwd,kind:"chat"});
      const mainProject=page.locator(".sidebar-project-tree-group").filter({has:page.locator(".session-item-title",{hasText:"Fixture project task"})});
      const mainRow=mainProject.locator(".session-item").filter({has:page.locator(".session-item-title",{hasText:"Fixture project task"})});
      await mainRow.locator(".session-item-team-dot").waitFor();
      assert.match(await mainProject.locator(".sidebar-project-tree-name").innerText(),/fixture\/project/);
      assert.equal(await page.locator(".session-item-title",{hasText:"Archived conversation fixture"}).count(),0);
      await mainRow.focus();
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(()=>window.__abortCount),1,"ordinary unhandled Escape retains existing global shortcut");
      await page.evaluate(()=>{window.__abortCount=0;});
      await field.fill("Fixture project task");
      assert.equal(await mainRow.locator(".session-item-team-dot").count(),1,"title filtering must preserve the running team member aggregate");
      assert.match(await mainProject.locator(".sidebar-project-tree-name").innerText(),/fixture\/project/,"project identity must remain disambiguated while searching");
      assert.equal(await page.locator(".session-item-title",{hasText:"Private worker-only title"}).count(),0);
      await field.fill("Private worker-only title");
      assert.equal(await page.locator(".session-item-title",{hasText:"Private worker-only title"}).count(),0,"hidden worker never becomes a standalone search hit");
      await field.fill(chat.cwd);
      assert.equal(await page.locator(".sidebar-chats-list .session-item").count(),0,"the private chat workspace path is not a searchable field");
      await field.fill("/other/project release invoices");
      const otherRow=page.locator(".sidebar-project-tree-group .session-item").filter({has:page.locator(".session-item-title",{hasText:"Review invoices"})});
      await otherRow.waitFor();
      assert.equal(await page.locator(".sidebar-project-tree-group").count(),1);
      assert.equal(await page.locator(".sidebar-project-tree-name").innerText(),"other/project");
      await field.press("ArrowDown");
      assert.equal(await otherRow.evaluate(el=>el===document.activeElement),true);
      // Esc from a local search result is a local return to the query. It
      // must not reach the same global stop handler as an ordinary Esc.
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(()=>window.__abortCount),0,"Esc from local search must not activate global agent stop");
      assert.equal(await field.evaluate(el=>document.activeElement===el),true);
      assert.equal(await field.inputValue(),"/other/project release invoices");
      await field.press("Escape");
      assert.equal(await field.inputValue(),"");
      assert.equal(await page.evaluate(()=>window.__abortCount),0);
      await field.fill("/other/project release invoices");
      await field.press("ArrowDown");
      assert.equal(await otherRow.evaluate(el=>el===document.activeElement),true);
      await page.keyboard.press("Enter");
      assert.deepEqual(await page.evaluate(()=>window.__selected),{id:other.id,entry:undefined,block:undefined});
      await field.fill("Archived conversation fixture");
      await page.locator(".session-item-title",{hasText:"Archived conversation fixture"}).waitFor();
      await field.press("Escape");
      assert.equal(await page.locator(".session-item-title",{hasText:"Archived conversation fixture"}).count(),0,"search never mutates archived visibility");
      for(const [locale,label,mode] of [["en","Search conversations or projects…","Titles & projects"],["zh-CN","搜索会话或项目…","标题与项目"],["zh-TW","搜尋對話或專案…","標題與專案"]]){
        await page.evaluate(locale=>window.__setLocale(locale),locale);
        await page.waitForFunction(label=>document.querySelector(".sidebar-search-input")?.getAttribute("aria-label")===label,label);
        await field.fill("/other/project");
        assert.equal(await page.locator(".sidebar-search-titles").innerText(),mode);
        await otherRow.waitFor();
      }
      await page.evaluate(()=>window.__setLocale("en"));
      await field.press("Escape");

      // A refresh with already loaded rows must not silently fail. Fold the
      // project section and search by title: recovery is still visible.
      await page.locator(".sidebar-chats-list .session-item").first().waitFor();
      const projectsHeading=page.locator(".sidebar-project-tree-header .sidebar-chats-title").filter({hasText:"Projects"});
      await projectsHeading.press("ArrowLeft");
      assert.equal(await projectsHeading.getAttribute("aria-expanded"),"false");
      failList=true;
      const beforeRefresh=listReads;
      await page.evaluate(()=>window.__refresh());
      await listStatus.locator('[data-list-state="stale"]').waitFor();
      assert.ok(listReads>beforeRefresh);
      assert.match(await listStatus.innerText(),/last loaded/);
      assert.ok(await page.locator(".sidebar-chats-list .session-item").count()>0);
      await field.fill("nothing-matches-fixture");
      assert.equal(await page.locator(".sidebar-chats-empty").count(),0);
      assert.equal(await page.locator(".sidebar-empty-action").count(),0);
      assert.equal(await retry.isVisible(),true);
      failList=false;
      await retry.click();
      await listStatus.waitFor({state:"hidden"});
      assert.equal(await field.inputValue(),"nothing-matches-fixture");
      await page.locator(".sidebar-chats-empty").waitFor();
      await field.fill("Fixture");
      await field.press("Enter");
      const result=page.locator("[data-sidebar-search-result]");
      await result.waitFor();
      await field.press("ArrowDown");
      await page.keyboard.press("Enter");
      assert.deepEqual(await page.evaluate(()=>window.__selected),{id:chat.id,entry:"fixture-entry",block:2});
      await page.screenshot({path:`test-results/sidebar-navigation-frame/${width}-${theme}-messages.png`});
      await page.keyboard.press("Escape");
      assert.equal(await page.evaluate(()=>window.__abortCount),0,"content search keeps its existing local escape");
      assert.equal(await field.evaluate(el=>document.activeElement===el),true);
      await field.press("Escape");
      await page.getByRole("button",{name:"Clear search",exact:true}).click();
      await page.locator(".sidebar-workspace-toggle").click();
      await page.getByRole("button",{name:"Agent Teams",exact:true}).click();
      assert.equal(await page.evaluate(()=>window.__teams),true);
      assert.deepEqual(errors,[]);
      assert.deepEqual(writes,[]);
      console.log(`PASS: actual SessionSidebar ${width}px ${theme}; project checkout, live decision, resident, chat, search jump, teams dock`);
    }finally{await page.close();}
  }
}finally{
  await browser?.close();
  for(const stream of streams)stream.end();
  await new Promise(resolve=>server.close(resolve));
}
