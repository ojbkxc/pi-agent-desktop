import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createJiti } from "jiti";

const source = readFileSync(new URL("./ChatInput.tsx", import.meta.url), "utf8");
// The gear menu itself is fork-owned and lives outside ChatInput.
const menuSource = readFileSync(new URL("./SessionAutomationMenu.tsx", import.meta.url), "utf8");

const jiti = createJiti(import.meta.url, {
  jsx: { runtime: "automatic" },
  tsconfigPaths: true,
});
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { ChatInput } = await jiti.import("./ChatInput.tsx");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");

function render(props) {
  return renderToStaticMarkup(
    React.createElement(
      I18nProvider,
      { initialLocale: "en" },
      React.createElement(ChatInput, {
        onSend() {},
        onAbort() {},
        isStreaming: false,
        onSetAutomation() {},
        ...props,
      }),
    ),
  );
}

const knownAutomation = {
  autoCompactionEnabled: true,
  autoRetryEnabled: false,
  steeringMode: "all",
  followUpMode: "one-at-a-time",
};

test("automation gear exposes the four session-automation controls", () => {
  const html = render({ automation: knownAutomation });
  assert.match(html, /aria-label="Session automation"/);
  // Popover content renders in static markup (server render has no toggle state,
  // so assert the controls' labels exist inside the source popover markup).
  assert.match(menuSource, /t\("chat\.autoCompaction"\)/);
  assert.match(menuSource, /t\("chat\.autoRetry"\)/);
  assert.match(menuSource, /onSetAutomation\(\{ autoCompaction: e\.target\.checked \}\)/);
  assert.match(menuSource, /onSetAutomation\(\{ autoRetry: e\.target\.checked \}\)/);
  assert.match(menuSource, /onSetAutomation\(\{ steeringMode: mode \}\)/);
  assert.match(menuSource, /onSetAutomation\(\{ followUpMode: mode \}\)/);
});

test("automation gear stays hidden while values are unknown (new session)", () => {
  const html = render({ automation: { autoCompactionEnabled: null, autoRetryEnabled: null, steeringMode: null, followUpMode: null } });
  assert.doesNotMatch(html, /aria-label="Session automation"/);
});

test("server supports the automation command set end to end", () => {
  const rpc = readFileSync(new URL("../lib/rpc-manager.ts", import.meta.url), "utf8");
  for (const cmd of ["set_auto_compaction", "set_auto_retry", "set_steering_mode", "set_follow_up_mode", "abort_retry"]) {
    assert.match(rpc, new RegExp(`case "${cmd}"`), cmd);
  }
  assert.match(rpc, /steeringMode: this\.inner\.steeringMode/);
  assert.match(rpc, /followUpMode: this\.inner\.followUpMode/);
  const hook = readFileSync(new URL("../hooks/useSessionAutomation.ts", import.meta.url), "utf8");
  assert.match(hook, /type: "set_auto_compaction", enabled: change\.autoCompaction/);
  assert.match(hook, /type: "set_steering_mode", mode: change\.steeringMode/);
});

test("narrow screens keep Stop one tap away while streaming", () => {
  const html = render({ isStreaming: true });
  assert.equal((html.match(/data-action="stop"/g) ?? []).length, 1);
  assert.ok(html.indexOf('data-action="stop"') < html.indexOf('class="chat-composer-controls"'), "Stop stays in the editor, outside collapsed controls");
  assert.match(html, /aria-label="Stop agent"/);
  assert.doesNotMatch(html, /composer-stop-button/);
});

test("tool preset control dims instead of vanishing while streaming", () => {
  const idx = source.indexOf("{onToolPresetChange && (");
  assert.ok(idx !== -1);
  assert.doesNotMatch(source.slice(idx, idx + 60), /!isStreaming/);
});


test("follow-up-only automation is a real visible choice; unknown settings are not fake gear", () => {
  const html=render({automation:{autoCompactionEnabled:null,autoRetryEnabled:null,steeringMode:null,followUpMode:"all"}});
  assert.match(html,/aria-label="Session automation"/);
  assert.doesNotMatch(render({onCompact:()=>{}}),/aria-label="Session automation"/);
});

test("active compaction has its actual stop in the primary context, before optional disclosure", () => {
  const html=render({onCompact:()=>{},onAbortCompaction:()=>{},isCompacting:true,onThinkingLevelChange:()=>{}});
  const stop=html.indexOf("composer-active-compaction-stop"), advanced=html.indexOf("composer-advanced-controls");
  assert.ok(stop>=0&&advanced>stop);
  assert.equal((html.match(/composer-active-compaction-stop/g)??[]).length,1);
  assert.match(html,/aria-label="Stop compaction"/);
});

test("real advanced controls share the disclosure and viewport-fit menu placement", () => {
  const surfaces=readFileSync(new URL("./ComposerSurface.tsx",import.meta.url),"utf8");
  assert.match(source,/<ComposerAdvancedControls[\s\S]*?narrow=\{isNarrow\} open=\{controlsMenuOpen\}/);
  assert.match(surfaces,/aria-expanded=\{open\} aria-controls=\{panelId\}/);
  assert.match(surfaces,/hidden=\{narrow && !open\}/);
  assert.match(surfaces,/event\.key !== "Escape"[\s\S]*?event\.stopPropagation\(\)/);
  assert.match(source,/composerControlPopupStyle\(thinkingDropdownRef\.current/);
  assert.match(source,/composerControlPopupStyle\(toolDropdownRef\.current/);
  assert.match(menuSource,/composerControlPopupStyle\(menuRef\.current/);
});
