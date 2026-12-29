// The real conversation strip, scoped polling hook, mounted ChatInput and
// return-focus hook in an isolated browser. Model calls are never sent.
// The workbench overlay is a fixture; actual AppShell wiring is covered by
// AppShell.agent-teams-wiring.test.mjs.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { pinLocale } from "./helpers/locale.mjs";

const source = `
import React,{useEffect,useRef,useState} from "react";
import {createRoot} from "react-dom/client";
import {AgentTeamStrip} from "./components/AgentTeams/AgentTeamStrip";
import {ChatInput} from "./components/ChatInput";
import {I18nProvider} from "./hooks/useI18n";
import {useActiveTeamStrip} from "./hooks/useActiveTeamStrip";
import {useTeamWorkbenchReturnFocus} from "./hooks/useTeamWorkbenchReturnFocus";
function Fixture(){
 const [session,setSession]=useState("one");
 const [refresh,setRefresh]=useState(0);
 const [team,setTeam]=useState(null);
 const closeRef=useRef(null);
 const state=useActiveTeamStrip(session,refresh);
 const {rememberTeamOpener,requestTeamReturnFocus}=useTeamWorkbenchReturnFocus(session,team!==null);
 window.refreshTeam=()=>setRefresh(x=>x+1);
 window.switchSession=s=>{setTeam(null);setSession(s)};
 useEffect(()=>{if(team)closeRef.current?.focus()},[team]);
 return <I18nProvider><main style={{height:"100dvh",display:"flex",flexDirection:"column",minWidth:0,overflow:"hidden"}}>
 <section inert={team!==null} aria-hidden={team!==null||undefined} style={{minHeight:0,flex:1,display:"flex",flexDirection:"column"}}>
 <div style={{padding:"0 16px"}}>
 {(state.phase!=="none"||state.error)&&<AgentTeamStrip snapshot={state.snapshot} phase={state.phase} progress={state.progress} error={state.error} compact={innerWidth<=640}
 onOpen={trigger=>{rememberTeamOpener(trigger);setTeam(state.snapshot.team.id);window.__opened.push(state.snapshot.team.id)}}/>}
 </div>
 <div style={{flex:1}}>Existing conversation · {session}</div>
 <ChatInput draftKey={session} chatOnly isStreaming={true} onAbort={()=>window.__abort++}
 onSend={()=>window.__send++} onSteer={()=>window.__send++} onFollowUp={()=>window.__send++}
 thinkingLevel="high" onThinkingLevelChange={()=>{}} onToolPresetChange={()=>{}} toolPreset="configured"
 model={{provider:"fixture",modelId:"fixture"}} modelList={[{id:"fixture",name:"Fixture model",provider:"fixture"}]}/>
 </section>
 {team!==null&&<section style={{position:"absolute",inset:0,background:"var(--bg-panel)",color:"var(--text)"}} aria-label="Fixture team workbench">
 <button ref={closeRef} onClick={()=>{requestTeamReturnFocus();setTeam(null)}}>Back to conversation</button>
 <div>Team ID: {team}</div></section>}
 </main></I18nProvider>
}
window.__opened=[];window.__abort=0;window.__send=0;
createRoot(document.getElementById("root")).render(<Fixture/>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const member=(id)=>({id,name:`Member ${id}`,color:"blue",status:"idle"});
const ticket=(id,status,dependencies=[])=>({id,subject:`Ticket ${id}`,status,dependencies,source:"runtime",runtimeDependencies:dependencies,assignments:[],ownerId:null});
const snapshot={team:{id:"alpha",name:"Alpha team: migration and long-running review",status:"running",incarnationId:"alpha-1"},members:Array.from({length:6},(_,i)=>member(i)),tickets:[ticket("1","ended"),ticket("2","open"),ticket("3","open",["2"])]};
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url!=="/"){res.statusCode=404;res.setHeader("Content-Type","application/json");return res.end("{}");}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base=`http://127.0.0.1:${server.address().port}`;
const out="test-results/independent-team-context";
await mkdir(out,{recursive:true});
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 for(const width of [1280,390]) for(const colorScheme of ["light","dark"]){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width===390,colorScheme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[];
  let fail=false;
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",route=>{
   const request=route.request(),url=request.url();
   if(!url.startsWith(base))return route.abort();
   if(request.method()!=="GET"){writes.push(url);return route.abort();}
   if(url.endsWith("/api/teams/session/one/workbench"))return route.fulfill({status:fail?503:200,json:fail?{}:snapshot});
   if(url.endsWith("/api/teams/session/two/workbench"))return route.fulfill({status:503,json:{}});
   return route.continue();
  });
  try{
   await page.goto(base);
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;document.documentElement.classList.toggle("dark",theme==="dark")},colorScheme);
   const strip=page.getByRole("button",{name:/Open team workbench.*Alpha team/});
   await strip.waitFor();
   assert.ok(await strip.locator(".agent-team-strip-name").isVisible());
   assert.ok(await strip.locator(".agent-team-strip-phase-label").isVisible());
   assert.equal(await strip.locator(".agent-team-strip-progress").textContent(),"1/3 tasks");
   assert.equal(await strip.locator(".agent-team-strip-blocked").textContent(),"1 blocked");
   const rect=await strip.boundingBox();
   assert.ok(rect.x>=0&&rect.x+rect.width<=width&&rect.height>=26,JSON.stringify(rect));
   if(width===390)assert.ok(rect.height>=44);
   await page.screenshot({path:`${out}/${width}-${colorScheme}.png`});
   const textarea=page.locator(".chat-input-textarea");
   await textarea.fill("unsent input in a running turn");
   await strip.focus();
   await page.keyboard.press("Enter");
   const back=page.getByRole("button",{name:"Back to conversation"});
   await back.waitFor();
   assert.equal(await back.evaluate(el=>document.activeElement===el),true);
   assert.equal(await page.getByText("Team ID: alpha").count(),1);
   await page.keyboard.press("Enter");
   await back.waitFor({state:"detached"});
   await page.waitForFunction(()=>document.activeElement?.classList.contains("agent-team-strip"));
   assert.equal(await textarea.inputValue(),"unsent input in a running turn");
   fail=true;
   await page.evaluate(()=>window.refreshTeam());
   await page.getByRole("button",{name:/Last known status.*Alpha team/}).waitFor();
   assert.equal(await strip.locator(".agent-team-strip-stale").isVisible(),true);
   await page.evaluate(()=>window.switchSession("two"));
   await page.getByTestId("agent-team-strip-error").waitFor();
   assert.equal(await strip.count(),0,"the new session must not expose the old team's action");
   assert.equal(await textarea.inputValue(),"");
   assert.deepEqual(await page.evaluate(()=>[window.__opened,window.__send,window.__abort]),[["alpha"],0,0]);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
   console.log(`PASS: team context ${width}px ${colorScheme}: team identity/blocked, progress, focus return, unsent input, stale/error, session scope`);
  }finally{await page.close()}
 }
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
