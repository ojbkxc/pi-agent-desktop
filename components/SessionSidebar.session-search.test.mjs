import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { forkLocalePlugins, englishMessages } from "../lib/i18n/locale-plugins.ts";

const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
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

test("search messages is accessible without a hardware keyboard", () => {
  assert.match(source, /const \[contentSearch, setContentSearch\] = useState\(false\)/);
  assert.match(source, /sessionQuery\.trim\(\) && \(\s*<button[\s\S]*?className="sidebar-search-content"[\s\S]*?aria-pressed=\{contentSearch\}[\s\S]*?onClick=\{\(\) => setContentSearch\(!contentSearch\)\}/);
  assert.match(source, /e\.key === "Enter"[\s\S]{0,240}?setContentSearch\(true\)/);
  assert.match(source, /e\.key === "Escape"[\s\S]{0,240}?setContentSearch\(false\)/);
  assert.match(source, /className="sidebar-search-clear"[\s\S]{0,400}?setContentSearch\(false\)/);
  assert.match(englishMessages["sidebar.searchAllHint"], /Enter/);
  assert.deepEqual(forkLocalePlugins.map(({ messages }) => messages["sidebar.searchMessages"]),
    ["Search messages", "搜索对话内容", "搜尋對話內容"]);
});

test("clearing search restores title mode and leaves focus on the input", () => {
  assert.match(source, /ref=\{sessionSearchInputRef\}[\s\S]{0,360}?if \(!value\.trim\(\)\) setContentSearch\(false\)/);
  assert.match(source, /className="sidebar-search-clear"[\s\S]{0,400}?sessionSearchInputRef\.current\?\.focus\(\)/);
  assert.match(source, /enterKeyHint="search"/);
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
  assert.match(routeSource, /searchSessionContents\(searchable, query, request\.signal\)/);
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
