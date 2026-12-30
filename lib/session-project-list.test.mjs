import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const exec = promisify(execFile);
const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true, moduleCache: false });
const api = await jiti.import("../app/api/sessions/route.ts");
const reader = await jiti.import("./session-reader.ts");
const scanner = await jiti.import("./session-list-scanner.ts");
const worktree = await jiti.import("./worktree.ts");
const { groupByProject } = await jiti.import("./project-group.ts");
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
  return { root, repo, linked };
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
