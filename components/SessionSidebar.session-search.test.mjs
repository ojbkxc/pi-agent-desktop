import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { forkLocalePlugins, englishMessages } from "../lib/i18n/locale-plugins.ts";

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const controls = await readFile(new URL("./SidebarSearchControls.tsx", import.meta.url), "utf8");
const navigation = await readFile(new URL("../lib/sidebar-navigation.ts", import.meta.url), "utf8");
const heading = await readFile(new URL("./SidebarSectionHeading.tsx", import.meta.url), "utf8");
const searchSource = await readFile(new URL("./SessionSearch.tsx", import.meta.url), "utf8");
const routeSource = await readFile(new URL("../app/api/sessions/search/route.ts", import.meta.url), "utf8");

// The full-text session search was fully implemented upstream (component + API
// route) but the fork's rewritten sidebar never mounted it, so the feature sat
// unreachable: the search box only filtered project-tree titles. These pins keep
// the wiring attached — a merge that drops the import or the wrapper brings back
// a search box that silently searches nothing.
test("the sidebar mounts the content-search wrapper around the project tree", () => {
  assert.match(source, /import \{ SessionSearch \} from "\.\/SessionSearch"/);
  assert.match(source, /<SessionSearch\s+open=\{contentSearch\}/);
  assert.match(source, /query=\{sessionQuery\}/);
  assert.match(source, /onSelectSession=\{handleSelectSessionFromList\}/);
  // The tree must stay the wrapper's child, not a sibling the results replace.
  const treeStart = source.indexOf("<SessionSearch");
  const treeEnd = source.indexOf("onScroll={handleListScroll}", treeStart);
  const treeMarkup = source.slice(treeStart, treeEnd);
  assert.match(treeMarkup, /ref=\{listScrollRef\}/);
  assert.match(treeMarkup, /className="sidebar-project-tree"/);
  assert.match(treeMarkup, /role="tree"/);
  assert.ok(
    treeMarkup.includes('aria-label={`${t("sidebar.chats")} / ${t("sidebar.projects")}`}'),
    "the tree label names both the chat and project sections",
  );
});

