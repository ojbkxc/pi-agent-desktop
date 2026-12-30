import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createJiti } from "jiti";

const source=await readFile(new URL("./AppShell.tsx",import.meta.url),"utf8");
const titleSource=await readFile(new URL("./AgentTeams/SessionTitleStrip.tsx",import.meta.url),"utf8");
const { normalizeSessionName }=await createJiti(import.meta.url,{tsconfigPaths:true}).import("../lib/session-names.ts");
function extract(source,start,end){
  const from=source.indexOf(start),to=source.indexOf(end,from+1);
  assert.ok(from>=0&&to>from);
  return source.slice(from,to);
}
const rename=extract(source,"  const handleSessionRenamed = useCallback","  const sessionsWithSelection");
const hydrate=extract(source,"  const hydrateSelectedSession = useCallback","  const handleOpenSession");
const commit=extract(titleSource,"  const commit = useCallback","\n  return (");

test("confirmed title edits survive a pre-edit hydration response while later server naming still works",async()=>{
  const original={id:"fixture",name:"old title",cwd:"/fixture",transient:true};
  const other={id:"other",name:"other title",cwd:"/other"};
  const state=vm.createContext({
    selectedSession:original,sessionCatalog:[original,other],pendingSessionHydrationsRef:{current:new Map()},catalogueControlRef:{current:{revision:0}},setRefreshKey(){},
    useCallback:fn=>fn,
    setSelectedSession(fn){state.selectedSession=fn(state.selectedSession);},
    setSessionCatalog(fn){state.sessionCatalog=fn(state.sessionCatalog);},
  });
  vm.runInContext(stripTypeScriptTypes(rename+hydrate+"\nglobalThis.rename=handleSessionRenamed;globalThis.hydrate=hydrateSelectedSession;"),state);
  async function startHydration(id){
    const gate=Promise.withResolvers();
    state.fetch=url=>{assert.equal(url,"/api/sessions");return gate.promise;};
    state.hydrate(id);
    return async row=>{
      gate.resolve({ok:true,json:async()=>({sessions:[row]})});
      await new Promise(resolve=>setImmediate(resolve));
    };
  }
  async function renameThroughTitle(id,oldName,newName){
    const context=vm.createContext({
      session:{id},storedName:oldName,title:oldName,draftRef:{current:newName},
      editingRef:{current:true},inFlightRef:{current:false},failedRef:{current:false},
      mountedRef:{current:true},editorRef:{current:null},document:{activeElement:null,body:null},
      normalizeSessionName,useCallback:fn=>fn,closeEditor(){},setSaving(){},setError(){},
      onRenamed:state.rename,
      fetch:async(url,options)=>{
        assert.equal(url,`/api/sessions/${id}`);
        assert.equal(options.method,"PATCH");
        assert.deepEqual(JSON.parse(options.body),{name:normalizeSessionName(newName)});
        return {ok:true};
      },
    });
    vm.runInContext(stripTypeScriptTypes(commit+"\nglobalThis.doCommit=commit;"),context);
    await context.doCommit(false);
    assert.equal(state.sessionCatalog.find(s=>s.id===id).name,normalizeSessionName(newName));
  }
  const finishOld=await startHydration(original.id);
  await renameThroughTitle(original.id,original.name,"new title");
  assert.equal(state.selectedSession.name,"new title");
  await finishOld({...original,projectKey:"canonical-project",transient:false,messageCount:8});
  assert.equal(state.selectedSession.name,"new title","an old catalogue response cannot roll back a confirmed rename");
  assert.equal(state.selectedSession.projectKey,"canonical-project","unrelated metadata still hydrates");
  assert.equal(state.selectedSession.transient,false);
  const finishLater=await startHydration(original.id);
  await finishLater({...original,name:"another window renamed it",transient:false});
  assert.equal(state.selectedSession.name,"another window renamed it","fresh server metadata wins");
  const finishClear=await startHydration(original.id);
  await renameThroughTitle(original.id,"another window renamed it","");
  await finishClear({...original,name:"another window renamed it",transient:false});
  assert.equal(state.selectedSession.name,"","a deliberate title clear cannot be resurrected");
  const finishUnrelated=await startHydration(original.id);
  await renameThroughTitle(other.id,other.name,"other renamed");
  await finishUnrelated({...original,name:"latest server name",transient:false});
  assert.equal(state.selectedSession.name,"latest server name","unrelated rename cannot suppress fresh selected metadata");
  const finishObsolete=await startHydration(original.id);
  const finishNewest=await startHydration(original.id);
  await finishNewest({...original,name:"newest listing",transient:false,messageCount:12});
  await finishObsolete({...original,name:"obsolete listing",transient:false,messageCount:4});
  assert.equal(state.selectedSession.name,"newest listing","older overlapping hydrate cannot overwrite later metadata");
  assert.equal(state.selectedSession.messageCount,12);
  assert.equal(state.pendingSessionHydrationsRef.current.size,0,"settled request admission is not retained");
  state.fetch=()=>Promise.reject(new Error("synthetic offline"));
  state.hydrate(original.id);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(state.pendingSessionHydrationsRef.current.size,0,"failed request admission is not retained");
  const finishAfterSwitch=await startHydration(original.id);
  state.selectedSession=other;
  await finishAfterSwitch({...original,name:"not selected"});
  assert.equal(state.selectedSession,other,"background hydration never changes another active session");
  assert.equal(state.pendingSessionHydrationsRef.current.size,0);
});
