import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import ts from "typescript";

// The desktop app must only install updates the Tauri updater plugin has
// verified against the bundled public key: a signed, full package. There is no
// fallback that downloads an installer some other way, because nothing else
// checks the signature. check() is imported inside the function, so this pins
// the guarantee at the source level rather than with a mocked plugin.
const source = readFileSync(new URL("./desktop-updater.ts", import.meta.url), "utf8");
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:])\/\/.*$/gm, "$1");

// Parse every module-loading site, including computed imports and re-exports.
function moduleLoads(text) {
  const tree = ts.createSourceFile("module.ts", text, ts.ScriptTarget.Latest, true);
  const statics = [], dynamics = [], unexpected = [];
  function walk(node) {
    if (ts.isImportDeclaration(node)) {
      const names = node.importClause?.namedBindings;
      statics.push({
        module: node.moduleSpecifier.text,
        named: names && ts.isNamedImports(names) ? names.elements.map((item) => item.name.text) : [],
        typeOnly: node.importClause?.isTypeOnly ?? false,
        defaultImport: node.importClause?.name?.text ?? null,
      });
    }
    if (ts.isImportEqualsDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier)) {
      unexpected.push(node.getText(tree));
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0];
        if (!argument || !ts.isStringLiteral(argument) || node.arguments.length !== 1) {
          unexpected.push(node.getText(tree));
        } else {
          let owner = node.parent;
          while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
          dynamics.push({ module: argument.text, owner: owner?.name?.text ?? null });
        }
      }
      if (ts.isIdentifier(node.expression) && node.expression.text === "require") unexpected.push(node.getText(tree));
    }
    ts.forEachChild(node, walk);
  }
  walk(tree);
  return { statics, dynamics, unexpected };
}

test("only the dependency-free edition policy is static, exactly the two Tauri plugins are lazy", () => {
  const imports = moduleLoads(source);
  assert.deepEqual(imports.statics, [{
    module: "./edition-mode", named: ["isIndependentDevelopment"], typeOnly: false, defaultImport: null,
  }]);
  assert.deepEqual(imports.dynamics.sort((a, b) => a.module.localeCompare(b.module)), [
    { module: "@tauri-apps/plugin-process", owner: "installLatestDesktopRelease" },
    { module: "@tauri-apps/plugin-updater", owner: "installLatestDesktopRelease" },
  ]);
  assert.deepEqual(imports.unexpected, []);
  const policy = readFileSync(new URL("./edition-mode.ts", import.meta.url), "utf8");
  assert.deepEqual(moduleLoads(policy), { statics: [], dynamics: [], unexpected: [] });
  // The security decision reads only the public compile-time/runtime markers.
  assert.match(policy, /export function isIndependentDevelopment\(\): boolean/);
  const envReads = [...policy.matchAll(/process\.env\.([A-Z_]+)/g)].map((match) => match[1]).sort();
  assert.deepEqual(envReads, ["NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV", "PI_AGENT_INDEPENDENT_DEV"]);
  assert.doesNotMatch(policy, /\b(?:fetch|invoke|exec|spawn|open|require)\s*\(/);
  const gate = code.indexOf("if (isIndependentDevelopment())");
  const desktopGate = code.indexOf("if (!isTauriDesktop())");
  const firstImport = code.indexOf('import("@tauri-apps/plugin-updater")');
  assert.ok(gate >= 0 && gate < desktopGate && desktopGate < firstImport);
});

test("no download or install path bypasses the updater plugin", () => {
  for (const forbidden of [
    /node:(?:https?|child_process|fs)/,
    /\bchild_process\b/,
    /\b(?:exec|spawn|execFile)\s*\(/,
    /@tauri-apps\/plugin-(?:http|shell|opener|fs|upload)/,
    /\bopenUrl\b|\bopen\s*\(/,
    /\bwindow\.location\b/,
    /\bXMLHttpRequest\b/,
    /\binvoke\s*\(/,
    /\.(?:exe|msi|dmg|AppImage|deb|rpm)\b/,
  ]) {
    assert.doesNotMatch(code, forbidden);
  }
});

test("fetch is used only to read the proxy setting, never to download a package", () => {
  const fetches = [...code.matchAll(/\bfetch\s*\(\s*([^,)]+)/g)].map((match) => match[1].trim());
  assert.deepEqual(fetches, ['"/api/network-proxy"']);
  assert.match(code, /data\.activeProxy/);
  assert.match(code, /AbortSignal\.timeout\(/);
});

test("installation goes through the verified update object, and only after check() found one", () => {
  assert.match(code, /const\s+update\s*=\s*await\s+check\(/);
  assert.match(code, /if\s*\(\s*!update\s*\)\s*return\s*\{\s*installed:\s*false\s*\}/);
  const installs = [...code.matchAll(/\.(downloadAndInstall|install|download)\s*\(/g)].map((match) => match[1]);
  assert.deepEqual(installs, ["downloadAndInstall"]);
  assert.match(code, /await\s+update\.downloadAndInstall\(/);
  // Relaunch only after the install has resolved.
  assert.ok(code.indexOf("update.downloadAndInstall(") < code.indexOf("await relaunch()"));
});

test("it refuses outside the packaged desktop app instead of falling back", () => {
  assert.match(code, /if\s*\(\s*!isTauriDesktop\(\)\s*\)\s*\{\s*throw new Error/);
});

test("actual browser bundle without Node globals denies independent updater before any Tauri or network access", async () => {
  for (const marker of ["1", "0"]) {
    const result = await build({
      entryPoints: [fileURLToPath(new URL("./desktop-updater.ts", import.meta.url))],
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      globalName: "desktopUpgrade",
      define: { "process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV": JSON.stringify(marker) },
    });
    let requests = 0, invocations = 0, progress = 0;
    const window = marker === "1" ? { __TAURI_INTERNALS__: { invoke() {
      invocations++;
      throw new Error("Unexpected native invocation");
    } } } : {};
    const sandbox = {
      window,
      fetch() { requests++; throw new Error("Unexpected fetch"); },
    };
    runInNewContext(result.outputFiles[0].text, sandbox);
    await assert.rejects(sandbox.desktopUpgrade.installLatestDesktopRelease(() => { progress++; }),
      marker === "1" ? /Independent development cannot install compatible releases/ : /only available in the packaged desktop app/);
    assert.deepEqual({ requests, invocations, progress }, { requests: 0, invocations: 0, progress: 0 });
  }
});