test("search scopes are explicit and accessible without a hardware keyboard", () => {
  assert.match(source, /const \[contentSearch, setContentSearch\] = useState\(false\)/);
  assert.match(source, /<SidebarSearchControls[\s\S]*?query=\{sessionQuery\}[\s\S]*?contentSearch=\{contentSearch\}[\s\S]*?onContentSearchChange=\{setContentSearch\}/);
  assert.match(controls, /className="sidebar-search-titles"\s*aria-pressed=\{!contentSearch\}/);
  assert.match(controls, /className="sidebar-search-content"\s*aria-pressed=\{contentSearch\}\s*onClick=\{\(\) => onContentSearchChange\(true\)\}/);
  assert.match(controls, /event\.key === "Enter"[\s\S]{0,240}?onContentSearchChange\(true\)/);
  assert.match(controls, /if \(event\.key === "Escape"\) \{[\s\S]*?if \(!contentSearch && !query && event\.currentTarget\.closest\('#session-sidebar\[aria-modal="true"\]'\)\) return;[\s\S]*?if \(contentSearch\) onContentSearchChange\(false\)/);
  assert.match(englishMessages["sidebar.searchAllHint"], /Enter/);
  assert.deepEqual(forkLocalePlugins.map(({ messages }) => messages["sidebar.searchMessages"]),
    ["Search messages", "搜索对话内容", "搜尋對話內容"]);
});

test("clearing search restores title mode and leaves focus on the input", () => {
  assert.match(controls, /ref=\{inputRef\}[\s\S]{0,360}?if \(!value\.trim\(\)\) onContentSearchChange\(false\)/);
  assert.match(controls, /const clear = \(\) => \{[\s\S]*?onContentSearchChange\(false\);\s*inputRef\.current\?\.focus\(\)/);
  assert.match(controls, /enterKeyHint="search"/);
});

test("keyboard navigation connects search results and every section header", () => {
  assert.equal((source.match(/<SidebarSectionHeading\b/g)??[]).length,4);
  assert.match(heading, /onKeyDown=\{\(event\) => handleSidebarTreeKeyDown\(event/);
  assert.match(heading, /role="treeitem"/);
  assert.match(controls, /focusFirstSidebarResult\(event.currentTarget, contentSearch\)/);
  assert.match(searchSource, /data-sidebar-search-result\s*onKeyDown=\{handleSidebarSearchResultKey\}/);
  assert.match(navigation, /event\.key === "Escape"[\s\S]*?event.preventDefault\(\)/);
});

test("search statuses are not suppressed by an aria-busy ancestor", () => {
  assert.match(searchSource, /role="status"/);
  assert.doesNotMatch(searchSource, /aria-busy/);
});

test("selecting a result carries the entry id so the chat can jump to the match", () => {
  // SessionSearch hands (session, entryId, blockIndex) to the sidebar, which
  // forwards them to AppShell.handleSelectSession -> setSearchTarget.
  assert.match(searchSource, /onSelectSession\(session, entryId, blockIndex\)/);
  assert.match(source, /onSelectSession\(s, false, entryId, blockIndex\)/);
  assert.match(routeSource, /searchSessionContents\(sessions, query, request\.signal\)/);
});

test("content-search rows label chats without exposing the hidden workspace path", () => {
  assert.match(
    searchSource,
    /title=\{session\.workspaceKind === "chat" \? t\("sidebar\.chats"\) : session\.cwd\}/,
  );
  assert.match(
    searchSource,
    /\{session\.workspaceKind === "chat" \? t\("sidebar\.chats"\) : session\.cwd\}/,
  );
  assert.match(englishMessages["sidebar.chats"], /Chats/);
});


test("sidebar search projection cannot narrow the app's active project inventory", () => {
  assert.match(source, /const availableProjectRoots = useMemo\(\(\) =>\s*listAvailableProjectRoots\(allSessions, chatWorkspaceCwd, archivedProjectRoots, pinnedProjects\),\s*\[allSessions, chatWorkspaceCwd, archivedProjectRoots, pinnedProjects\]\)/);
  assert.match(source, /onProjectsChange\?\.\(availableProjectRoots\);\s*\}, \[availableProjectRoots, onProjectsChange\]\)/);
  assert.doesNotMatch(source, /onProjectsChange\?\.\(projectRoots\)/);
});

test("fresh content search scope and manually retried error are distinct", () => {
  assert.match(searchSource, /!open \|\| !search \? children : <ActiveSessionSearch key=\{search\}/);
  assert.match(searchSource, /controller\.abort\(\);\s*\};\s*\}, \[search, attempt\]\)/);
  assert.match(searchSource, /if \(!controller\.signal\.aborted\) setState\(\{ response: data \}\)/);
  assert.match(searchSource, /\{failed && \(\s*<button[\s\S]*?data-sidebar-search-retry[\s\S]*?setAttempt\(\(current\) => current \+ 1\)/);
  assert.match(navigation, /"\[data-sidebar-search-result\], \[data-sidebar-search-retry\]"/);
});

test("catalog recovery is shared by all navigation modes and distinguishes a retained list", () => {
  const status = source.indexOf("data-sidebar-list-status");
  const viewport = source.indexOf("<SidebarNavigationViewport>");
  assert.ok(status >= 0 && status < viewport, "recovery cannot disappear when Projects folds or content search replaces the tree");
  assert.match(source.slice(status, viewport), /role="status"/);
  assert.match(source.slice(status, viewport), /hasLoadedSessionList \? "sidebar.listRefreshFailed" : "sidebar.loadFailed"/);
  assert.match(source.slice(status, viewport), /if \(event.detail === 0\) focusSidebarSearchInput\(event.currentTarget\);\s*void loadSessions\(true, true\)/);
  assert.match(source, /const stillCurrent = \(\) => loadId === sessionLoadIdRef.current\s*&& catalogueRevision ===/);
  assert.match(source, /if \(!stillCurrent\(\)\) return;\s*\/\/[^\n]*\n\s*if \(!Array.isArray\(data\?\.sessions\)\)/);
  assert.match(source, /setHasLoadedSessionList\(true\);\s*setError\(null\)/);
  assert.match(source, /hasLoadedSessionList && !loading && !error && chatFamilies.length === 0/);
  assert.match(source, /hasLoadedSessionList && !loading && !error && <div className="sidebar-project-tree-empty">/);
  for (const key of ["sidebar.loadingConversations", "sidebar.listRefreshFailed"]) {
    const translations = forkLocalePlugins.map(({ messages }) => messages[key]);
    assert.equal(translations.length, 3);
    assert.ok(translations.every(text => typeof text === "string" && text.trim()));
    assert.equal(new Set(translations).size, 3);
  }
});

test("local project-aware matching retains family evidence while suppressing hidden worker-only search rows", () => {
  assert.match(source,/filterSidebarConversationFamilies\(treeSessions, sessionQuery,/);
  assert.match(source,/\.filter\(group => !trimmedSessionQuery \|\| group.sessions.some\(session => !isHiddenRelation\(session.relation\)\)\)/);
  assert.match(source,/\.filter\(node => !trimmedSessionQuery \|\| !isHiddenRelation\(node.session.relation\)\)/);
  assert.match(source,/getProjectDisplayNames\(availableProjectRoots\)/);
  assert.match(source,/projectDisplayNames.get\(projectRoot\)[\s\S]*?getProjectDisplayName\(projectRoot, availableProjectRoots\)/);
  assert.match(navigation,/localQuery \? rows.find\(row => row.classList.contains\("session-item"\)\) : rows\[0\]/);
  assert.deepEqual(forkLocalePlugins.map(({messages})=>messages["sidebar.searchTitles"]),["Titles & projects","标题与项目","標題與專案"]);
  assert.deepEqual(forkLocalePlugins.map(({messages})=>messages["sidebar.searchSessions"]),["Search conversations or projects…","搜索会话或项目…","搜尋對話或專案…"]);
});
