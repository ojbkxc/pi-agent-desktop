import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const exec = promisify(execFile);
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const api = await jiti.import("../app/api/sessions/route.ts");
const searchApi = await jiti.import("../app/api/sessions/search/route.ts");
const reader = await jiti.import("./session-reader.ts");
const scanner = await jiti.import("./session-list-scanner.ts");
const worktree = await jiti.import("./worktree.ts");
const { groupByProject, projectRootIndex } = await jiti.import("./project-group.ts");
async function git(cwd, ...args) {
  return exec("git", ["-C", cwd, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
}
async function fixture(t) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "pixh-session-project-list-")));
  const agent = join(root, "agent");
  const repo = join(root, "repo");
  const linked = join(root, "repo-worktrees", "feature-one");
  const keys = ["PI_AGENT_HOME", "PI_CODING_AGENT_DIR", "HOME", "USERPROFILE", "PI_AGENT_INDEPENDENT_DEV", "NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV"];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { PI_AGENT_HOME: root, PI_CODING_AGENT_DIR: agent, HOME: root, USERPROFILE: root, PI_AGENT_INDEPENDENT_DEV: "0", NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV: "0" });
  reader.invalidateSessionListCache();
  scanner.resetSessionScanIndexForTests();
  worktree.invalidateProjectCache();
  t.after(async () => {
    reader.invalidateSessionListCache();
    scanner.resetSessionScanIndexForTests();
    worktree.invalidateProjectCache();
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(repo);
  await mkdir(join(root, "repo-worktrees"));
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "PIXH Fixture");
  await git(repo, "config", "user.email", "fixture@example.invalid");
  await git(repo, "config", "commit.gpgsign", "false");
  await git(repo, "config", "core.hooksPath", join(root, "no-hooks"));
  await writeFile(join(repo, "README.md"), "synthetic repository\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-m", "fixture");
  await git(repo, "worktree", "add", "-b", "feature/one", linked);
  async function transcript(id, cwd) {
    const dir = join(agent, "sessions", `--${id}--`);
    await mkdir(dir, { recursive: true });
    const timestamp = "2026-01-01T00:00:00.000Z";
    await writeFile(join(dir, `2026-01-01T00-00-00.000Z_${id}.jsonl`), [
      { type: "session", version: 3, id, timestamp, cwd },
      { type: "message", id: "entry", parentId: null, timestamp, message: { role: "user", content: [{ type: "text", text: "synthetic only" }], timestamp: Date.parse(timestamp) } },
    ].map(x => JSON.stringify(x)).join("\n") + "\n");
  }
  await transcript("main-session", repo);
  await transcript("worktree-session", linked);
  return { root, repo, linked, transcript, agent };
}
async function list(query = "") {
  const response = await api.GET(new Request(`http://localhost/api/sessions${query}`, { headers: { Host: "localhost" } }));
  assert.equal(response.status, 200);
  return (await response.json()).sessions;
}
const byId = (sessions, id) => sessions.find(session => session.id === id);

test("actual session catalogue projects canonical branch labels and worktree sidebar badges", async t => {
  const { repo } = await fixture(t);
  const sessions = await list("?force=1");
  const main = byId(sessions, "main-session");
  const linked = byId(sessions, "worktree-session");
  assert.equal(main.branch, "main");
  assert.equal(main.worktreeBranch, undefined);
  assert.equal(linked.branch, "feature/one");
  assert.equal(linked.worktreeBranch, "feature/one");
  assert.equal(linked.isWorktree, true);
  assert.equal(main.projectRoot, repo);
  assert.equal(linked.projectRoot, repo);
  const [group] = groupByProject(sessions);
  assert.deepEqual(group.branches, ["feature/one", "main"]);
  assert.equal(group.sessions.length, 2);
});

