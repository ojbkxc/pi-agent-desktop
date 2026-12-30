// Render the actual SessionSidebar controller and all existing section/action
// components against synthetic read-only HTTP fixtures. No Pi/model/session IO.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider} from "./hooks/useI18n";
import {SessionSidebar} from "./components/SessionSidebar";
function Fixture(){
  const [selected,setSelected]=useState("fixture-project");
  const [refresh,setRefresh]=useState(0);
  window.__refresh=()=>setRefresh(v=>v+1);
  return <I18nProvider><aside className="app-sidebar" style={{width:innerWidth<=640?"100%":280,height:"100dvh",display:"flex",flexDirection:"column",minWidth:0}}>
    <SessionSidebar selectedSessionId={selected} selectedCwd="/fixture/project/worktree" refreshKey={refresh} skipInitialProjectSelection
      onSelectSession={(session,restore,entry,block)=>{window.__selected={id:session.id,entry,block};setSelected(session.id);}}
      onNewSession={(id,cwd,kind)=>{window.__created={cwd,kind};}} onOpenTeams={()=>{window.__teams=true;}}
      onOpenTasks={()=>{}} onOpenScheduled={()=>{}} onOpenArtifacts={()=>{}} onOpenAutofix={()=>{}} onOpenCampaigns={()=>{}} onOpenMarket={()=>{}}
      headerControls={<button type="button" className="sidebar-chrome-button">×</button>}
    />
  </aside></I18nProvider>
}
createRoot(document.querySelector("#root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",
  format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8"))))
  .map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const session=(id,name,kind,cwd)=>({id,name,cwd,workspaceKind:kind,path:"/fixture/"+id+".jsonl",
  projectRoot:kind==="project"?"/fixture/project":cwd,projectKey:kind==="project"?"/fixture/project":cwd,
  firstMessage:name,created:"2026-01-01T00:00:00Z",modified:"2026-12-20T00:00:00Z",messageCount:2});
const chat=session("fixture-chat","Fixture chat","chat","/fixture/chat");
const project={...session("fixture-project","Fixture project task","project","/fixture/project/worktree"),branch:"feature",isWorktree:true};
const resident=session("fixture-resident","Fixture resident","chat","/fixture/chat");
const sessions=[chat,project,resident];
const writes=[];
const streams=new Set();
const json=(res,value)=>{res.setHeader("Content-Type","application/json");res.end(JSON.stringify(value));};
const server=createServer((req,res)=>{
  if(req.method!=="GET"){writes.push(req.url);res.statusCode=403;return res.end();}
  const path=new URL(req.url,"http://localhost").pathname;
  switch(path){
    case "/bundle.js":res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);
    case "/style.css":res.setHeader("Content-Type","text/css");return res.end(css);
    case "/api/sessions":return json(res,{sessions,sessionListVersion:1,runningSessionIds:[project.id],awaitingInputSessionIds:[project.id],chatWorkspaceCwd:chat.cwd});
    case "/api/sessions/ui-state":return json(res,{state:{version:1,revision:1,sessions:{},projects:{},projectOrder:["/fixture/project"]}});
    case "/api/sessions/search":return json(res,{results:[{session:chat,entryId:"fixture-entry",blockIndex:2,before:"",match:"Fixture",after:" result"}],truncated:false});
    case "/api/agent/running/events":
      res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});
      res.write("data: "+JSON.stringify({type:"running",runningSessionIds:[project.id],awaitingInputSessionIds:[project.id],sessionListVersion:1,sessionUiStateRevision:1})+"\n\n");
      streams.add(res);res.on("close",()=>streams.delete(res));return;
    case "/api/pinned-sessions":return json(res,{sessions:[{sessionId:resident.id,role:"worker"}]});
    case "/api/teams":return json(res,{teams:[{memberSessionIds:[project.id]}]});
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
    let failList=true, listReads=0;
    await page.route(url=>new URL(url).pathname==="/api/sessions",async route=>{
      listReads++;
      if(failList) return route.fulfill({status:503,contentType:"application/json",body:'{"error":"fixture unavailable"}'});
      return route.continue();
    });
    try{
      await page.goto(base);
      await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
      const listStatus=page.locator("[data-sidebar-list-status]");
      const retry=page.locator("[data-sidebar-list-retry]");
      await listStatus.locator('[data-list-state="failed"]').waitFor({timeout:5000});
      assert.match(await listStatus.innerText(),/Could not load conversations/);
      assert.equal(await page.locator(".sidebar-chats-empty").count(),0);
      assert.equal(await page.locator(".sidebar-empty-action").count(),0);
      assert.ok((await retry.boundingBox()).height>=44);
      const field=page.getByRole("searchbox");
      failList=false;
      await retry.focus();await page.keyboard.press("Enter");
      await listStatus.waitFor({state:"hidden"});
      assert.equal(await field.evaluate(e=>e===document.activeElement),true);
      await page.locator(".sidebar-needs-you-list .session-item").waitFor();
      await page.locator(".sidebar-resident-list .session-item").waitFor();
      await page.locator(".sidebar-chats-list .session-item").first().waitFor();
      await page.locator(".sidebar-project-tree-group .session-item").first().waitFor();
      await page.screenshot({path:`test-results/sidebar-navigation-frame/${width}-${theme}.png`});
      assert.ok(await page.locator(".sidebar-project-tree-group").count()>=1);
      await page.locator(".sidebar-start-project").click();
      assert.deepEqual(await page.evaluate(()=>window.__created),{cwd:project.cwd,kind:"project"});
      await page.locator(".sidebar-start-chat").click();
      assert.deepEqual(await page.evaluate(()=>window.__created),{cwd:chat.cwd,kind:"chat"});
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
