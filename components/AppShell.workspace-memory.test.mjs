import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createJiti } from "jiti";
import { getTabOpen, setTabOpenSession, setTabOpenNewSession, clearTabOpenSession } from "../lib/tab-session.ts";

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
    /useEffect\(\(\) => \{\s+if \(selectedSession\) \{[\s\S]*?setLastOpenSession\(projectKey, selectedSession\.id\);\s+setTabOpenSession\(selectedSession\.id\);\s+return;\s+\}[\s\S]*?const freshCwd = newSessionCwd \?\? \(newSessionDraftId !== "initial" \? activeCwd : null\);\s+if \(freshCwd\) setTabOpenNewSession\(freshCwd, undefined, newSessionDraftId\);\s+\}, \[activeCwd, newSessionCwd, newSessionDraftId, selectedSession\]\);/,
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
    callbackBody("handleSessionForkStarted", "handleSessionForked"),
    callbackBody("handleSessionForked", "handleContinueArtifact"),
  ].join("\n");
  const sidebarSource = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
  const sidebarSyncStart=sidebarSource.indexOf("  useEffect(() => {",sidebarSource.indexOf("  const lastSyncedCwdPropRef"));
  const sidebarSyncEnd=sidebarSource.indexOf("  // Load worktrees",sidebarSyncStart);
  const sidebarRestoreStart=sidebarSource.indexOf("  useEffect(() => {",sidebarSource.indexOf("  // Auto-select cwd and restore session"));
  const sidebarRestoreEnd=sidebarSource.indexOf("  // The worktree behind",sidebarRestoreStart);
  const sidebarEffects=stripTypeScriptTypes(sidebarSource.slice(sidebarSyncStart,sidebarSyncEnd)+sidebarSource.slice(sidebarRestoreStart,sidebarRestoreEnd));
  const deleteCallback = callbackBody("handleSessionDeleted", "handleOpenFile");
  const parkedKeyHelper = source.slice(source.indexOf("function closeTopLayerOnEscape"), source.indexOf("export function AppShell"));
  const hookSource = await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8");
  const cleanupStart = hookSource.indexOf("    return () => {", hookSource.indexOf("  // Load session on mount"));
  const cleanupEnd = hookSource.indexOf("    // eslint-disable-next-line", cleanupStart);

  for (const rememberedCwd of ["/draft-project", "/draft-project-worktree"]) {
    await t.test(`remembered session cwd: ${rememberedCwd}`, async (subtest) => {
      const cwd = "/draft-project";
      subtest.after(() => {
        for (const path of [cwd, "/draft-other-project", "/draft-chat", "/other-project"]) {
          draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(path));
        }
      });
      const session = { id: "remembered", cwd: rememberedCwd, projectKey: cwd };
      const response = Promise.withResolvers();
      const urls = [], tabValues = new Map();
      const tabStorage = { getItem:key=>tabValues.get(key)??null, setItem:(key,value)=>tabValues.set(key,value), removeItem:key=>tabValues.delete(key) };
      const context = vm.createContext({
        ...draftStore,
        crypto: globalThis.crypto,
        queueMicrotask,
        URLSearchParams,
        window: { location: { pathname: "/", search: "" } },
        router: { replace(url) { urls.push(url); } },
        clearTabOpenSession: id => clearTabOpenSession(id, tabStorage),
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
        workspaceRestoreTargetRef: { current: null },
        openSessionRequestRef: { current: 0 },
        pendingOpenSessionRef: { current: null },
        abandonInitialCwdRestore() {},
        selectedSessionIdRef: { current: null },
        selectedSessionForDeleteRef: { current: null },
        hydrateSelectedSession() {},
        console,
        refreshKey: 0,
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
      context.invalidateWorkspaceRestore = () => {
        context.workspaceRestoreTokenRef.current++;
        context.workspaceRestoreTargetRef.current = null;
      };
      for (const [setter] of (callbacks+deleteCallback).matchAll(/\bset[A-Z]\w*(?=\()/g)) {
        const state = setter[3].toLowerCase() + setter.slice(4);
        context[setter] = (value) => {
          context[state] = typeof value === "function" ? value(context[state]) : value;
        };
      }
      vm.runInContext(stripTypeScriptTypes(`${parkedKeyHelper}\n${callbacks}
        globalThis.navigate = { handleCwdChange, handleSelectSession, handleNewSession, handleOpenSession, openWorkspaceView, closeWorkspaceView, handleSessionForkStarted, handleSessionForked };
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
        context.selectedSessionIdRef.current = context.selectedSession?.id ?? null;
        context.selectedSessionForDeleteRef.current = context.selectedSession;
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
      // A real fork completion after the user opens a fresh composer must
      // keep the current draft and navigation, even though selected id is null.
      // Exercise the real handleFork callback with a deferred synthetic command
      // transport (no source files or backend fork execution).
      const forkHandlerSource = hookSource.slice(hookSource.indexOf("  const handleFork = useCallback"), hookSource.indexOf("  const handleNavigate = useCallback"));
      const forkDraft = { value: "forked entry", images: [] };
      context.bashRunningRef = { current: false };
      context.sessionIdRef = { current: latest.id };
      context.setForkingEntryId = () => {};
      context.onSessionForkStarted = context.navigate.handleSessionForkStarted;
      context.onSessionForked = context.navigate.handleSessionForked;
      context.addNotice = () => assert.fail("unexpected synthetic fork failure");
      context.t = value => value;
      vm.runInContext(stripTypeScriptTypes(`${forkHandlerSource}\nglobalThis.startHookFork = handleFork;`), context);
      function startFork(sourceId, childId, cancelled = false) {
        context.sessionIdRef.current = sourceId;
        const gate = Promise.withResolvers();
        context.sendAgentCommand = (sid, command) => {
          assert.equal(sid, sourceId);
          assert.equal(command.type, "fork");
          assert.equal(command.entryId, "fork-entry");
          return gate.promise;
        };
        const pending = context.startHookFork("fork-entry", forkDraft);
        return async () => {
          gate.resolve({ cancelled, newSessionId: childId });
          await pending;
          await commit();
        };
      }
      const forkSource = context.selectedSession.id;
      const finishFork = startFork(forkSource, "late-fork");
      context.navigate.handleNewSession("after-fork-new", cwd, "project");
      await commit();
      const currentDraftKey = context.activeNewSessionDraftKeyRef.current;
      draftStore.setDraft(currentDraftKey, projectDraft);
      const currentRestoreToken = context.workspaceRestoreTokenRef.current;
      await finishFork();
      assert.equal(context.selectedSession, null, "stale fork must not replace explicit New");
      assert.equal(context.activeNewSessionDraftKeyRef.current, currentDraftKey);
      assert.deepEqual(draftStore.getDraft(currentDraftKey), projectDraft);
      assert.equal(context.workspaceRestoreTokenRef.current, currentRestoreToken, "background fork must not invalidate newer restore");
      assert.deepEqual(draftStore.getDraft("late-fork"), forkDraft, "actual newly forked entry draft remains available by its child id");
      draftStore.clearDraft(currentDraftKey);
      context.navigate.handleSelectSession(latest);
      await commit();
      const finishSameSource = startFork(latest.id, "old-same-source");
      context.navigate.handleSelectSession(session);
      await commit();
      context.navigate.handleSelectSession(latest);
      await commit();
      await finishSameSource();
      assert.equal(context.selectedSession.id, latest.id, "returning to source does not revive older fork intent");
      const finishTeams = startFork(latest.id, "old-team-fork");
      context.navigate.openWorkspaceView("teams");
      await finishTeams();
      assert.equal(context.workspaceView, "teams");
      assert.equal(context.selectedSession.id, latest.id, "newer teams navigation wins over a waiting fork");
      const finishCancelled = startFork(latest.id, "cancelled-fork", true);
      await finishCancelled();
      assert.equal(draftStore.getDraft("cancelled-fork"), null);
      assert.equal(context.selectedSession.id, latest.id);
      const finishSide = startFork("side-source", "side-child");
      await finishSide();
      assert.equal(context.selectedSession.id, latest.id, "a non-main source cannot replace main selection");
      context.navigate.closeWorkspaceView();
      const finishOlderFork = startFork(latest.id, "old-before-detail");
      const newest = { id: "newest-open", cwd: "/newest-project", projectKey: "newest" };
      const finishNewest = startDelayedOpen(newest);
      await finishOlderFork();
      assert.equal(context.selectedSession.id, latest.id, "pending newer detail wins over older completed fork");
      await finishNewest();
      assert.equal(context.selectedSession.id, newest.id, "background fork cannot invalidate pending newer detail");
      context.navigate.handleSelectSession(latest);
      await commit();
      const finishNormal = startFork(latest.id, "normal-child");
      await finishNormal();
      assert.equal(context.selectedSession.id, "normal-child", "current-source fork still follows its child");
      assert.equal(context.selectedSession.cwd, latest.cwd);
      assert.deepEqual(draftStore.getDraft("normal-child"), forkDraft);
      // Unsolicited extension replacement has real source but no invented token.
      context.navigate.handleSessionForked("extension-child", "normal-child");
      await commit();
      assert.equal(context.selectedSession.id, "extension-child");
      context.navigate.handleSessionForked("foreign-extension", "foreign-source");
      await commit();
      assert.equal(context.selectedSession.id, "extension-child");
      // The real /clone handler uses the same admission before its actual
      // command await. Execute only that branch with synthetic transport.
      const cloneStart = hookSource.indexOf("  const handleBuiltinSlashCommand = useCallback");
      const cloneEnd = hookSource.indexOf("  }, [activeLeafId, addNotice, handleCompact", cloneStart);
      assert.ok(cloneStart >= 0 && cloneEnd > cloneStart);
      context.agentRunningRef = { current: false };
      context.appendedLeafRef = { current: null };
      context.activeLeafId = "clone-leaf";
      context.entryIdsRef = { current: ["clone-leaf"] };
      const notices = [];
      context.addNotice = notice => notices.push(notice);
      vm.runInContext(stripTypeScriptTypes(`${hookSource.slice(cloneStart, cloneEnd)}  });\nglobalThis.startHookClone = handleBuiltinSlashCommand;`), context);
      function startClone(sourceId, childId) {
        context.sessionIdRef.current = sourceId;
        const gate = Promise.withResolvers();
        context.sendAgentCommand = (sid, command) => {
          assert.equal(sid, sourceId);
          assert.equal(command.type, "clone");
          assert.equal(command.leafId, "clone-leaf");
          return gate.promise;
        };
        const pending = context.startHookClone("/clone");
        return async () => {
          gate.resolve({ cancelled: false, newSessionId: childId });
          const result = await pending;
          assert.equal(result.handled, true);
          assert.equal(result.error, undefined);
          await commit();
        };
      }
      const finishOldClone = startClone("extension-child", "old-clone");
      context.navigate.handleNewSession("after-clone-new", cwd, "project");
      await commit();
      const cloneDraftKey = context.activeNewSessionDraftKeyRef.current;
      draftStore.setDraft(cloneDraftKey, projectDraft);
      await finishOldClone();
      assert.equal(context.selectedSession, null);
      assert.deepEqual(draftStore.getDraft(cloneDraftKey), projectDraft);
      draftStore.clearDraft(cloneDraftKey);
      context.navigate.handleSelectSession(latest);
      await commit();
      const finishClone = startClone(latest.id, "normal-clone");
      await finishClone();
      assert.equal(context.selectedSession.id, "normal-clone");
      assert.ok(notices.every(notice => notice.type === "success"));
      // Sidebar DELETE keeps its original callback across await. Use a
      // separate lexical render context, while refs/setters still belong
      // to the live AppShell (ordinary delete responses only, no backend).
      function captureDelete() {
        const oldRender = vm.createContext({...context, selectedSession:context.selectedSession});
        vm.runInContext(stripTypeScriptTypes(`${deleteCallback}\nglobalThis.finishDelete = handleSessionDeleted;`),oldRender);
        return oldRender.finishDelete;
      }
      const deletionSource=context.selectedSession;
      const finishOldDelete=captureDelete();
      context.navigate.handleNewSession("after-delete-new",cwd,"project");
      await commit();
      const afterDeleteKey=context.activeNewSessionDraftKeyRef.current;
      draftStore.setDraft(afterDeleteKey,projectDraft);
      setTabOpenNewSession(cwd,tabStorage,"after-delete-new");
      const afterDeleteUrl=urls.at(-1);
      const restoreToken=context.workspaceRestoreTokenRef.current;
      finishOldDelete(deletionSource.id);
      await commit();
      assert.equal(context.selectedSession,null,"completed old delete cannot select another session");
      assert.equal(context.activeNewSessionDraftKeyRef.current,afterDeleteKey,"completed old delete cannot clear newer draft identity");
      assert.deepEqual(draftStore.getDraft(afterDeleteKey),projectDraft);
      assert.equal(urls.at(-1),afterDeleteUrl);
      assert.equal(context.workspaceRestoreTokenRef.current,restoreToken,"completed old delete cannot invalidate unrelated restore");
      assert.equal(getTabOpen(tabStorage).draftId,"after-delete-new");
      context.navigate.handleSelectSession(latest);
      await commit();
      const finishLateDelete=captureDelete();
      context.navigate.handleSelectSession(session);
      await commit();
      setTabOpenSession(session.id,tabStorage);
      const newSessionUrl=urls.at(-1);
      finishLateDelete(latest.id);
      await commit();
      assert.equal(context.selectedSession.id,session.id,"completed old delete cannot clear newer selected session");
      assert.equal(urls.at(-1),newSessionUrl);
      assert.equal(getTabOpen(tabStorage).sessionId,session.id);
      // If the user opens the target while its delete is in flight, the
      // completion should still clear that actual now-selected target.
      const finishOtherTarget=captureDelete();
      context.navigate.handleSelectSession(latest);
      await commit();
      setTabOpenSession(latest.id,tabStorage);
      finishOtherTarget(latest.id);
      await commit();
      assert.equal(context.selectedSession,null,"deleting currently selected target clears it even when initiated elsewhere");
      assert.equal(context.newSessionCwd,latest.cwd);
      assert.equal(getTabOpen(tabStorage),null);
      assert.equal(urls.at(-1),`?cwd=${encodeURIComponent(latest.cwd)}`);
      // Real pending workspace restore: a stale DELETE for another target must
      // not cancel it, but deletion of the exact remembered candidate must.
      context.navigate.handleSelectSession(latest);
      await commit();
      const backgroundDelete=captureDelete();
      const restoreGate=Promise.withResolvers();
      context.fetch=()=>restoreGate.promise;
      context.navigate.handleCwdChange(cwd,cwd,cwd,"project");
      await commit();
      assert.equal(context.workspaceRestoreTargetRef.current,session.id);
      const pendingToken=context.workspaceRestoreTokenRef.current;
      backgroundDelete(latest.id);
      assert.equal(context.workspaceRestoreTokenRef.current,pendingToken);
      restoreGate.resolve({ok:true,json:async()=>({sessions:[session]})});
      await new Promise(resolve=>setImmediate(resolve));
      await commit();
      assert.equal(context.selectedSession.id,session.id,"unrelated delete does not cancel actual pending restore");
      assert.equal(context.workspaceRestoreTargetRef.current,null);
      const deleteRemembered=captureDelete();
      context.navigate.handleSelectSession(latest);
      await commit();
      context.navigate.handleCwdChange(latest.cwd,latest.cwd,latest.projectKey,"project");
      await commit();
      const deletedGate=Promise.withResolvers();
      context.fetch=()=>deletedGate.promise;
      context.navigate.handleCwdChange(cwd,cwd,cwd,"project");
      await commit();
      assert.equal(context.workspaceRestoreTargetRef.current,session.id);
      const pendingDraftKey=context.activeNewSessionDraftKeyRef.current;
      deleteRemembered(session.id);
      assert.equal(context.workspaceRestoreTargetRef.current,null);
      deletedGate.resolve({ok:true,json:async()=>({sessions:[session]})});
      await new Promise(resolve=>setImmediate(resolve));
      await commit();
      assert.equal(context.selectedSession,null,"exact deleted candidate cannot resurrect from an in-flight catalogue");
      assert.equal(context.activeNewSessionDraftKeyRef.current,pendingDraftKey);
      // An uncatalogued detail can be in flight without having become the
      // selected session yet. Deleting exactly that target must fence the
      // old GET before it adopts a now-deleted session.
      const deletedDetail={id:"deleted-detail",cwd:"/deleted-detail-project",projectKey:"deleted-detail-project"};
      const finishDeletedDetail=startDelayedOpen(deletedDetail);
      draftStore.setDraft(pendingDraftKey,projectDraft);
      setTabOpenNewSession(cwd,tabStorage,"pending-fresh");
      const pendingDetailUrl=urls.at(-1);
      const finishDetailDelete=captureDelete();
      finishDetailDelete(deletedDetail.id);
      await finishDeletedDetail();
      assert.equal(context.selectedSession,null,"deleted detail target cannot resurrect via an older GET");
      assert.equal(context.activeNewSessionDraftKeyRef.current,pendingDraftKey);
      assert.deepEqual(draftStore.getDraft(pendingDraftKey),projectDraft);
      assert.equal(getTabOpen(tabStorage).draftId,"pending-fresh");
      assert.equal(urls.at(-1),pendingDetailUrl);
      // Deleting something else must not invalidate the current detail.
      const liveDetail={id:"live-detail",cwd:"/live-project",projectKey:"live-project"};
      const finishLiveDetail=startDelayedOpen(liveDetail);
      finishDetailDelete("unrelated-deleted-detail");
      await finishLiveDetail();
      assert.equal(context.selectedSession.id,liveDetail.id);
      const finishObsoleteDetail=startDelayedOpen(deletedDetail);
      const laterDetail={id:"latest-surviving-detail",cwd:"/latest-project",projectKey:"latest-project"};
      const finishLaterDetail=startDelayedOpen(laterDetail);
      finishDetailDelete(deletedDetail.id);
      await finishLaterDetail();
      await finishObsoleteDetail();
      assert.equal(context.selectedSession.id,laterDetail.id,"deleting an obsolete request target does not cancel a newer detail");
      // A cold Sidebar render may have a settled catalogue, a new parent
      // cwd prop, but still hold the null local cwd from before the prop-sync
      // effect. Both real effects run using that render's snapshot.
      const startupSession={id:"startup-session",cwd:"/startup-project",projectKey:"startup-project"};
      context.initialCwdRestoreAbandonedRef={current:false};
      context.setInitialCwdStatus=()=>{};
      context.setInitialCwdError=()=>{};
      vm.runInContext(stripTypeScriptTypes("{"+callbackBody("abandonInitialCwdRestore","invalidateWorkspaceRestore")
        +"\n globalThis.realAbandonInitialRestore=abandonInitialCwdRestore;}"),context);
      context.abandonInitialCwdRestore=context.realAbandonInitialRestore;
      const runSidebarRestore=(selectedCwdProp)=>{
        const cwdUpdates=[];
        const sidebar=vm.createContext({
          selectedCwd:null,selectedCwdProp,
          lastSyncedCwdPropRef:{current:null},restoredRef:{current:false},
          initialSessionId:startupSession.id,loading:false,skipInitialProjectSelection:false,
          selectedSessionId:null,allSessions:[startupSession],recentProjects:[startupSession.cwd],
          chatWorkspaceCwd:null,setSelectedCwd:value=>cwdUpdates.push(value),
          onSelectSession:context.navigate.handleSelectSession,onInitialRestoreDone:()=>{},
          useEffect:fn=>fn(),
        });
        vm.runInContext(sidebarEffects,sidebar);
        return cwdUpdates;
      };
      assert.deepEqual(runSidebarRestore(null),[startupSession.cwd],"ordinary no-action startup restores its linked session");
      await commit();
      assert.equal(context.selectedSession.id,startupSession.id);
      // Simulate another mount with the old link still waiting while the
      // user explicitly opens New. The startup effect may arrive afterwards.
      context.initialCwdRestoreAbandonedRef.current=false;
      context.navigate.handleNewSession("new-before-startup",cwd,"project");
      await commit();
      const startupDraftKey=context.activeNewSessionDraftKeyRef.current;
      const startupUrl=urls.at(-1);
      draftStore.setDraft(startupDraftKey,projectDraft);
      setTabOpenNewSession(cwd,tabStorage,"new-before-startup");
      assert.deepEqual(runSidebarRestore(cwd),[cwd],"catalogue arrival must not overwrite queued cwd prop synchronization");
      await commit();
      assert.equal(context.selectedSession,null,"late cold restore cannot replace explicit New");
      assert.equal(context.activeNewSessionDraftKeyRef.current,startupDraftKey);
      assert.deepEqual(draftStore.getDraft(startupDraftKey),projectDraft);
      assert.equal(getTabOpen(tabStorage).draftId,"new-before-startup");
      assert.equal(urls.at(-1),startupUrl);
      // An outdated render without the new prop must also respect the
      // synchronous parent admission fence, not queue its stale cwd.
      assert.deepEqual(runSidebarRestore(null),[]);
      await commit();
      assert.equal(context.selectedSession,null);
      assert.equal(context.activeNewSessionDraftKeyRef.current,startupDraftKey);
      draftStore.clearDraft(startupDraftKey);
      draftStore.clearDraft(pendingDraftKey);
      draftStore.clearDraft(afterDeleteKey);
      draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(cwd));
      for (const id of ["late-fork", "old-same-source", "old-team-fork", "side-child", "old-before-detail", "normal-child"]) draftStore.clearDraft(id);
      draftStore.clearDraft(draftStore.parkedNewSessionDraftKey(cwd));
    });
  }
});

// Each browser realm has its own draft-store module and sessionStorage, while
// localStorage is shared. Invoke the actual New callback to park/resume drafts.
test("two tabs park fresh drafts in the same project without borrowing one another's text or attachments", async () => {
  const originalWindow=Object.getOwnPropertyDescriptor(globalThis,"window");
  const localValues=new Map();
  const storage=values=>({
    get length(){return values.size;},key(i){return [...values.keys()][i]??null;},
    getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key),
  });
  const localStorage=storage(localValues);
  const cwd="/two-tabs/project",other="/two-tabs/other";
  const callbacks=callbackBody("handleNewSession","handleProjectsChange");
  const helperStart=source.indexOf("function closeTopLayerOnEscape");
  const helperEnd=source.indexOf("export function AppShell");
  const helpers=helperStart===-1?"":source.slice(helperStart,helperEnd);
  const wait=()=>new Promise(resolve=>setTimeout(resolve,300));
  async function tab(tabValues, name, initialCwd=cwd){
    const sessionStorage=storage(tabValues);
    const browserWindow=Object.assign(new EventTarget(),{localStorage,sessionStorage});
    Object.defineProperty(globalThis,"window",{configurable:true,value:browserWindow});
    const store=await createJiti(import.meta.url,{moduleCache:false}).import("../lib/draft-store.ts");
    const context=vm.createContext({
      ...store,window:{location:{pathname:"/",search:""}},router:{replace(){}},
      useCallback:fn=>fn,abandonInitialCwdRestore(){},invalidateWorkspaceRestore(){},
      openSessionRequestRef:{current:0},activeNewSessionDraftKeyRef:{current:`new:${name}-initial:${initialCwd}`},
      selectedSessionForDeleteRef:{current:null},branchLeafChangeFnRef:{current:null},
      chatWorkspaceCwd:null,activeCwd:initialCwd,newSessionCwd:initialCwd,selectedSession:null,
      newSessionWorkspaceKind:"project",isMobile:false,sessionKey:0,
    });
    for(const [setter] of callbacks.matchAll(/\bset[A-Z]\w*(?=\()/g)){
      const state=setter[3].toLowerCase()+setter.slice(4);
      context[setter]=value=>{context[state]=typeof value==="function"?value(context[state]):value;};
    }
    vm.runInContext(stripTypeScriptTypes(`${helpers}\n${callbacks}\nglobalThis.newSession=handleNewSession;`),context);
    const makeActive=()=>Object.defineProperty(globalThis,"window",{configurable:true,value:browserWindow});
    return {store,context,makeActive,hide(){makeActive();browserWindow.dispatchEvent(new Event("pagehide"));},open(id,path){makeActive();context.newSession(id,path,"project");},
      key:()=>context.activeNewSessionDraftKeyRef.current};
  }
  try {
    const aValues=new Map(),bValues=new Map();
    const a=await tab(aValues,"a");
    const aDraft={value:"tab A draft",images:[{data:"YWJj",mimeType:"image/png"}],files:[{id:"file-a",name:"a.txt",size:1,text:"a"}]};
    a.store.setDraft(a.key(),aDraft);
    a.open("a-other",other);
    await wait();
    const aStoredSnapshot=new Map(aValues); // browser Duplicate Tab copies sessionStorage once
    const b=await tab(bValues,"b",other);
    b.open("b-first",cwd);
    assert.equal(b.store.getDraft(b.key()),null,"fresh unrelated tab must not resume A's parked draft");
    const bDraft={value:"tab B draft",images:[],files:[{id:"file-b",name:"b.txt",size:1,text:"b"}]};
    b.store.setDraft(b.key(),bDraft);
    b.open("b-other",other);
    await wait();
    a.open("a-return",cwd);
    assert.deepEqual(a.store.getDraft(a.key()),aDraft,"live A retains its own file attachment and text");
    await wait();
    b.open("b-return",cwd);
    assert.deepEqual(b.store.getDraft(b.key()),bDraft,"live B retains its own attachment despite A's clear");
    await wait();
    // A duplicated tab has a copy of the earlier snapshot, but not a shared
    // mutable sessionStorage namespace. Its restored text is legitimate.
    const duplicate=await tab(aStoredSnapshot,"duplicate",other);
    duplicate.open("duplicate-return",cwd);
    assert.deepEqual(duplicate.store.getDraft(duplicate.key()),{value:aDraft.value,images:aDraft.images});
    await wait();
    // Live A parks again, then reloads in the same tab. File content remains
    // in page memory only; persisted text/image survive the page boundary.
    a.open("a-other-again",other);
    // A real navigation callback may park immediately before same-tab reload.
    // Dispatch the lifecycle event without waiting for the debounce.
    a.hide();
    const reload=await tab(aValues,"a-reloaded",other);
    reload.open("a-resumed",cwd);
    assert.deepEqual(reload.store.getDraft(reload.key()),{value:aDraft.value,images:aDraft.images});
    await wait();
    assert.equal([...localValues.values(),...aValues.values(),...bValues.values()].some(raw=>raw.includes('"text":"a"')||raw.includes('"text":"b"')),false);
  }finally{
    if(originalWindow)Object.defineProperty(globalThis,"window",originalWindow);
    else delete globalThis.window;
  }
});
