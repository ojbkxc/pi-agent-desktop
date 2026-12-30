import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createJiti } from "jiti";

const source = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const draftStore = await jiti.import("@/lib/draft-store");

function callbackBody(name, nextName) {
  const start = source.indexOf(`const ${name} = useCallback`);
  const nextCallbackOffset = source.slice(start + 1).search(/\n  const [A-Za-z_$][\w$]* = useCallback/);
  const end = nextCallbackOffset === -1 ? -1 : start + 1 + nextCallbackOffset;
  assert.notEqual(start, -1, `${name} callback not found`);
  assert.notEqual(end, -1, `${nextName} callback not found after ${name}`);
  return source.slice(start, end);
}

test("explicit context changes invalidate a pending workspace restore", () => {
  const callbacks = [
    ["handleCwdChange", "handleSelectSession"],
    ["handleSelectSession", "handleNewSession"],
    ["handleNewSession", "hydrateSelectedSession"],
    ["handleSessionCreated", "handleAgentEnd"],
    ["handleSessionForked", "handleInitialRestoreDone"],
    ["handleSessionDeleted", "handleOpenFile"],
  ];

  for (const [name, nextName] of callbacks) {
    assert.match(callbackBody(name, nextName), /invalidateWorkspaceRestore\(\);/);
  }
});

test("all active-session transitions share one persistence effect", () => {
  assert.match(
    source,
    /useEffect\(\(\) => \{\s+if \(selectedSession\) \{[\s\S]*?setLastOpenSession\(projectKey, selectedSession\.id\);\s+setTabOpenSession\(selectedSession\.id\);\s+return;\s+\}\s+if \(newSessionCwd\) setTabOpenNewSession\(newSessionCwd\);\s+\}, \[newSessionCwd, selectedSession\]\);/,
  );
});

test("keeps chat scroll positions in page memory by session id", () => {
  assert.match(source, /useRef\(new Map<string, ChatScrollPosition>\(\)\)/);
  assert.match(source, /sessionScrollPositionsRef\.current\.set\(sessionId, position\)/);
  assert.match(source, /initialScrollPosition=\{selectedSession \? sessionScrollPositionsRef\.current\.get\(selectedSession\.id\) \?\? null : null\}/);
  assert.match(source, /onScrollPositionChange=\{handleSessionScrollPositionChange\}/);
  assert.doesNotMatch(source, /localStorage[^\n]*sessionScroll/i);
});

test("workspace restoration remains inside the cross-project branch", () => {
  assert.match(
    callbackBody("handleCwdChange", "handleSelectSession"),
    /if \(currentProject !== newProject\) \{[\s\S]*?restoreWorkspaceContext\(newProject, cwd\);[\s\S]*?\}/,
  );
});

