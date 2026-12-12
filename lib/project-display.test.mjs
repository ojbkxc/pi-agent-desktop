import assert from "node:assert/strict";
import test from "node:test";
import { getProjectDisplayName, getProjectDisplayNames } from "./project-display.ts";

test("keeps only the basename when project names are unique", () => {
  assert.equal(getProjectDisplayName("/work/pi-gui", ["/work/pi-gui", "/work/meetmemo"]), "pi-gui");
});

test("disambiguates duplicate project basenames with parent segments", () => {
  const projects = [
    "/Users/youcai/Common-File",
    "/Users/youcai/租车业务/Common-File",
    "/Users/youcai/AI/Common-File",
  ];
  assert.deepEqual(projects.map((path) => getProjectDisplayName(path, projects)), [
    "youcai/Common-File",
    "租车业务/Common-File",
    "AI/Common-File",
  ]);
});

test("keeps widening the suffix only while duplicates remain", () => {
  const projects = ["/a/team/app", "/b/team/app", "/c/other/app"];
  assert.deepEqual(projects.map((path) => getProjectDisplayName(path, projects)), [
    "a/team/app",
    "b/team/app",
    "other/app",
  ]);
});

test("normalizes Windows separators and trailing slashes", () => {
  assert.equal(
    getProjectDisplayName("C:\\work\\Pi\\", ["C:\\work\\Pi", "D:\\other\\Pi"]),
    "work/Pi",
  );
});

test("builds one resolved label per project path", () => {
  const names = getProjectDisplayNames(["/work/alpha", "/other/alpha"]);
  assert.deepEqual([...names.entries()], [
    ["/work/alpha", "work/alpha"],
    ["/other/alpha", "other/alpha"],
  ]);
});

test("counts normalized collisions but keeps original keys and input order", () => {
  const projects = [
    "/team/a",
    "team/a",
    "\\\\server\\share\\a\\",
    "C:\\work\\Pi\\",
    "C:/work/Pi",
    "D:/other/Pi",
    "///",
    "",
    "/其它/app",
  ];
  assert.deepEqual([...getProjectDisplayNames(projects)], [
    ["/team/a", "/team/a"],
    ["team/a", "team/a"],
    ["\\\\server\\share\\a\\", "share/a"],
    ["C:\\work\\Pi\\", "C:/work/Pi"],
    ["C:/work/Pi", "C:/work/Pi"],
    ["D:/other/Pi", "other/Pi"],
    ["///", "///"],
    ["", ""],
    ["/其它/app", "app"],
  ]);
});

test("resolves sparse and heavily colliding labels in a large catalog", () => {
  const paths = Array.from({ length: 2600 }, (_, i) => `/workspace/${i}/repo-${i}`);
  paths.push(...Array.from({ length: 200 }, (_, i) => `/teams/${i}/common/config`));
  const labels = getProjectDisplayNames(paths);

  assert.equal(labels.size, paths.length);
  assert.equal(labels.get("/workspace/2599/repo-2599"), "repo-2599");
  assert.equal(labels.get("/teams/0/common/config"), "0/common/config");
  assert.equal(labels.get("/teams/199/common/config"), "199/common/config");
});

test("a caller outside the project list still gets the shortest safe suffix", () => {
  assert.equal(getProjectDisplayName("/else/team/app", ["/a/team/app", "/b/team/app"]), "else/team/app");
});
