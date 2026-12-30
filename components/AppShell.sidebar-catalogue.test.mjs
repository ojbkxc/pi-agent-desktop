import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createJiti } from "jiti";

const shellSource=await readFile(new URL("./AppShell.tsx",import.meta.url),"utf8");
const sidebarSource=await readFile(new URL("./SessionSidebar.tsx",import.meta.url),"utf8");
const { mergeCatalogRow }=await createJiti(import.meta.url,{tsconfigPaths:true}).import("./session-catalog-helpers.ts");
function slice(source,start,end){
  const a=source.indexOf(start),b=source.indexOf(end,a+1);
  assert.ok(a>=0&&b>a);
  return source.slice(a,b);
}
const shellCallbacks=slice(shellSource,"  const handleSessionsChange = useCallback","  const sessionsWithSelection");
const sidebarLoad=slice(sidebarSource,"  const loadSessions = useCallback","\n  useEffect(() => {");
const publish=slice(sidebarSource,"  useEffect(() => {\n    onSessionsChange?.(","\n  useEffect(() => {\n    const previous = previousRunningSessionIdsRef");
const registrationStart=sidebarSource.indexOf("  // Confirmed title edits from the reading column");
const registration=registrationStart<0?"":sidebarSource.slice(registrationStart,sidebarSource.indexOf("\n  useEffect(() => {",registrationStart));

test("confirmed title edits fence earlier Sidebar GET and queued catalog publication, while future server rows apply",async()=>{
  const old={id:"fixture",name:"old title",cwd:"/fixture",messageCount:1};
  const other={id:"other",name:"other original",cwd:"/other"};
  const catalogueControlRef={current:{revision:0}};
  const shell=vm.createContext({
    selectedSession:old,sessionCatalog:[old,other],pendingSessionHydrationsRef:{current:new Map()},catalogueControlRef,
    useCallback:fn=>fn,mergeCatalogRow,refreshKey:0,
    setSelectedSession(fn){shell.selectedSession=fn(shell.selectedSession);},
    setSessionCatalog(value){shell.sessionCatalog=typeof value==="function"?value(shell.sessionCatalog):value;},
    setRefreshKey(fn){shell.refreshKey=fn(shell.refreshKey);},
  });
  vm.runInContext(stripTypeScriptTypes(shellCallbacks+"\nglobalThis.publish=handleSessionsChange;globalThis.rename=handleSessionRenamed;"),shell);
  const side=vm.createContext({
    catalogueControlRef,cataloguePublicationRevision:0,allSessions:[old,other],
    sessionLoadIdRef:{current:0},sessionListVersionRef:{current:null},sseAuthoritativeRef:{current:false},
    sessionListUrl:()=>"/api/sessions",useCallback:fn=>fn,useEffect:fn=>fn(),useLayoutEffect:fn=>fn(),
    setAllSessions(value){side.allSessions=typeof value==="function"?value(side.allSessions):value;},
    setCataloguePublicationRevision(value){side.cataloguePublicationRevision=value;},
    onSessionsChange:shell.publish,
    unreadSessionIds:new Set(),
  });
  for (const [setter] of sidebarLoad.matchAll(/\bset[A-Z]\w*(?=\()/g)) {
    if(side[setter])continue;
    const state=setter[3].toLowerCase()+setter.slice(4);
    side[setter]=value=>{side[state]=typeof value==="function"?value(side[state]):value;};
  }
  vm.runInContext(stripTypeScriptTypes(sidebarLoad+registration+"\nglobalThis.load=loadSessions;"),side);
  const publishEffect=stripTypeScriptTypes(publish);
  function publishCurrent(){vm.runInContext(publishEffect,side);}
  function capturePublication(){
    // Capture actual effect closure from a render, while setters/refs still
    // target the mounted AppShell. A later commit can run this older effect.
    const captured=vm.createContext({...side,useEffect:fn=>fn()});
    return ()=>vm.runInContext(publishEffect,captured);
  }
  function startLoad(){
    const gate=Promise.withResolvers();
    side.fetch=url=>{assert.equal(url,"/api/sessions");return gate.promise;};
    const pending=side.load();
    return async rows=>{
      gate.resolve({ok:true,json:async()=>({sessions:rows,sessionListVersion:1})});
      await pending;
    };
  }
  const finishOld=startLoad();
  shell.rename(old.id,"confirmed");
  assert.equal(shell.selectedSession.name,"confirmed");
  await finishOld([{...old,messageCount:2},other]);
  publishCurrent();
  assert.equal(shell.selectedSession.name,"confirmed","a pre-rename sidebar response cannot revert the confirmed title");
  assert.equal(side.allSessions[0].name,"confirmed","sidebar row reflects the exact confirmed title");
  const finishCurrent=startLoad();
  await finishCurrent([{...old,name:"confirmed",messageCount:4},{...other,name:"other updated"}]);
  publishCurrent();
  assert.equal(shell.selectedSession.messageCount,4);
  assert.equal(shell.sessionCatalog[1].name,"other updated");
  const queued=capturePublication();
  shell.rename(old.id,"second confirmation");
  queued();
  assert.equal(shell.selectedSession.name,"second confirmation","queued pre-rename publication cannot roll back the title");
  assert.equal(side.allSessions[0].name,"second confirmation");
  const finishFresh=startLoad();
  await finishFresh([{...old,name:"later server rename",messageCount:6},{...other,name:"later other"}]);
  publishCurrent();
  assert.equal(shell.selectedSession.name,"later server rename","a fresh request remains authoritative");
  assert.equal(shell.sessionCatalog[1].name,"later other");
  assert.equal(side.allSessions[0].name,"later server rename");
  assert.equal(shell.refreshKey,2,"every confirmed title edit requests fresh metadata");
  const obsolete=startLoad();
  const latest=startLoad();
  await latest([{...old,name:"latest load",messageCount:9},{...other,name:"latest other"}]);
  await obsolete([{...old,name:"old overlapping load",messageCount:3},other]);
  publishCurrent();
  assert.equal(shell.selectedSession.name,"latest load","existing load-id guard still supersedes older requests");
  assert.equal(shell.selectedSession.messageCount,9);
  assert.equal(shell.sessionCatalog[1].name,"latest other");
});
