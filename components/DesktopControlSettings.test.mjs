import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

/**
 * Desktop control settings UI and its wiring into Settings › General.
 *
 * These are source-level assertions like the surrounding Settings tests: the
 * panel must exist, talk only to the settings route, use the shared primitives
 * (ConfigSwitch / AppSelect, no raw colors or emoji), mount in SettingsPanel,
 * and carry all three locales for the privacy and permission explanations.
 */

const componentSource = (await readFile(new URL("./DesktopControlSettings.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const panelSource = (await readFile(new URL("./SettingsPanel.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

const jiti = createJiti(import.meta.url);
const { forkLocalePlugins } = await jiti.import("../lib/i18n/locale-plugins.ts");
const locales = Object.fromEntries(forkLocalePlugins.map(({ id, messages }) => [id, messages]));

const KEYS = [
  "settings.desktopControl",
  "settings.desktopControlHint",
  "settings.desktopControlEnabled",
  "settings.desktopControlEnabledHint",
  "settings.desktopControlApproval",
  "settings.desktopControlApprovalSensitive",
  "settings.desktopControlApprovalAll",
  "settings.desktopControlApprovalSensitiveHint",
  "settings.desktopControlApprovalAllHint",
  "settings.desktopControlPrivacyTitle",
  "settings.desktopControlPrivacy",
  "settings.desktopControlPermissionsMac",
  "settings.desktopControlPermissionsWindows",
  "settings.desktopControlPermissionsOther",
  "settings.desktopControlFailed",
];

test("Desktop control section is mounted in Settings › General", () => {
  assert.match(panelSource, /import \{ DesktopControlSettings \} from "\.\/DesktopControlSettings";/);
  assert.match(panelSource, /<TelemetrySettingsSection \/>\s*\n\s*<DesktopControlSettings \/>/);
});

test("the section uses the shared primitives and the settings API only", () => {
  assert.match(componentSource, /"use client";/);
  assert.match(componentSource, /endpoint: "\/api\/desktop-control\/settings"/);
  assert.match(componentSource, /useServerSetting<DesktopControlSettings>/);
  assert.match(componentSource, /<ConfigSwitch/);
  assert.match(componentSource, /<AppSelect/);
  assert.match(componentSource, /className="settings-option-list"/);
  // Defaults match the server contract and are not imported from the node-side module.
  assert.match(componentSource, /enabled: false/);
  assert.match(componentSource, /approvalMode: DEFAULT_APPROVAL_MODE/);
  assert.doesNotMatch(componentSource, /import\s+\{[^}]*\}\s+from\s+"@\/lib\/desktop-control\/settings"/);
  // Styling stays on shared classes/tokens: no raw hex colors and no emoji.
  assert.doesNotMatch(componentSource, /#[0-9a-fA-F]{3,8}\b/);
  assert.doesNotMatch(componentSource, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
});

test("switches and approval choices write through the server setting", () => {
  assert.match(componentSource, /onChange=\{\(enabled\) => update\(\{ \.\.\.settings, enabled \}\)\}/);
  assert.match(componentSource, /onValueChange=\{\(next\) => update\(\{/);
  assert.match(componentSource, /approvalMode: isApprovalMode\(next\) \? next : DEFAULT_APPROVAL_MODE/);
  assert.match(componentSource, /value: "sensitive"/);
  assert.match(componentSource, /value: "all"/);
});

test("explains data leaving the machine and platform permissions", () => {
  assert.match(componentSource, /t\("settings\.desktopControlPrivacy"\)/);
  assert.match(componentSource, /platform === "macos"[\s\S]*?t\("settings\.desktopControlPermissionsMac"\)/);
  assert.match(componentSource, /platform === "windows"[\s\S]*?t\("settings\.desktopControlPermissionsWindows"\)/);
  assert.match(componentSource, /t\("settings\.desktopControlPermissionsOther"\)/);
  assert.match(componentSource, /getDesktopPlatform\(\)/);
});

test("all three locales carry the desktop control copy", () => {
  assert.deepEqual(Object.keys(locales).sort(), ["en", "zh-CN", "zh-TW"]);
  for (const [locale, messages] of Object.entries(locales)) {
    for (const key of KEYS) {
      assert.equal(typeof messages[key], "string", `${locale} missing ${key}`);
      assert.ok(messages[key].trim().length > 0, `${locale}.${key} is empty`);
    }
  }
});

test("the privacy and permission copy says what the contract requires", () => {
  assert.match(locales.en["settings.desktopControlPrivacy"], /Screenshots are sent to the model service/i);
  assert.match(locales.en["settings.desktopControlPermissionsMac"], /Accessibility/i);
  assert.match(locales.en["settings.desktopControlPermissionsMac"], /Screen Recording/i);
  assert.match(locales.en["settings.desktopControlHint"], /Off by default/i);
  assert.match(locales["zh-CN"]["settings.desktopControlPrivacy"], /截图.*模型服务/);
  assert.match(locales["zh-CN"]["settings.desktopControlPermissionsMac"], /辅助功能/);
  assert.match(locales["zh-CN"]["settings.desktopControlPermissionsMac"], /屏幕录制/);
  assert.match(locales["zh-CN"]["settings.desktopControlHint"], /默认关闭/);
  assert.match(locales["zh-TW"]["settings.desktopControlPrivacy"], /截圖.*模型服務/);
  assert.match(locales["zh-TW"]["settings.desktopControlPermissionsMac"], /輔助使用/);
  assert.match(locales["zh-TW"]["settings.desktopControlPermissionsMac"], /螢幕錄製/);
});
