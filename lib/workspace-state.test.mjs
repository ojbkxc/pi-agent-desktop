import assert from "node:assert/strict";
import test from "node:test";

async function loadSubject() {
  return import("./workspace-state.ts");
}

test("URL session wins over persisted workspace", async () => {
  const { resolveInitialNavigation } = await loadSubject();
  assert.deepEqual(
    resolveInitialNavigation(
      new URLSearchParams({ session: "from-url" }),
      { sessionId: "from-prefs", cwd: "/tmp/p", fileTabs: [], activeFileTabId: null, rightPanelOpen: false },
    ),
    { requestedCwd: null, sessionId: "from-url", sidebarCollapsed: false },
  );
});

test("falls back to persisted session when URL has no navigation", async () => {
  const { resolveInitialNavigation } = await loadSubject();
  assert.deepEqual(
    resolveInitialNavigation(
      new URLSearchParams(),
      { sessionId: "from-prefs", cwd: "/tmp/p", fileTabs: [], activeFileTabId: null, rightPanelOpen: false },
    ),
    { requestedCwd: null, sessionId: "from-prefs", sessionFromWorkspace: true, sidebarCollapsed: false },
  );
});

test("URL cwd suppresses persisted session restore", async () => {
  const { resolveInitialNavigation } = await loadSubject();
  assert.deepEqual(
    resolveInitialNavigation(
      new URLSearchParams({ cwd: "/work/project" }),
      { sessionId: "from-prefs", cwd: "/tmp/p", fileTabs: [], activeFileTabId: null, rightPanelOpen: false },
    ),
    { requestedCwd: "/work/project", sessionId: null, sidebarCollapsed: false },
  );
});

test("file tabs only restore for matching session or cwd", async () => {
  const { workspaceFileTabsMatchContext } = await loadSubject();
  const workspace = {
    sessionId: "s1",
    cwd: "/proj",
    fileTabs: [{ filePath: "/proj/a.ts", label: "a.ts" }],
    activeFileTabId: "file:/proj/a.ts",
    rightPanelOpen: true,
  };

  assert.equal(workspaceFileTabsMatchContext(workspace, "s1", "/other"), true);
  assert.equal(workspaceFileTabsMatchContext(workspace, "other", "/proj"), true);
  assert.equal(workspaceFileTabsMatchContext(workspace, "other", "/other"), false);
  assert.equal(workspaceFileTabsMatchContext({ ...workspace, fileTabs: [] }, "s1", "/proj"), false);
});


test("desktop shared fallback is not a deep link, and only an exact tab memory can replace it", async () => {
  const { resolveInitialNavigation } = await loadSubject();
  const { linkedSessionId, withTabOpen } = await import("./initial-navigation.ts");
  const shared={sessionId:"shared",cwd:"/shared",fileTabs:[],activeFileTabId:null,rightPanelOpen:false};
  const fallback=resolveInitialNavigation(new URLSearchParams({sidebar:"collapsed"}),shared);
  assert.equal(fallback.sidebarCollapsed,true);
  assert.equal(linkedSessionId(fallback),null);
  assert.equal(withTabOpen(fallback,null),fallback);
  const fromTab=withTabOpen(fallback,{kind:"session",sessionId:"tab-session"});
  assert.equal(fromTab.sessionFromWorkspace,undefined);
  assert.equal(fromTab.sessionId,"tab-session");
  assert.equal(fromTab.sessionFromTab,true);
  assert.equal(withTabOpen(fromTab,{kind:"session",sessionId:"later"}),fromTab);
  const composer=withTabOpen(fallback,{kind:"new",cwd:"/tab-cwd",draftId:"tab-draft"});
  assert.deepEqual(composer,{requestedCwd:"/tab-cwd",sessionId:null,sidebarCollapsed:true,requestedDraftId:"tab-draft"});
  assert.equal(withTabOpen(composer,{kind:"new",cwd:"/other-cwd",draftId:"other-draft"}),composer);
  const linked=resolveInitialNavigation(new URLSearchParams({session:"linked"}),shared);
  assert.equal(linkedSessionId(linked),"linked");
  assert.equal(withTabOpen(linked,{kind:"new",cwd:"/tab-cwd",draftId:"tab-draft"}),linked);
});
