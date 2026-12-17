import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import React from "react";

const repoRoot = join(import.meta.dirname, "..");
const componentSource = readFileSync(join(repoRoot, "components", "StartupUpdateGate.tsx"), "utf8");
const pageSource = readFileSync(join(repoRoot, "app", "page.tsx"), "utf8");

const textJiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { getLocalePlugin, getSupportedLocales } = await textJiti.import("../lib/i18n/registry.ts");

const renderJiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { StartupUpdateGate } = await renderJiti.import("./StartupUpdateGate.tsx");
const { I18nProvider } = await renderJiti.import("@/hooks/useI18n");
const { renderToStaticMarkup } = await renderJiti.import("react-dom/server");

test("StartupUpdateGate wraps AppShell inside I18nProvider in app/page.tsx", () => {
  assert.match(pageSource, /import \{ StartupUpdateGate \} from "@\/components\/StartupUpdateGate"/);
  const provider = pageSource.indexOf("<I18nProvider>");
  const gate = pageSource.indexOf("<StartupUpdateGate>");
  const shell = pageSource.indexOf("<AppShell />");
  assert.ok(provider >= 0 && gate > provider && shell > gate, "expected I18nProvider > StartupUpdateGate > AppShell");
});

test("the gate only checks in the packaged desktop and guards StrictMode double effects", () => {
  assert.match(componentSource, /isTauriDesktop\(\)/);
  assert.match(componentSource, /installLatestDesktopRelease/);
  assert.match(componentSource, /autoStartedRef/);
  assert.match(componentSource, /attemptRef/);
  assert.match(componentSource, /openExternal\(APP_RELEASES_URL\)/);
  assert.match(componentSource, /quitAppNative\(\)/);
});

test("outside Tauri (SSR / web / e2e) children render immediately", () => {
  const html = renderToStaticMarkup(React.createElement(
    I18nProvider,
    { initialLocale: "en" },
    React.createElement(StartupUpdateGate, null, React.createElement("div", { id: "app-child" }, "ready")),
  ));
  assert.match(html, /id="app-child"/);
  assert.doesNotMatch(html, /startup-update-gate/);
});

test("every startupUpdate translation key exists in all language packs", () => {
  const locales = getSupportedLocales();
  assert.deepEqual(locales, ["en", "zh-CN", "zh-TW"]);
  const keys = [...new Set([...componentSource.matchAll(/\bt\("(startupUpdate\.[^"]+)"/g)].map((match) => match[1]))];
  assert.ok(keys.length >= 10, `expected startupUpdate keys, got ${keys.length}`);
  for (const locale of locales) {
    const messages = getLocalePlugin(locale).messages;
    for (const key of keys) {
      assert.equal(typeof messages[key], "string", `${locale} is missing ${key}`);
      assert.ok(messages[key].trim().length > 0, `${locale}.${key} is empty`);
    }
  }
});

test("forced update offers retry, release page and quit, never a silent skip", () => {
  assert.match(componentSource, /common\.retry/);
  assert.match(componentSource, /appSettings\.openRelease/);
  assert.match(componentSource, /appSettings\.quitApp/);
  assert.doesNotMatch(componentSource, /skip|Skip|跳过/i);
});
