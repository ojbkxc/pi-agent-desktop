import assert from "node:assert/strict";
import test from "node:test";
import { canonicalProjectSessions, groupByProject, listAvailableProjectRoots, projectRootIndex, resolveProjectSelection } from "./project-group.ts";

function makeSession(overrides) {
  return {
    id: overrides.id ?? crypto.randomUUID(),
    path: overrides.path ?? `/sessions/${overrides.id ?? "x"}.jsonl`,
    cwd: overrides.cwd ?? "/repo",
    name: overrides.name,
    created: overrides.created ?? "2026-01-01T00:00:00.000Z",
    modified: overrides.modified ?? "2026-01-01T00:00:00.000Z",
    messageCount: overrides.messageCount ?? 1,
    firstMessage: overrides.firstMessage ?? "hi",
    parentSessionId: overrides.parentSessionId,
    projectRoot: overrides.projectRoot,
    worktreeBranch: overrides.worktreeBranch,
    ...overrides,
  };
}

test("groupByProject: empty input returns empty array", () => {
  assert.deepEqual(groupByProject([]), []);
});

test("groupByProject: sessions with same projectRoot collapse into one group", () => {
  const a = makeSession({ id: "a", cwd: "/repo", projectRoot: "/repo", modified: "2026-01-02T00:00:00.000Z" });
  const b = makeSession({ id: "b", cwd: "/repo-wt/feat", projectRoot: "/repo", modified: "2026-01-01T00:00:00.000Z" });
  const groups = groupByProject([a, b]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].projectRoot, "/repo");
  assert.equal(groups[0].sessions.length, 2);
});

test("groupByProject: sessions without projectRoot fall back to cwd", () => {
  const a = makeSession({ id: "a", cwd: "/orphan", modified: "2026-01-01T00:00:00.000Z" });
  const b = makeSession({ id: "b", cwd: "/orphan", projectRoot: undefined, modified: "2026-01-02T00:00:00.000Z" });
  const groups = groupByProject([a, b]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].projectRoot, "/orphan");
  assert.equal(groups[0].displayName, "orphan");
});

test("groupByProject: groups sorted by latestModified desc", () => {
  const a = makeSession({ id: "a", cwd: "/A", projectRoot: "/A", modified: "2026-01-01T00:00:00.000Z" });
  const b = makeSession({ id: "b", cwd: "/B", projectRoot: "/B", modified: "2026-01-05T00:00:00.000Z" });
  const c = makeSession({ id: "c", cwd: "/C", projectRoot: "/C", modified: "2026-01-03T00:00:00.000Z" });
  const groups = groupByProject([a, b, c]);
  assert.deepEqual(groups.map((g) => g.projectRoot), ["/B", "/C", "/A"]);
});

test("groupByProject: latestModified is the max across group sessions", () => {
  const old = makeSession({ id: "old", cwd: "/X", projectRoot: "/X", modified: "2025-12-01T00:00:00.000Z" });
  const mid = makeSession({ id: "mid", cwd: "/X", projectRoot: "/X", modified: "2026-02-01T00:00:00.000Z" });
  const fresh = makeSession({ id: "fresh", cwd: "/X", projectRoot: "/X", modified: "2026-06-01T00:00:00.000Z" });
  const [g] = groupByProject([old, fresh, mid]);
  assert.equal(g.latestModified, "2026-06-01T00:00:00.000Z");
});

test("groupByProject: running and unread sets are projected per-group", () => {
  const a = makeSession({ id: "a", cwd: "/A", projectRoot: "/A" });
  const b = makeSession({ id: "b", cwd: "/B", projectRoot: "/B" });
  const running = new Set(["a"]);
  const unread = new Set(["b"]);
  const groups = groupByProject([a, b], { runningIds: running, unreadIds: unread });
  const aGroup = groups.find((g) => g.projectRoot === "/A");
  const bGroup = groups.find((g) => g.projectRoot === "/B");
  assert.equal(aGroup.runningIds.has("a"), true);
  assert.equal(aGroup.runningIds.size, 1);
  assert.equal(aGroup.unreadIds.size, 0);
  assert.equal(bGroup.unreadIds.has("b"), true);
  assert.equal(bGroup.runningIds.size, 0);
});

test("groupByProject: worktree branches deduped and sorted", () => {
  const a = makeSession({ id: "a", cwd: "/repo", projectRoot: "/repo", worktreeBranch: "main" });
  const b = makeSession({ id: "b", cwd: "/repo-wt/feat", projectRoot: "/repo", worktreeBranch: "feat" });
  const c = makeSession({ id: "c", cwd: "/repo-wt/main", projectRoot: "/repo", worktreeBranch: "main" });
  const [g] = groupByProject([a, b, c]);
  assert.deepEqual(g.branches, ["feat", "main"]);
});

test("groupByProject: displayName is basename of projectRoot", () => {
  const a = makeSession({ id: "a", cwd: "/x/y/pi-web", projectRoot: "/x/y/pi-web" });
  const [g] = groupByProject([a]);
  assert.equal(g.displayName, "pi-web");
});

test("groupByProject: trailing slashes do not break basename", () => {
  const a = makeSession({ id: "a", cwd: "/x/y/pi-web/", projectRoot: "/x/y/pi-web/" });
  const [g] = groupByProject([a]);
  assert.equal(g.displayName, "pi-web");
});

