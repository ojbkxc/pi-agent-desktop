import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import { createJiti } from "jiti";
import { getTabOpen, setTabOpenNewSession, setTabOpenSession } from "../lib/tab-session.ts";
import { getInitialNavigation, withTabOpen } from "../lib/initial-navigation.ts";
import { resolveInitialNavigation } from "../lib/workspace-state.ts";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");

test("first paint does not read tab sessionStorage", () => {
  // The fork initializes navigation through its workspace-aware wrapper
  // (desktop cold-start restore); it calls getInitialNavigation internally,
  // so tab sessionStorage is still read only in the post-mount effect.
  assert.match(
    source,
    /const \[initialNavigation, setInitialNavigation\] = useState\(\(\) => resolveInitialNavigation\(searchParams, persistedWorkspace\)\);/,
  );
  assert.doesNotMatch(
    source,
    /useState\(\(\) => getInitialNavigation\(searchParams,\s*getTabOpen/,
  );
});

test("applies tab session memory after mount instead of suppressing hydration", () => {
  assert.match(
    source,
    /useLayoutEffect\(\(\) => \{\s+const next = withTabOpen\(initialNavigation, getTabOpen\(\)\);[\s\S]*?setInitialNavigation\(next\);[\s\S]*?setInitialSessionRestored\(!next\.sessionId && !next\.requestedCwd\);[\s\S]*?\}, \[initialNavigation\]\);/,
  );
  assert.doesNotMatch(source, /suppressHydrationWarning/);
});

test("writes the session URL when tab memory restores onto an empty address bar", () => {
  assert.match(
    source,
    /if \(!isRestore \|\| new URLSearchParams\(window\.location\.search\)\.get\("session"\) !== session\.id\) \{\s+router\.replace\(`\?session=\$\{encodeURIComponent\(session\.id\)\}`/,
  );
});

test("New session is remembered as this tab's selection", () => {
  const start = source.indexOf("  const handleNewSession = useCallback");
  const end = source.indexOf("  // Global keyboard shortcuts", start);
  const body = source.slice(start, end);
  assert.match(body, /router\.replace\(`\?cwd=\$\{encodeURIComponent\(cwd\)\}`/);
});

test("deleting the current session forgets its tab memory", () => {
  const start = source.indexOf("  const handleSessionDeleted = useCallback");
  const end = source.indexOf("  const handleOpenFile = useCallback", start);
  const body = source.slice(start, end);
  assert.match(body, /clearTabOpenSession\(sessionId\);/);
  assert.ok(body.indexOf("clearTabOpenSession(sessionId)") < body.indexOf("setSelectedSession(null)"));
});

// Execute the original AppShell persistence and startup validation effects,
// not a separate simulated draft-key algorithm. A new draft-store module after
// the debounce is the reload boundary; all storage here is in-memory fixture.
test("reload of a fresh composer restores its exact persisted text/image draft", async () => {
  const values = new Map(), sessionValues = new Map();
  const makeStorage = map => ({
    get length() { return map.size; }, key(index) { return [...map.keys()][index] ?? null; },
    getItem(key) { return map.get(key) ?? null; }, setItem(key, value) { map.set(key, value); },
    removeItem(key) { map.delete(key); },
  });
  const localStorage=makeStorage(values), sessionStorage=makeStorage(sessionValues);
  const oldWindow=Object.getOwnPropertyDescriptor(globalThis,"window");
  Object.defineProperty(globalThis,"window",{configurable:true,value:{localStorage,sessionStorage}});
  try {
    const cwd="/fixture/reload-project",draftId="fresh-uuid-123";
    const key=`new:${draftId}:${cwd}`;
    const original={value:"unsent reload draft",images:[{data:"YWJj",mimeType:"image/png"}],files:[{id:"file",name:"fixture.txt",text:"fixture only",size:12}]};
    const writer=await createJiti(import.meta.url,{moduleCache:false}).import("../lib/draft-store.ts");
    writer.setDraft(key,original);
    await new Promise(resolve=>setTimeout(resolve,300));
    const persistStart=source.indexOf("  useEffect(() => {\n    if (selectedSession) {",source.indexOf("// Persist every active-session transition"));
    const persistEnd=source.indexOf("  useEffect(() => {\n    const requestedCwd",persistStart);
    const validateEnd=source.indexOf("  // Restore the workspace",persistEnd);
    assert.ok(persistStart>=0&&persistEnd>persistStart&&validateEnd>persistEnd);
    const persistence=source.slice(persistStart,persistEnd), validation=source.slice(persistEnd,validateEnd);
    const persisted=vm.createContext({selectedSession:null,newSessionCwd:cwd,newSessionDraftId:draftId,activeCwd:cwd,setTabOpenNewSession,useEffect(fn){fn()}});
    vm.runInContext(stripTypeScriptTypes(persistence),persisted);
    assert.equal(getTabOpen().cwd,cwd);
    const initialNavigation=withTabOpen(getInitialNavigation(new URLSearchParams({cwd})),getTabOpen());
    const state=vm.createContext({
      initialNavigation,AbortController,URLSearchParams,window:{location:{search:`?cwd=${encodeURIComponent(cwd)}`}},
      router:{replace(){}},openSessionRequestRef:{current:0},suppressCwdBumpRef:{current:false},activeNewSessionDraftKeyRef:{current:null},
      fetch:async()=>({ok:true,json:async()=>({cwd,workspaceKind:"project"})}),
      setInitialCwdStatus(value){state.status=value;},setInitialCwdError(){},setInitialSessionRestored(value){state.restored=value;},setNewSessionDraftId(value){state.draftId=value;},
      setNewSessionCwd(value){state.cwd=value;},setNewSessionWorkspaceKind(){},setChatWorkspaceCwd(){},
      useEffect(fn){fn();},
    });
    vm.runInContext(stripTypeScriptTypes(validation),state);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(state.status,"ready");
    assert.equal(state.restored,true,"desktop context may restore only after validated cwd is ready");
    assert.equal(state.activeNewSessionDraftKeyRef.current,key);
    const reloaded=await createJiti(import.meta.url,{moduleCache:false}).import("../lib/draft-store.ts");
    assert.deepEqual(reloaded.getDraft(state.activeNewSessionDraftKeyRef.current),{value:original.value,images:original.images});
    assert.ok(!JSON.stringify([...values.values()]).includes("fixture only"),"text file attachment body stays page-memory only");
    // A second explicit New in the same cwd updates the tab id and never
    // resumes the old draft. A separate tab does not inherit this tab's id.
    persisted.newSessionDraftId="fresh-reset-456";
    vm.runInContext(stripTypeScriptTypes(persistence),persisted);
    assert.deepEqual(getTabOpen(),{kind:"new",cwd,draftId:"fresh-reset-456"});
    assert.equal(reloaded.getDraft(`new:fresh-reset-456:${cwd}`),null);
    assert.equal(getTabOpen(makeStorage(new Map())),null);
    assert.equal(withTabOpen(getInitialNavigation(new URLSearchParams({cwd:"/other"})),getTabOpen()).requestedDraftId,undefined);
    assert.equal(withTabOpen(getInitialNavigation(new URLSearchParams({session:"existing"})),getTabOpen()).requestedDraftId,undefined);
    // A validated cwd changing from the remembered path must not reuse its id.
    state.fetch=async()=>({ok:true,json:async()=>({cwd:"/different-validated-path",workspaceKind:"project"})});
    vm.runInContext(stripTypeScriptTypes(validation),state);
    await new Promise(resolve=>setImmediate(resolve));
    assert.notEqual(state.draftId,draftId);
    assert.equal(state.cwd,"/different-validated-path");
    // If tab hydration restarts the effect after its response arrived but while
    // JSON is pending, the abandoned fallback cannot subsequently overwrite
    // the resumed draft. The actual effect's cleanup owns this cancellation.
    const lateBody=Promise.withResolvers();
    let oldCleanup;
    // A separate lexical render context matches the abandoned React effect,
    // but its setters and refs still target the live component state.
    const abandoned=vm.createContext({...state,initialNavigation:getInitialNavigation(new URLSearchParams({cwd})),
      fetch:async()=>({ok:true,json:()=>lateBody.promise}),
      useEffect(fn){oldCleanup=fn();},
    });
    vm.runInContext(stripTypeScriptTypes(validation),abandoned);
    await new Promise(resolve=>setImmediate(resolve));
    oldCleanup();
    state.initialNavigation=initialNavigation;
    state.fetch=async()=>({ok:true,json:async()=>({cwd,workspaceKind:"project"})});
    vm.runInContext(stripTypeScriptTypes(validation),state);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(state.draftId,draftId);
    lateBody.resolve({cwd,workspaceKind:"project"});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(state.activeNewSessionDraftKeyRef.current,key,"obsolete validation cannot overwrite the resumed draft generation");
    // Project switches can use the default active cwd instead of an explicit
    // newSessionCwd. The real effect must bind the generated draft there too.
    const switchedCwd="/fixture/switched-project",switchedId="switched-uuid";
    const switchedKey=`new:${switchedId}:${switchedCwd}`;
    writer.setDraft(switchedKey,{value:"switched draft",images:[]});
    await new Promise(resolve=>setTimeout(resolve,300));
    persisted.newSessionCwd=null;
    persisted.activeCwd=switchedCwd;
    persisted.newSessionDraftId=switchedId;
    vm.runInContext(stripTypeScriptTypes(persistence),persisted);
    assert.deepEqual(getTabOpen(),{kind:"new",cwd:switchedCwd,draftId:switchedId});
    const sharedDesktop={sessionId:"other-window-session",cwd:"/other-window",fileTabs:[],activeFileTabId:null,rightPanelOpen:false};
    state.initialNavigation=withTabOpen(resolveInitialNavigation(new URLSearchParams(),sharedDesktop),getTabOpen());
    assert.equal(state.initialNavigation.sessionId,null,"this tab's fresh composer overrides another desktop window's last session");
    state.fetch=async()=>({ok:true,json:async()=>({cwd:switchedCwd,workspaceKind:"project"})});
    vm.runInContext(stripTypeScriptTypes(validation),state);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(state.activeNewSessionDraftKeyRef.current,switchedKey);
    const switchedReloaded=await createJiti(import.meta.url,{moduleCache:false}).import("../lib/draft-store.ts");
    assert.deepEqual(switchedReloaded.getDraft(switchedKey),{value:"switched draft",images:[]});
    const savedTab=getTabOpen();
    persisted.newSessionDraftId="initial";
    persisted.activeCwd="/other-initial";
    vm.runInContext(stripTypeScriptTypes(persistence),persisted);
    assert.deepEqual(getTabOpen(),savedTab,"passive initial fallback cannot overwrite remembered per-tab composer");
  } finally {
    if(oldWindow)Object.defineProperty(globalThis,"window",oldWindow);else delete globalThis.window;
  }
});

test("desktop mount uses this tab over shared workspace fallback, never over explicit URL", () => {
  const start=source.indexOf("  useLayoutEffect(() => {\n    const next = withTabOpen");
  const end=source.indexOf("  // Suppresses sessionKey",start);
  assert.ok(start>=0&&end>start);
  const actualMount=stripTypeScriptTypes(source.slice(start,end));
  const shared={sessionId:"other-window-session",cwd:"/other-window",fileTabs:[],activeFileTabId:null,rightPanelOpen:false};
  const remembered=new Map();
  const storage={getItem:key=>remembered.get(key)??null,setItem:(key,value)=>remembered.set(key,value),removeItem:key=>remembered.delete(key)};
  function mount(params="") {
    const initial=resolveInitialNavigation(new URLSearchParams(params),shared);
    const state=vm.createContext({
      initialNavigation:initial,restored:!initial.sessionId&&!initial.requestedCwd,withTabOpen,
      getTabOpen:()=>getTabOpen(storage),
      useLayoutEffect(fn){fn();},
      setInitialNavigation(next){state.initialNavigation=next;},
      setInitialSessionRestored(value){state.restored=value;},
    });
    vm.runInContext(actualMount,state);
    return state;
  }
  assert.equal(mount().initialNavigation.sessionId,shared.sessionId,"new desktop window keeps the shared cold-start fallback");
  assert.equal(mount("sidebar=collapsed").initialNavigation.sidebarCollapsed,true,"explicit sidebar preference survives fallback");
  setTabOpenSession("this-tab-session",storage);
  const restored=mount();
  assert.equal(restored.initialNavigation.sessionId,"this-tab-session","shared other-window session must not override this tab");
  assert.equal(restored.initialNavigation.sessionFromTab,true);
  assert.equal(restored.restored,false,"saved session still needs actual session restore");
  assert.equal(mount("session=linked-session").initialNavigation.sessionId,"linked-session","explicit deep link wins");
  setTabOpenNewSession("/this-tab-project",storage,"this-tab-draft");
  const draft=mount();
  assert.equal(draft.initialNavigation.sessionId,null);
  assert.equal(draft.initialNavigation.requestedCwd,"/this-tab-project");
  assert.equal(draft.initialNavigation.requestedDraftId,"this-tab-draft");
  assert.equal(draft.restored,false,"chosen composer waits for its own cwd validation before desktop context is restored");
  const exact=mount("cwd=%2Fthis-tab-project");
  assert.equal(exact.initialNavigation.requestedDraftId,"this-tab-draft");
  const other=mount("cwd=%2Fexplicit-other");
  assert.equal(other.initialNavigation.requestedCwd,"/explicit-other");
  assert.equal(other.initialNavigation.requestedDraftId,undefined);
});
