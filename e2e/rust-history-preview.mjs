// Actual independent history disclosure + real Next handler + fixed Rust
// process on exclusively generated v3 JSONL. Only an owned loopback fixture
// server is used; no model, user profile, external traffic or fallback.
import assert from "node:assert/strict";
import {mkdtemp,mkdir,readFile,writeFile,appendFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import {build} from "esbuild";
import {chromium} from "playwright";
import {createJiti} from "jiti";
import {pinLocale} from "./helpers/locale.mjs";

if(process.platform!=="linux"||process.env.PI_RUST_SESSION_HISTORY_ROUTE_TEST!=="1"){
  throw Error("Explicit compiled pinned Rust history artifact test required");
}
const root=await mkdtemp(join(tmpdir(),"pi-rust-history-preview-"));
const home=join(root,"home"),agent=join(home,".pi","agent"),dir=join(agent,"sessions","synthetic");
await mkdir(dir,{recursive:true,mode:0o700});
Object.assign(process.env,{NODE_ENV:"test",PI_AGENT_INDEPENDENT_DEV:"1",NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV:"1",
  PI_INDEPENDENT_RUST_SESSION_HISTORY:"1",PI_INDEPENDENT_DATA_ROOT:root,PI_AGENT_HOME:home,PI_CODING_AGENT_DIR:agent,HOME:home});
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true,moduleCache:false});
let browser,server,wrongServer;
const id="01a20ab5-38e4-745c-810b-000000001001",legacyId="01a20ab5-38e4-745c-810b-000000001002";
const timestamp="2026-01-01T00:00:00.000Z";
const entry=(id,parentId,content)=>({type:"message",id,parentId,timestamp,message:{role:"user",content,timestamp:1}});
const entries=Array.from({length:45},(_,i)=>entry("entry-"+i,i===0?null:"entry-"+(i-1),"Synthetic message **"+i+"**"));
entries.push(entry("fork-leaf","entry-0","Synthetic fork branch"));
const path=join(dir,"history.jsonl"),legacyPath=join(dir,"legacy.jsonl");
const bytes=JSON.stringify({type:"session",version:3,id,timestamp,cwd:dir})+"\n"+entries.map(e=>JSON.stringify(e)).join("\n")+"\n";
const legacyBytes=JSON.stringify({type:"session",version:2,id:legacyId,timestamp,cwd:dir})+"\n"+JSON.stringify(entry("legacy-entry",null,"Synthetic legacy"))+"\n";
await writeFile(path,bytes);await writeFile(legacyPath,legacyBytes);
try{
  const {GET:getContext}=await jiti.import("../app/api/sessions/[id]/context/route.ts");
  const {cacheSessionPath,invalidateSessionPathCache}=await jiti.import("../lib/session-reader.ts");
  cacheSessionPath(id,path);cacheSessionPath(legacyId,legacyPath);
  const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {I18nProvider} from "./hooks/useI18n";
import {IndependentRustHistoryPreview} from "./components/IndependentRustHistoryPreview";
function Fixture(){
 const [scope,setScope]=useState({sessionId:${JSON.stringify(id)},leafId:"entry-44"});
 window.__setHistoryScope=setScope;
 return <I18nProvider><IndependentRustHistoryPreview {...scope}/></I18nProvider>;
}
createRoot(document.querySelector("#root")).render(<Fixture/>);
`;
  const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",
    define:{"process.env.NODE_ENV":'"production"',"process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV":'"1"'}});
  const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(p=>readFile(p,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
  browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  const page=await browser.newPage({viewport:{width:390,height:800},hasTouch:true,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const requests=[],errors=[],unexpected=[];
  let held=null,holdNext=false,forgeNext=false;
  page.on("pageerror",error=>errors.push(error.message));
  // Serve only owned synthetic fixture from exact independent port. A
  // separate ephemeral origin proves the renderer gate. No existing server
  // is reused; bind failure is explicit. External network is blocked.
  const handle=async(req,res,allowApi)=>{
    const url=new URL(req.url,"http://127.0.0.1:30142");
    if(req.method!=="GET"){res.writeHead(405);return res.end();}
    if(url.pathname==="/"){res.writeHead(200,{"content-type":"text/html"});return res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');}
    if(url.pathname==="/bundle.js"){res.writeHead(200,{"content-type":"text/javascript"});return res.end(bundle.outputFiles[0].contents);}
    if(url.pathname==="/style.css"){res.writeHead(200,{"content-type":"text/css"});return res.end(css);}
    if(url.pathname==="/favicon.ico"){res.writeHead(204);return res.end();}
    const match=url.pathname.match(/^\/api\/sessions\/([^/]+)\/context$/);
    if(!allowApi||!match||url.searchParams.get("rustHistory")!=="1"){unexpected.push(url.pathname);res.writeHead(403);return res.end();}
    const record={url,status:null,body:null};requests.push(record);
    try{
      const controller=new AbortController();res.on("close",()=>{if(!res.writableEnded)controller.abort();});
      const result=await getContext(new Request(url,{signal:controller.signal}),{params:Promise.resolve({id:decodeURIComponent(match[1])})});
      let body=await result.json();record.status=result.status;record.body=body;
      if(forgeNext){forgeNext=false;body={...body,historySessionId:"foreign"};}
      const wasHeld=holdNext;
      if(wasHeld){holdNext=false;await new Promise(resolve=>{held=resolve;});held=null;}
      if(!res.destroyed){res.writeHead(result.status,{"content-type":"application/json"});res.end(JSON.stringify(body));}
    }catch{if(!res.destroyed){res.writeHead(500);res.end('{"error":"fixture failure"}');}}
  };
  server=createServer((req,res)=>void handle(req,res,true));
  wrongServer=createServer((req,res)=>void handle(req,res,false));
  const listen=(server,port)=>new Promise((resolve,reject)=>{server.once("error",reject);server.listen(port,"127.0.0.1",resolve);});
  await listen(server,30142);await listen(wrongServer,0);
  const wrongOrigin="http://127.0.0.1:"+wrongServer.address().port;
  await page.route("**/*",route=>{
    const url=new URL(route.request().url());
    if((url.origin==="http://127.0.0.1:30142"||url.origin===wrongOrigin)&&route.request().method()==="GET")return route.continue();
    unexpected.push(url.origin);return route.abort();
  });
  const open=page.getByTestId("rust-history-open"),dialog=page.getByTestId("rust-history-dialog");
  const older=page.getByTestId("rust-history-older"),newer=page.getByTestId("rust-history-newer"),reload=page.getByTestId("rust-history-reload");
  const sourceLabel=page.getByTestId("rust-history-source"),error=page.getByTestId("rust-history-error");
  const ids=()=>page.getByTestId("rust-history-page").locator("[data-entry-id]").evaluateAll(rows=>rows.map(row=>row.dataset.entryId));
  const waitPage=()=>sourceLabel.waitFor();
  try{
    await page.goto(wrongOrigin,{waitUntil:"domcontentloaded",timeout:45000});
    await page.waitForFunction(()=>typeof window.__setHistoryScope==="function");
    assert.equal(await open.count(),0);
    await page.goto("http://127.0.0.1:30142/",{waitUntil:"domcontentloaded",timeout:45000});
    await open.waitFor();assert.equal(requests.length,0,"no preflight or read on mount");
    await open.click();await dialog.waitFor();await waitPage();
    assert.equal(requests.length,1);assert.equal(requests[0].status,200);
    assert.equal(requests[0].body.historySource,"rust-independent-v3");
    assert.equal(requests[0].body.historySessionId,id);
    assert.deepEqual(await ids(),Array.from({length:20},(_,i)=>"entry-"+(25+i)));
    const pin=requests[0].body.historySnapshot;
    assert.match(pin,/^[a-f0-9]{64}$/);
    assert.equal(await newer.isDisabled(),true);
    await older.click();await page.waitForFunction(()=>document.querySelector('[data-entry-id="entry-5"]'));
    assert.equal(requests.length,2);
    assert.equal(requests[1].url.searchParams.get("historySnapshot"),pin);
    assert.equal(requests[1].url.searchParams.get("before"),"entry-25");
    assert.deepEqual(await ids(),Array.from({length:20},(_,i)=>"entry-"+(5+i)));
    await newer.click();await page.waitForFunction(()=>document.querySelector('[data-entry-id="entry-44"]'));
    await older.click();await page.waitForFunction(()=>document.querySelector('[data-entry-id="entry-5"]'));
    assert.equal(requests.length,2,"cached browsing never reexecutes");
    // Same selected branch, changed inactive source bytes: cannot merge pages.
    await appendFile(path,JSON.stringify(entry("unrelated","entry-0","Synthetic appended outside branch"))+"\n");
    await older.click();await error.waitFor();
    assert.equal(await error.getAttribute("data-error"),"stale");assert.equal(requests.at(-1).status,409);
    assert.equal(await older.isDisabled(),true);assert.equal(await newer.isDisabled(),true);
    assert.deepEqual(await ids(),Array.from({length:20},(_,i)=>"entry-"+(5+i)));
    await reload.click();await page.waitForFunction(()=>document.querySelector('[data-entry-id="entry-44"]'));
    const newPin=requests.at(-1).body.historySnapshot;assert.notEqual(newPin,pin);
    assert.equal(requests.at(-1).url.searchParams.has("historySnapshot"),false);
    assert.equal(await error.count(),0);
    // Hold a genuine native reply until selected leaf changes; closed old
    // scope cannot render or mix it into the new component.
    holdNext=true;await older.click();
    await page.waitForFunction(()=>document.querySelector('[data-testid="rust-history-loading"]'));
    for(let i=0;i<100&&!held;i++)await new Promise(r=>setTimeout(r,20));
    assert.ok(held,"actual old-branch reply reached hold");
    await page.evaluate(id=>window.__setHistoryScope({sessionId:id,leafId:"fork-leaf"}),id);
    await dialog.waitFor({state:"detached"});held();
    await open.click();await waitPage();
    assert.deepEqual(await ids(),["entry-0","fork-leaf"]);assert.equal(requests.at(-1).url.searchParams.get("leafId"),"fork-leaf");
    assert.equal(await older.isDisabled(),true);
    // Native-specific response correlation rejects a foreign session even
    // if it otherwise contains valid Rust page evidence.
    await page.getByTestId("rust-history-close").click();
    forgeNext=true;await open.click();await error.waitFor();
    assert.equal(await error.getAttribute("data-error"),"invalid");
    assert.equal(await sourceLabel.count(),0);
    await page.getByTestId("rust-history-close").click();
    // Legacy stays explicit unavailable rather than using ordinary GET.
    await page.evaluate(sessionId=>window.__setHistoryScope({sessionId,leafId:"legacy-entry"}),legacyId);
    await open.click();await error.waitFor();
    assert.equal(await error.getAttribute("data-error"),"unsupported");
    assert.equal(requests.at(-1).status,409);
    await page.getByTestId("rust-history-close").click();
    process.env.PI_INDEPENDENT_RUST_SESSION_HISTORY="0";
    await page.evaluate(sessionId=>window.__setHistoryScope({sessionId,leafId:"entry-44"}),id);
    await open.click();await error.waitFor();
    assert.equal(await error.getAttribute("data-error"),"disabled");
    assert.equal(await sourceLabel.count(),0);
    await page.getByTestId("rust-history-close").click();
    assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
    assert.equal(await readFile(legacyPath,"utf8"),legacyBytes);
    assert.equal(await readFile(path,"utf8"),bytes+JSON.stringify(entry("unrelated","entry-0","Synthetic appended outside branch"))+"\n");
    console.log("PASS: actual Rust-backed context preview: explicit read, exact pin, cached paging, stale refusal, scope discard, legacy/disabled/correlation gates and unchanged files");
  }finally{await page.close();invalidateSessionPathCache(id);invalidateSessionPathCache(legacyId);}
}finally{
  await browser?.close();
  for(const fixtureServer of [server,wrongServer])if(fixtureServer?.listening){
    fixtureServer.closeAllConnections();await new Promise(resolve=>fixtureServer.close(resolve));
  }
  await rm(root,{recursive:true,force:true});
}