test("explicit refresh re-resolves actual Git branch changes immediately for summary and full lists, while normal cache stays cheap", async t => {
  const { linked } = await fixture(t);
  const before = byId(await list("?force=1"), "worktree-session");
  assert.equal(before.branch, "feature/one");
  await git(linked, "checkout", "--detach");
  assert.equal(byId(await list(), "worktree-session").branch, "feature/one", "ordinary warm list remains cached");
  const detached = byId(await list("?summary=1&force=1"), "worktree-session");
  assert.equal(detached.branch, undefined);
  assert.equal(detached.worktreeBranch, undefined);
  assert.equal(detached.isWorktree, true);
  assert.equal(byId(await list(), "worktree-session").branch, undefined, "subsequent full list must not restore stale ref");
  await git(linked, "checkout", "-b", "feature/two");
  const switched = byId(await list("?force=1"), "worktree-session");
  assert.equal(switched.branch, "feature/two");
  assert.equal(switched.worktreeBranch, "feature/two");
});

test("explicit refresh after a removed worktree retains project grouping; authoritative non-git/chats clear stale decorations", async t => {
  const { root, repo, linked } = await fixture(t);
  const old = byId(await list("?force=1"), "worktree-session");
  await git(repo, "worktree", "remove", linked);
  const removed = byId(await list("?force=1"), "worktree-session");
  assert.equal(removed.projectRoot, repo, "removed convention-named worktree stays under its main repo");
  assert.equal(removed.worktreeBranch, "feature-one", "retains existing inferred branch-name convention");
  assert.equal(removed.isWorktree, true);

  const plain = join(root, "plain");
  await mkdir(plain);
  const [nonGit] = await reader.attachSessionProjectInfo([{ ...old, cwd: plain }], { fresh: true });
  assert.equal(nonGit.projectRoot, plain);
  assert.equal(nonGit.branch, undefined);
  assert.equal(nonGit.worktreeBranch, undefined);
  assert.equal(nonGit.isWorktree, undefined);
  const [chat] = await reader.attachSessionProjectInfo([{ ...old, cwd: join(process.env.PI_CODING_AGENT_DIR, "chats", "fixture") }], { fresh: true });
  assert.equal(chat.workspaceKind, "chat");
  assert.equal(chat.projectRoot, undefined);
  assert.equal(chat.projectKey, undefined);
  assert.equal(chat.branch, undefined);
  assert.equal(chat.worktreeBranch, undefined);
  assert.equal(chat.isWorktree, undefined);
});

const uiApi = await jiti.import("../app/api/sessions/ui-state/route.ts");
async function changeUi(body) {
  const result = await uiApi.POST(new Request("http://localhost/api/sessions/ui-state", {
    method: "POST", headers: { Host: "localhost", "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  assert.equal(result.status, 200);
  return (await result.json()).state;
}
test("actual catalogue and UI-state routes treat equivalent non-git project spellings as one project", async t => {
  const f = await fixture(t);
  const root = join(f.root, "plain-project");
  const aliased = root + (process.platform === "win32" ? "\\" : "/");
  await mkdir(root);
  await f.transcript("plain-one", root);
  await f.transcript("plain-two", aliased);
  const sessions = (await list("?force=1")).filter(session => session.id.startsWith("plain-"));
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].projectKey, sessions[1].projectKey);
  const groups = groupByProject(sessions);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].projectRoot, root);
  assert.equal(groups[0].sessions.length, 2);
  assert.deepEqual(new Set(sessions.map(s => s.cwd)), new Set([root, aliased]), "actual session cwd stays unchanged");
  const canonical = groups[0].projectKey;
  const pinned = await changeUi({ action: "pin-project", projectKey: aliased, root: aliased, pinned: true });
  const repin = await changeUi({ action: "pin-project", projectKey: canonical, root, pinned: true });
  assert.equal(Object.keys(repin.projects).length, 1);
  assert.equal(repin.revision, pinned.revision, "same project pin must be idempotent across alias");
  assert.equal(Object.values(repin.projects)[0].pinnedAt, Object.values(pinned.projects)[0].pinnedAt);
  const archived = await changeUi({ action: "archive-project", projectKey: aliased, root: aliased, archived: true });
  const rearchive = await changeUi({ action: "archive-project", projectKey: canonical, root, archived: true });
  assert.equal(Object.keys(rearchive.archivedProjects).length, 1);
  assert.equal(rearchive.revision, archived.revision);
  const restored = await changeUi({ action: "archive-project", projectKey: canonical, root, archived: false });
  assert.equal(restored.archivedProjects, undefined);
  const unpinned = await changeUi({ action: "pin-project", projectKey: canonical, root, pinned: false });
  assert.deepEqual(unpinned.projects, {});
  const stored = JSON.parse(await readFile(join(f.agent, "pi-web-session-state.json"), "utf8"));
  assert.deepEqual(stored.projects, {});
});

