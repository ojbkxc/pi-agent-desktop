import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createJiti } from "jiti";

const repoRoot = join(import.meta.dirname, "..");
const source = readFileSync(join(repoRoot, "components/OutageBanner.tsx"), "utf8").replace(/\r\n/g, "\n");
const actionSource = readFileSync(join(repoRoot, "components/OutageWaitActions.tsx"), "utf8");
const chatWindowSource = readFileSync(join(repoRoot, "components/ChatWindow.tsx"), "utf8").replace(/\r\n/g, "\n");
const cssSource = readFileSync(join(repoRoot, "app/native-theme.css"), "utf8");

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { getLocalePlugin, getSupportedLocales } = await jiti.import("../lib/i18n/registry.ts");

const renderJiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { OutageBanner } = await renderJiti.import("./OutageBanner.tsx");
const { I18nProvider } = await renderJiti.import("@/hooks/useI18n");

test("renders nothing on first paint (no outage record yet)", () => {
  // The GET has not answered, so `record` is null: the header must not reserve
  // space for a banner that may never appear.
  const html = renderToStaticMarkup(React.createElement(
    I18nProvider,
    { initialLocale: "en" },
    React.createElement(OutageBanner, { sessionId: "s1" }),
  ));
  assert.equal(html, "");
});

test("the banner reads /api/outage, filters by session, and offers retry/cancel", () => {
  assert.match(source, /fetch\("\/api\/outage", \{ cache: "no-store", signal: controller.signal \}\)/);
  assert.match(source, /entry\.sessionId === sessionId/);
  assert.match(source, /if \(!record\) return null/);
  assert.match(actionSource, /JSON\.stringify\(\{ action, sessionId: record.sessionId \}\)/);
  assert.match(actionSource, /act\("retry"\)/);
  assert.match(actionSource, /act\("cancel"\)/);
  assert.match(actionSource, /outageSnapshotKey\(exact\) !== outageSnapshotKey\(record\)/);
  assert.match(actionSource, /observed.local/);
  assert.match(actionSource, /response.ok && data\?\.ok === true/);
  assert.match(source, /view\?\.visit === visit/);
  // Suspended, never failed: a status line, not an alert.
  assert.match(source, /className="outage-banner" role="status"/);
  assert.doesNotMatch(source, /role="alert"/);
});

test("ChatWindow mounts the banner in the session-header strip row", () => {
  assert.match(chatWindowSource, /import \{ OutageBanner \} from "\.\/OutageBanner"/);
  assert.match(chatWindowSource, /\{teamStrip\}\s*\n\s*<OutageBanner sessionId=\{session\?\.id \?\? null\} visibleInConversation=\{conversationVisible\} onReturnFocus=\{\(\) => chatInputRef\?\.current\?\.focus\(\)\} \/>/);
});

test("the banner styling lives in the fork theme file with the warning edge", () => {
  assert.match(cssSource, /\.outage-banner \{[^}]*var\(--warning\)/);
  assert.match(cssSource, /\.outage-banner-text \{/);
  assert.match(cssSource, /\.outage-banner-actions \{/);
  assert.equal(/outage-banner[^}]*!important/.test(cssSource), false);
});

test("every banner key exists in all three language packs", () => {
  const locales = getSupportedLocales();
  assert.deepEqual(locales, ["en", "zh-CN", "zh-TW"]);
  for (const locale of locales) {
    const messages = getLocalePlugin(locale).messages;
    for (const key of ["outage.banner", "outage.bannerQuota", "tasks.retryNow", "tasks.cancelWait"]) {
      assert.equal(typeof messages[key], "string", `${locale} is missing ${key}`);
      assert.ok(messages[key].trim().length > 0, `${locale}.${key} is empty`);
    }
    // The retry counter is a placeholder, not baked-in copy.
    assert.match(messages["outage.banner"], /\{attempt\}/);
    assert.match(messages["outage.banner"], /\{max\}/);
  }
});
const { OutageWaitActions, decodeOutageObservation, outageIncidentKey, outageSnapshotKey } = await renderJiti.import("./OutageWaitActions.tsx");
const waiting={sessionId:"s1",kind:"outage",scope:"chat",status:"waiting",reason:"fixture",attempts:1,maxAttempts:8,nextAttemptAt:100,deadlineAt:1000,updatedAt:90};
test("outage observations require explicit local permission and a unique waiting session; changed attempt is different evidence",()=>{
 assert.deepEqual(decodeOutageObservation({local:false,records:[waiting]}),{local:false,records:[waiting]});
 for(const bad of [{records:[waiting]},{local:true,records:[waiting,waiting]},{local:true,records:[{...waiting,status:"resumed"}]},{local:true,records:[{...waiting,attempts:-1}]}]) assert.equal(decodeOutageObservation(bad),null);
 const changed={...waiting,nextAttemptAt:101};assert.equal(outageIncidentKey(waiting),outageIncidentKey(changed));assert.notEqual(outageSnapshotKey(waiting),outageSnapshotKey(changed));
});
test("remote or unverified waiting records have read-only controls, not retry authority",()=>{
 for(const [local,fresh] of [[false,true],[true,false],[null,false]]){
  const html=renderToStaticMarkup(React.createElement(I18nProvider,{initialLocale:"en"},React.createElement(OutageWaitActions,{record:waiting,local,fresh,onRefresh(){}})));
  assert.equal((html.match(/aria-disabled="true"/g)||[]).length,2);
  assert.match(html,/Check status/);
 }
});