test("AppShell preserves scoped drafts and latest explicit navigation through delayed session responses", async (t) => {
  const callbacks = [
    callbackBody("restoreWorkspaceContext", "handleCwdChange"),
    callbackBody("handleCwdChange", "handleSelectSession"),
    callbackBody("handleSelectSession", "handleNewSession"),
    callbackBody("handleNewSession", "hydrateSelectedSession"),
    callbackBody("handleOpenSession", "openWorkspaceView"),
    callbackBody("openWorkspaceView", "closeWorkspaceView"),
    callbackBody("closeWorkspaceView", "handleOpenTasks"),
  ].join("\n");
  const parkedKeyHelper = source.slice(source.indexOf("function parkedNewSessionDraftKey"), source.indexOf("export function AppShell"));
  const hookSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
  const cleanupStart = hookSource.indexOf("    return () => {", hookSource.indexOf("  // Load session on mount"));
  const cleanupEnd = hookSource.indexOf("    // eslint-disable-next-line", cleanupStart);

  for (const rememberedCwd of ["/draft-project", "/draft-project-worktree"]) {
    await t.test(`remembered session cwd: ${rememberedCwd}`, async () => {
      const cwd = "/draft-project";
      t.after(() => {
        for (const path of [cwd, "/draft-other-project", "/draft-chat", "/other-project"]) {
          draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(path));
        }
      });
      const session = { id: "remembered", cwd: rememberedCwd, projectKey: cwd };
      const response = Promise.withResolvers();
      const context = vm.createContext({
        ...draftStore,
        crypto: globalThis.crypto,
        queueMicrotask,
        URLSearchParams,
        window: { location: { pathname: "/", search: "" } },
        router: { replace() {} },
        fetch: () => response.promise,
        getLastOpenSession: (key) => key === cwd ? session.id : null,
        clearLastOpen() {},
        workspaceKeyOf: (value) => value.projectKey ?? value.cwd,
        useEffect: () => {},
        useCallback: (callback) => callback,
        useGlobalKeyboardShortcuts() {},
        useNativeAppMenu() {},
        handleRightPanelClose() {},
        handleSidebarToggle() {},
        chatInputRef: { current: null },
        rightPanelOpen: false,
        shortcutHelpOpen: false,
        activeNewSessionDraftKeyRef: { current: `new:initial:${cwd}` },
        pageOpenRef: { current: false },
        teamsOpen: true,
        requestTeamReturnFocus() {},
        activeProjectKeyRef: { current: cwd },
        workspaceRestoreTokenRef: { current: 0 },
        openSessionRequestRef: { current: 0 },
        suppressCwdBumpRef: { current: false },
        branchLeafChangeFnRef: { current: null },
        liveFollowFrameRef: { current: null },
        bashRecoveryIdRef: { current: 0 },
        cancelEventStreamGrace() {},
        closeEvents() {},
        closeSettingsMenu() {},
        settingsSection: null,
        getLastSettingsSection: () => "general",
        isMobile: false,
        isChatWorkspaceActive: false,
        desktopMode: false,
        activeCwd: cwd,
        activeFileTabId: null,
        chatWorkspaceCwd: null,
        newSessionCwd: cwd,
        newSessionDraftId: "initial",
        newSessionWorkspaceKind: "project",
        selectedSession: null,
        sessionCatalog: [],
        sessionKey: 0,
      });
      context.invalidateWorkspaceRestore = () => context.workspaceRestoreTokenRef.current++;
      for (const [setter] of callbacks.matchAll(/\bset[A-Z]\w*(?=\()/g)) {
        const state = setter[3].toLowerCase() + setter.slice(4);
        context[setter] = (value) => {
          context[state] = typeof value === "function" ? value(context[state]) : value;
        };
      }
      vm.runInContext(stripTypeScriptTypes(`${parkedKeyHelper}\n${callbacks}
        globalThis.navigate = { handleCwdChange, handleSelectSession, handleNewSession, handleOpenSession, openWorkspaceView, closeWorkspaceView };
      `), context);
      // Run the actual hook cleanup with the outgoing mount's captured draft key.
      const makeCleanup = vm.runInContext(stripTypeScriptTypes(`((isNew, newSessionDraftKey) => {
        const sessionHookMountedRef = { current: true };
        const newSessionPromotedRef = { current: false };
        const sessionIdRef = { current: null };
        const dataRef = { current: null };
        const messagesRef = { current: [] };
        const entryIdsRef = { current: [] };
        const activeLeafIdRef = { current: null };
        const historyCursorRef = { current: null };
        const hasEarlierMessagesRef = { current: false };
        const getSessionViewSnapshot = () => null;
        const setSessionViewSnapshot = () => false;
        const deleteSessionViewSnapshot = () => {};
        ${hookSource.slice(cleanupStart, cleanupEnd)}
      })`), context);
      let mountedKey = context.sessionKey;
      let cleanup = makeCleanup(true, context.activeNewSessionDraftKeyRef.current);
      async function commit() {
        if (mountedKey !== context.sessionKey) {
          cleanup();
          mountedKey = context.sessionKey;
          const activeCwd = context.newSessionCwd ?? context.activeCwd;
          const key = context.selectedSession ? null : `new:${context.newSessionDraftId}:${activeCwd}`;
          context.activeNewSessionDraftKeyRef.current = key;
          cleanup = makeCleanup(!context.selectedSession, key);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }

      const draft = { value: "unsent project draft", images: [{ data: "aGVsbG8=", mimeType: "image/png" }] };
      draftStore.setDraft(context.activeNewSessionDraftKeyRef.current, draft);
      context.navigate.handleSelectSession({ ...session, cwd });
      await commit();
      context.navigate.handleNewSession("direct-return", cwd);
      await commit();
      assert.deepEqual(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), draft);
      context.navigate.handleSelectSession({ ...session, cwd });
      await commit();
      context.navigate.handleCwdChange("/other-project", "/other-project", "/other-project");
      await commit();
      context.navigate.handleCwdChange(cwd, cwd, cwd);
      await commit();
      assert.deepEqual(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), draft);
      response.resolve({ ok: true, json: async () => ({ sessions: [session] }) });
      await new Promise((resolve) => setImmediate(resolve));
      await commit();
      assert.equal(context.selectedSession.id, session.id);
      context.navigate.handleNewSession("after-auto-restore", cwd);
      await commit();
      assert.deepEqual(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), draft);
      // Real New project / New chat actions switch cwd without going through
      // handleCwdChange first. Preserve the outgoing unsent composer draft,
      // while a second explicit New in the very same cwd still means reset.
      const otherCwd = "/draft-other-project";
      const chatCwd = "/draft-chat";
      const projectDraft = { ...draft, files: [{ id: "file-1", name: "fixture.txt", size: 7, text: "fixture" }] };
      const otherDraft = { value: "", images: [], files: [{ id: "file-2", name: "second.txt", size: 6, text: "second" }] };
      const chatDraft = { value: "ordinary chat draft", images: [] };
      draftStore.setDraft(context.activeNewSessionDraftKeyRef.current, projectDraft);
      context.navigate.handleNewSession("new-other", otherCwd, "project");
      await commit();
      context.navigate.handleCwdChange(otherCwd, otherCwd, otherCwd, "project");
      await commit();
      assert.equal(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), null, "other project never inherits outgoing draft");
      assert.deepEqual(draftStore.getDraft(draftStore.parkedNewSessionDraftKey(cwd)), projectDraft);
      draftStore.setDraft(context.activeNewSessionDraftKeyRef.current, otherDraft);
      context.navigate.handleNewSession("new-chat", chatCwd, "chat");
      await commit();
      context.navigate.handleCwdChange(chatCwd, chatCwd, chatCwd, "chat");
      await commit();
      assert.equal(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), null, "ordinary chat never inherits outgoing project draft");
      assert.deepEqual(draftStore.getDraft(draftStore.parkedNewSessionDraftKey(otherCwd)), otherDraft);
      draftStore.setDraft(context.activeNewSessionDraftKeyRef.current, chatDraft);
      context.navigate.handleNewSession("return-project", cwd, "project");
      await commit();
      context.navigate.handleCwdChange(cwd, cwd, cwd, "project");
      await commit();
      assert.deepEqual(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), projectDraft);
      assert.deepEqual(draftStore.getDraft(draftStore.parkedNewSessionDraftKey(chatCwd)), chatDraft);
      context.navigate.handleNewSession("same-project-reset", cwd, "project");
      await commit();
      assert.equal(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), null, "same-scope explicit New remains a clean reset");
      draftStore.clearDraft(context.activeNewSessionDraftKeyRef.current);
      draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(cwd));
      draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(otherCwd));
      draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(chatCwd));
      // Delay an uncatalogued session detail response exactly as a team
      // workbench/notification click does, then use a newer navigation action.
      // Neither the late selection nor its URL/search target may steal focus.
      const oldSession = { id: "late-detail", cwd: "/previous-project", projectKey: "previous" };
      function startDelayedOpen(target = oldSession) {
        const gate = Promise.withResolvers();
        context.fetch = () => gate.promise;
        const pending = context.navigate.handleOpenSession(target.id, "old-entry");
        return async () => {
          gate.resolve({ ok: true, json: async () => ({ info: target }) });
          await pending;
          await commit();
        };
      }
      const finishNew = startDelayedOpen();
      context.navigate.handleNewSession("latest-new", cwd, "project");
      await commit();
      draftStore.setDraft(context.activeNewSessionDraftKeyRef.current, projectDraft);
      await finishNew();
      assert.equal(context.selectedSession, null, "older detail cannot replace newer fresh composer");
      assert.deepEqual(draftStore.getDraft(context.activeNewSessionDraftKeyRef.current), projectDraft);
      const finishSidebar = startDelayedOpen();
      context.navigate.handleSelectSession(session, false, "new-entry");
      await commit();
      await finishSidebar();
      assert.equal(context.selectedSession.id, session.id, "older detail cannot replace newer sidebar selection");
      assert.equal(context.searchTarget.entryId, "new-entry");
      const finishTeam = startDelayedOpen();
      context.navigate.openWorkspaceView("teams");
      await finishTeam();
      assert.equal(context.workspaceView, "teams", "older detail cannot close the chosen team workbench");
      assert.equal(context.selectedSession.id, session.id);
      const finishReturn = startDelayedOpen();
      context.navigate.closeWorkspaceView();
      await finishReturn();
      assert.equal(context.workspaceView, null);
      assert.equal(context.selectedSession.id, session.id, "older workbench detail cannot replace explicit return to conversation");
      const finishCwd = startDelayedOpen();
      context.navigate.handleCwdChange(otherCwd, otherCwd, otherCwd, "project");
      await commit();
      await finishCwd();
      assert.equal(context.selectedSession, null, "older detail cannot replace project navigation");
      const finishCurrent = startDelayedOpen();
      await finishCurrent();
      assert.equal(context.selectedSession.id, oldSession.id, "an actual latest open still succeeds");
      const latest = { id: "latest-detail", cwd: "/next-project", projectKey: "next" };
      const finishEarlier = startDelayedOpen();
      const finishLater = startDelayedOpen(latest);
      context.navigate.handleCwdChange(oldSession.cwd, oldSession.cwd, oldSession.projectKey, "project");
      await commit(); // passive sidebar hydration of the already selected row
      await finishLater();
      assert.equal(context.selectedSession.id, latest.id, "passive cwd hydration does not invalidate a new explicit open");
      await finishEarlier();
      assert.equal(context.selectedSession.id, latest.id, "two detail responses still obey latest explicit open");
      draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(cwd));
    });
  }
});
