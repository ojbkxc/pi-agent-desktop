import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import test from "node:test";
import ts from "typescript";

const repo = fileURLToPath(new URL("../", import.meta.url));
const read = (path) => readFileSync(join(repo, path), "utf8");
const json = (path) => JSON.parse(read(path));
const matrix = json("docs/independent-compatibility-matrix.json");
const adr = read("docs/adr/0008-owned-workbench-rust-boundary.md");
const documentation = read("docs/independent-compatibility.md");

function visitSource(text, path, visit) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function walk(node) {
    visit(node);
    ts.forEachChild(node, walk);
  }
  walk(source);
}

function activeTestNames(text, path) {
  const names = [];
  visitSource(text, path, (node) => {
    // Match literal, active node:test calls: a skip/todo declaration cannot satisfy a gate.
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) ||
        !["test", "it"].includes(node.expression.text)) return;
    const [name, options] = node.arguments;
    if (!name || !ts.isStringLiteralLike(name)) return;
    if (options && ts.isObjectLiteralExpression(options) && options.properties.some((p) =>
      ts.isPropertyAssignment(p) && ["skip", "todo"].includes(p.name.getText().replace(/['"]/g, "")) &&
      p.initializer.kind !== ts.SyntaxKind.FalseKeyword)) return;
    names.push(name.text);
  });
  return names;
}

test("the capability matrix retains its named executable baseline regression cases and explicit future gates", () => {
  assert.equal(matrix.schemaVersion, 1);
  const required = ["session-settlement", "extension-model-permission", "worker-evidence",
    "workspace-isolation", "queue-results-acceptance", "local-remote-authority",
    "durable-recovery", "bounded-performance"];
  assert.deepEqual(matrix.capabilities.map((row) => row.id).sort(), required.sort());
  for (const row of matrix.capabilities) {
    assert.ok(["retained-ts", "partial"].includes(row.baseline), row.id);
    assert.ok(row.nextGate.trim().length > 30, row.id);
    assert.ok(row.evidence.length >= 2, row.id);
    assert.ok(documentation.includes(`| ${row.id} |`), row.id);
    for (const fixture of row.evidence) {
      assert.match(fixture.file, /^(lib|app|components|hooks)\/[A-Za-z0-9_./\[\]-]+\.test\.mjs$/);
      assert.ok(!fixture.file.split("/").includes(".."), fixture.file);
      assert.ok(activeTestNames(read(fixture.file), fixture.file).includes(fixture.test),
        `${row.id}: missing active regression "${fixture.test}" in ${fixture.file}`);
    }
  }
  assert.deepEqual(Object.keys(matrix.referenceRevisions).sort(), ["orca", "pi"]);
  for (const rev of Object.values(matrix.referenceRevisions)) {
    assert.match(rev, /^[0-9a-f]{40}$/);
    assert.ok(adr.includes(rev), `unpinned ADR reference: ${rev}`);
    assert.ok(documentation.includes(rev), `unpinned matrix documentation: ${rev}`);
  }
});

function isExternalTeamPackage(specifier) {
  return /^(?:npm:)?pi-team(?:[/@]|$)/.test(specifier) ||
    /(?:^|[:/])pi-team(?:\.git)?(?:[#@/]|$)/.test(specifier) && !specifier.startsWith(".");
}

function externalTeamImports(text, path) {
  // Parse files that may contain the package name, including escaped string literals.
  if (!text.includes("pi-team") && !/\\(?:u|x|\r?\n)/.test(text)) return [];
  const matches = [];
  const check = (literal) => {
    if (literal && ts.isStringLiteralLike(literal) && isExternalTeamPackage(literal.text)) {
      matches.push(literal.text);
    }
  };
  visitSource(text, path, (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      check(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      check(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      check(node.argument.literal);
    } else if (ts.isCallExpression(node) && (
      node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require") ||
      (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "require" && node.expression.name.text === "resolve")
    )) {
      check(node.arguments[0]);
    }
  });
  return matches;
}

test("the dependency guard detects external imports, type imports, reexports and package aliases without flagging local team adapters", () => {
  assert.deepEqual(externalTeamImports(`
    import { foo } from "pi-team";
    export type { Foo } from "pi-team/api";
    type X = import("pi-team").X;
    const lib = require("pi-team");
    const dyn = import("pi-team");
    const resolved = require.resolve("pi-team");
    import old = require("pi-team");
    import { createSubagentTeamHost } from "@/lib/pi-team-host";
    import { getLifecycle } from "./team-engine";
    // import "pi-team";
    const comment = "pi-team";
  `, "guard.ts"), ["pi-team", "pi-team/api", "pi-team", "pi-team", "pi-team", "pi-team", "pi-team"]);
  assert.deepEqual(externalTeamImports(String.raw`import "pi\u002dteam";`, "escaped.ts"), ["pi-team"]);
  assert.ok(isExternalTeamPackage("npm:pi-team@0.2.0"));
  assert.ok(isExternalTeamPackage("git+https://github.com/ojbkxc/pi-team.git#main"));
  assert.ok(!isExternalTeamPackage("./team-engine"));
});

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules" &&
        !["dist", "build", "target", "vendor"].includes(entry.name)) yield* sourceFiles(path);
    else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) &&
        !/\.(?:test|spec)\./.test(entry.name)) yield path;
  }
}

test("the independent boundary cannot silently restore the external pi-team package or import it in runtime source", () => {
  for (const path of ["package.json", "relay/package.json", "src-tauri/pi-agent-desktop-package.json"]) {
    const manifest = json(path);
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "overrides", "resolutions"]) {
      for (const [name, value] of Object.entries(manifest[section] ?? {})) {
        assert.ok(!isExternalTeamPackage(name) && !(typeof value === "string" && isExternalTeamPackage(value)),
          `${path}:${section} reintroduced ${name}`);
      }
    }
  }
  for (const [path, pkg] of Object.entries(json("package-lock.json").packages)) {
    assert.ok(!/(?:^|\/)node_modules\/pi-team(?:\/|$)/.test(path), path);
    for (const value of [pkg.name, pkg.resolved, pkg.version]) {
      assert.ok(typeof value !== "string" || !isExternalTeamPackage(value), `locked external package: ${path}`);
    }
  }
  const violations = [];
  for (const root of ["app", "components", "hooks", "lib", "desktop", "relay", "relay-shell", "scripts", "bin"]) {
    for (const path of sourceFiles(join(repo, root))) {
      const rel = relative(repo, path);
      for (const specifier of externalTeamImports(readFileSync(path, "utf8"), rel)) {
        violations.push(`${rel}: ${specifier}`);
      }
    }
  }
  assert.deepEqual(violations, [], "Runtime must use the owned team-engine");
});
