import assert from "node:assert/strict";
import test from "node:test";
import { chatWorkspaceHeader } from "./chat-workspace-header.ts";

const root = "/apps/customer-a/site";
const other = "/apps/customer-b/site";
const linked = "/worktrees/site-feature";
const snapshot = {
  forCwd: root,
  projectRoot: root,
  isGit: true,
  currentWorktreePath: root,
  worktrees: [
    { path: root, branch: "main" },
    { path: linked, branch: "feature/redesign" },
  ],
};

test("disambiguates same-name projects, including a fresh composer", () => {
  const roots = [root, other];
  assert.deepEqual(chatWorkspaceHeader(root, undefined, roots, "available", snapshot), {
    projectLabel: "customer-a/site", branchState: "branch", branch: "main",
  });
  assert.deepEqual(chatWorkspaceHeader(other, undefined, roots, "available", snapshot), {
    projectLabel: "customer-b/site", branchState: "unknown",
  });
});

test("opening a sidebar checkout does not relabel an existing session's execution branch", () => {
  assert.deepEqual(chatWorkspaceHeader(linked, root, [root], "available", snapshot), {
    projectLabel: "site", branchState: "branch", branch: "feature/redesign",
  });
  assert.equal(chatWorkspaceHeader("/vanished/site", root, [root], "unknown", snapshot).branchState, "unknown");
});

test("reports a missing/unreadable workspace without showing its last known branch", () => {
  for (const state of ["missing", "not-directory", "unreadable"]) {
    assert.deepEqual(chatWorkspaceHeader(root, root, [root], state, snapshot), {
      projectLabel: "site", branchState: "unavailable",
    });
  }
});

test("distinguishes a detached commit from no branch evidence", () => {
  const detached = { ...snapshot, worktrees: [{ path: root, branch: null }] };
  assert.equal(chatWorkspaceHeader(root, root, [root], "available", detached).branchState, "detached");
  assert.equal(chatWorkspaceHeader(root, root, [root], "available", { ...detached, isGit: false }).branchState, "unknown");
});

test("matches Windows checkout paths and accepts a server-canonicalized path", () => {
  const windows = {
    projectRoot: "C:\\Work\\Project",
    forCwd: "C:\\Work\\Project",
    currentWorktreePath: "C:/work/project",
    isGit: true,
    worktrees: [{ path: "C:\\Work\\Project", branch: "win" }],
  };
  assert.deepEqual(chatWorkspaceHeader("c:/WORK/project", undefined, ["C:\\Work\\Project"], "available", windows), {
    projectLabel: "Project", branchState: "branch", branch: "win",
  });
});

test("matches a repo subdirectory when it was directly probed, not a lookalike prefix", () => {
  const subdir = `${linked}/packages/web`;
  assert.equal(chatWorkspaceHeader(subdir, root, [root], "available", {
    ...snapshot, forCwd: subdir, currentWorktreePath: null,
  }).branch, "feature/redesign");
  const similar = `${linked}-copy/packages/web`;
  assert.equal(chatWorkspaceHeader(similar, root, [root], "available", {
    ...snapshot, forCwd: similar, currentWorktreePath: null,
  }).branchState, "unknown");
});