test("legacy equivalent pins and archive identities project on GET without rewriting; explicit restore removes only that identity", async t => {
  const f = await fixture(t);
  const root = join(f.root, "plain");
  await mkdir(root);
  await f.transcript("one-plain", root);
  const session = (await list("?force=1")).find(row => row.id === "one-plain");
  const identity = projectRootIndex([session]);
  const alias = root + (process.platform === "win32" ? "\\" : "/");
  const old = {
    version: 1, revision: 5, sessions: {},
    projects: { [alias]: { pinnedAt: 1, root: alias }, [root]: { pinnedAt: 2, root }, "other": { pinnedAt: 3, root: f.repo } },
    archivedProjects: { [alias]: { archivedAt: 4, root: alias }, "other": { archivedAt: 5, root: f.repo } },
    projectNames: { [alias]: "Old label", other: "Keep" }, projectOrder: [alias, "other"],
    future: { preserve: true },
  };
  const path = join(f.agent, "pi-web-session-state.json");
  const bytes = JSON.stringify(old);
  await writeFile(path, bytes);
  const fromGet = (await (await uiApi.GET()).json()).state;
  assert.equal(fromGet.projects[alias].root, alias);
  assert.equal(fromGet.projects[alias].rootIdentity, session.projectKey);
  assert.equal(identity.rootFor(fromGet.projects[alias].rootIdentity, alias), root);
  assert.equal(await readFile(path, "utf8"), bytes, "metadata identity is a response-only view");
  const { normalizeSessionUiState } = await jiti.import("./session-ui-state-shared.ts");
  assert.equal(normalizeSessionUiState(fromGet).projects[alias].rootIdentity, undefined, "disk read ignores the projection");
  assert.equal(normalizeSessionUiState(fromGet, { includeRootIdentity: true }).projects[alias].rootIdentity, session.projectKey);
  const unpin = await changeUi({ action: "pin-project", projectKey: session.projectKey, root, pinned: false });
  assert.deepEqual(Object.keys(unpin.projects), ["other"]);
  const restore = await changeUi({ action: "archive-project", projectKey: session.projectKey, root, archived: false });
  assert.deepEqual(Object.keys(restore.archivedProjects), ["other"]);
  assert.equal(restore.archivedProjects.other.archivedAt, 5);
  const stored = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(stored.projects, { other: old.projects.other });
  assert.deepEqual(stored.projectNames, old.projectNames);
  assert.deepEqual(stored.future, old.future);
  assert.equal(stored.projects.other.rootIdentity, undefined);
});

test("actual content search uses canonical project labels and selection roots without rewriting original transcript paths", async t => {
  const f = await fixture(t);
  const root = join(f.root, "plain-project");
  const alias = root + (process.platform === "win32" ? "\\" : "/");
  await mkdir(root);
  await f.transcript("plain-one", root);
  await f.transcript("plain-two", alias);
  const catalogue = await list("?force=1");
  const response = await searchApi.GET(new Request("http://localhost/api/sessions/search?q=synthetic"));
  assert.equal(response.status, 200);
  const results = (await response.json()).results.filter(hit => hit.session.id.startsWith("plain-"));
  assert.equal(results.length, 2);
  for (const hit of results) {
    const row = byId(catalogue, hit.session.id);
    assert.equal(hit.projectName, "plain-project");
    assert.equal(hit.session.projectRoot, row.projectRoot);
    assert.equal(hit.session.projectKey, row.projectKey);
    assert.equal(hit.session.cwd, row.cwd);
    assert.equal(hit.session.path, row.path);
    assert.equal(hit.entryId, "entry");
  }
  assert.deepEqual(new Set(results.map(hit => hit.session.cwd)), new Set([root, alias]));
});
