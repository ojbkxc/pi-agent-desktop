import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { projectRootIndex, resolveProjectSelection } from "../lib/project-group.ts";

// The fork moved custom-path validation into components/ProjectPicker.tsx
// (the extraction boundary guarded by fork-extractions.test.mjs). The
// validated-identity assertions therefore target the extraction, not this file.
test("custom cwd selection validates the path through ProjectPicker", async () => {
  const picker = await readFile(new URL("./ProjectPicker.tsx", import.meta.url), "utf8");
  assert.match(picker, /\/api\/cwd\/validate/);
});

test("default cwd is selected through the same validation as a custom path", async () => {
  const picker = await readFile(new URL("./ProjectPicker.tsx", import.meta.url), "utf8");
  const defaultStart = picker.indexOf("const handleDefaultCwd = useCallback");
  const defaultEnd = picker.indexOf("const handleCreateWorktree", defaultStart);
  const defaultSource = picker.slice(defaultStart, defaultEnd);
  assert.notEqual(defaultStart, -1);
  // The created folder is not a path the user typed, so it flows through the
  // same validation as a custom pick without being remembered as one.
  assert.match(defaultSource, /await commitCustomPath\(data\.cwd\)/);
});

// A repo subfolder opened as a project gets the parent repo in its worktree
// list; reverse-looking that list up must not pull the parent into the
// subfolder's project, or clicking the parent's group can never switch back.
test("worktree-list project lookup only applies to a top-level checkout", async () => {
  const sidebar = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
  // Both the sidebar's active row and the parent navigation now share this
  // resolver. Exercise the actual branch instead of requiring duplicate code.
  const lookups = sidebar.match(/resolveProjectSelection\(cwd, projectIdentity, worktreeState\)/g) ?? [];
  assert.equal(lookups.length, 2);
  const identity = projectRootIndex([]);
  const response = {
    forCwd: "/repo/nested", projectRoot: "/repo/nested", projectKey: "nested",
    isTopLevel: false, worktrees: [{ path: "/repo" }, { path: "/repo-linked" }],
  };
  assert.deepEqual(resolveProjectSelection("/repo", identity, response), { root: "/repo", key: "/repo" });
  assert.deepEqual(resolveProjectSelection("/repo-linked", identity, response), { root: "/repo-linked", key: "/repo-linked" });
  assert.deepEqual(resolveProjectSelection("/repo/nested", identity, response), { root: "/repo/nested", key: "nested" });
  const topLevel = { ...response, forCwd: "/repo", projectRoot: "/repo", projectKey: "repo", isTopLevel: true };
  assert.deepEqual(resolveProjectSelection("/repo-linked", identity, topLevel), { root: "/repo", key: "repo" });
});