test("groupByProject: root '/' falls back to full path", () => {
  const a = makeSession({ id: "a", cwd: "/", projectRoot: "/" });
  const [g] = groupByProject([a]);
  assert.equal(g.displayName, "/");
});

test("groupByProject: chat-workspace sessions never become projects", () => {
  const project = makeSession({ id: "project", cwd: "/repo", projectRoot: "/repo" });
  const chat = makeSession({
    id: "chat",
    cwd: "/agent/chat-workspace",
    projectRoot: "/agent/chat-workspace",
    workspaceKind: "chat",
  });

  const groups = groupByProject([project, chat]);

  assert.deepEqual(groups.map((group) => group.projectRoot), ["/repo"]);
});


test("available project inventory retains every active root independently of sidebar title matches", () => {
  const catalog = [
    makeSession({ id: "alpha", projectRoot: "/alpha", name: "needle", modified: "2026-01-02" }),
    makeSession({ id: "beta", projectRoot: "/beta", name: "unrelated", modified: "2026-01-03" }),
    makeSession({ id: "worktree", cwd: "/alpha-worktree", projectRoot: "/alpha", modified: "2026-01-04" }),
    makeSession({ id: "old", projectRoot: "/older", modified: "2026-01-01" }),
    makeSession({ id: "archived", projectRoot: "/archived", modified: "2026-01-06" }),
    makeSession({ id: "scheduled", projectRoot: "/scheduled", relation: { kind: "scheduled" }, modified: "2026-01-07" }),
    makeSession({ id: "chat", cwd: "/legacy-chat", workspaceKind: "chat" }),
    makeSession({ id: "legacy", cwd: "/legacy-chat", projectRoot: "/not-a-project" }),
    makeSession({ id: "server-chat-cwd", cwd: "/server-chat" }),
  ];
  const archives = new Set(["/archived"]);
  const pins = new Set(["/older", "/archived"]);
  const actual = listAvailableProjectRoots(catalog, "/server-chat", archives, pins);
  assert.deepEqual(actual, ["/older", "/alpha", "/beta"]);
  // A matching subset of the visible tree legitimately omits /beta and /older;
  // it must never be used to publish the workbench inventory.
  const matches = catalog.filter(session => session.name?.includes("needle"));
  assert.deepEqual(groupByProject(matches).map(g => g.projectRoot), ["/alpha"]);
  assert.deepEqual(listAvailableProjectRoots(catalog, "/server-chat", archives, pins), actual);
  assert.deepEqual(listAvailableProjectRoots(catalog.filter(s => s.id !== "beta"), "/server-chat", archives, pins), ["/older", "/alpha"]);
  assert.deepEqual(listAvailableProjectRoots(catalog, "/server-chat", new Set([...archives, "/alpha"]), pins), ["/older", "/beta"]);
});

test("server Windows identity merges observed spellings without using a case-folded identity as navigation path", () => {
  const root = "C:\\Repos\\Sample";
  const alias = "c:\\repos\\sample\\";
  const key = "c:\\repos\\sample";
  const first = makeSession({ id: "first", cwd: root, projectRoot: root, projectKey: key });
  const second = makeSession({ id: "second", cwd: alias, projectRoot: alias, projectKey: key });
  const legacy = makeSession({ id: "legacy", cwd: alias, projectRoot: alias, projectKey: undefined });
  const [group] = groupByProject([second, legacy, first]);
  assert.equal(group.projectKey, key);
  assert.equal(group.projectRoot, root);
  assert.equal(group.sessions.length, 3);
  assert.equal(groupByProject([first, second, legacy]).length, 1);
  assert.deepEqual(canonicalProjectSessions([first, second, legacy]).map(row => row.projectRoot), [root, root, root]);
  assert.equal(canonicalProjectSessions([first, second, legacy])[1].cwd, alias);
  assert.equal(projectRootIndex([first, second]).rootFor(key, alias), root);
  assert.deepEqual(listAvailableProjectRoots([first, second], null, new Set([alias]), new Set()), []);
  assert.deepEqual(listAvailableProjectRoots([first, second], null, new Set(), new Set([key])), [root]);
});

test("project selection preserves canonical observed root and key for legacy, checkout and root aliases", () => {
  const root = "/project";
  const alias = root + "/";
  const key = "project-key";
  const identity = projectRootIndex([
    makeSession({ cwd: root, projectRoot: root, projectKey: key }),
    makeSession({ cwd: alias, projectRoot: alias }),
    makeSession({ cwd: "/linked", projectRoot: root, projectKey: key }),
    makeSession({ cwd: alias, projectRoot: alias, projectKey: key }),
  ]);
  const checkout = { forCwd: alias, projectKey: key, projectRoot: alias, isTopLevel: true, worktrees: [{ path: "/new-linked" }] };
  for (const cwd of [root, alias, "/linked", "/new-linked"]) {
    assert.deepEqual(resolveProjectSelection(cwd, identity, checkout), { root, key });
  }
  assert.deepEqual(resolveProjectSelection("/new-linked", identity, { ...checkout, isTopLevel: false }), { root: "/new-linked", key: "/new-linked" });
  assert.deepEqual(resolveProjectSelection("/unknown", identity, null), { root: "/unknown", key: "/unknown" });
  assert.deepEqual(resolveProjectSelection(alias, identity, null), { root, key });
});
