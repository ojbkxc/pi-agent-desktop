import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { createJiti } from "jiti";

/**
 * Desktop control settings storage: defaults (off / sensitive), atomic merge
 * into `pi-web/settings.json`, and tolerance for unknown values and a corrupt
 * settings file (reads must fall back, never throw).
 */

const dir = mkdtempSync(join(tmpdir(), "pi-web-desktop-control-settings-"));
after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const {
  DESKTOP_CONTROL_SETTINGS_DEFAULTS,
  readDesktopControlSettings,
  writeDesktopControlSettings,
  normalizeDesktopControlSettings,
  isDesktopControlApprovalMode,
} = await jiti.import("./settings.ts");

function freshPath(name) {
  const path = join(dir, name, "pi-web", "settings.json");
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

test("defaults are off with sensitive approval and the defaults are exported", () => {
  assert.deepEqual({ ...DESKTOP_CONTROL_SETTINGS_DEFAULTS }, {
    enabled: false,
    approvalMode: "sensitive",
  });
  assert.equal(DESKTOP_CONTROL_SETTINGS_DEFAULTS.enabled, false);
  assert.equal(DESKTOP_CONTROL_SETTINGS_DEFAULTS.approvalMode, "sensitive");
  assert.equal(Object.isFrozen(DESKTOP_CONTROL_SETTINGS_DEFAULTS), true);
});

test("missing settings file reads as the defaults without creating it", () => {
  const path = freshPath("missing");
  assert.deepEqual(readDesktopControlSettings(path), {
    enabled: false,
    approvalMode: "sensitive",
  });
});

test("write stores the desktopControl key, keeps other keys, and reads back", () => {
  const path = freshPath("roundtrip");
  writeFileSync(path, JSON.stringify({ version: 1, artifactsPrompt: false, toolApprovalMode: "all" }));

  const saved = writeDesktopControlSettings({ enabled: true, approvalMode: "all" }, path);
  assert.deepEqual(saved, { enabled: true, approvalMode: "all" });
  assert.deepEqual(readDesktopControlSettings(path), { enabled: true, approvalMode: "all" });

  const stored = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(stored.desktopControl, { enabled: true, approvalMode: "all" });
  assert.equal(stored.artifactsPrompt, false, "unrelated keys survive the write");
  assert.equal(stored.toolApprovalMode, "all");
});

test("unknown stored values fall back to the defaults field by field", () => {
  const path = freshPath("unknown-values");
  writeFileSync(path, JSON.stringify({
    desktopControl: { enabled: "yes", approvalMode: "everything" },
  }));
  assert.deepEqual(readDesktopControlSettings(path), {
    enabled: false,
    approvalMode: "sensitive",
  });

  writeFileSync(path, JSON.stringify({
    desktopControl: { enabled: true, approvalMode: "sometimes" },
  }));
  assert.deepEqual(readDesktopControlSettings(path), {
    enabled: true,
    approvalMode: "sensitive",
  });

  writeFileSync(path, JSON.stringify({ desktopControl: ["not", "an", "object"] }));
  assert.deepEqual(readDesktopControlSettings(path), {
    enabled: false,
    approvalMode: "sensitive",
  });
});

test("a corrupt or non-object settings file never throws on read", () => {
  for (const contents of ["{not json", "", "null", "[]", "\"text\""]) {
    const path = freshPath(`corrupt-${encodeURIComponent(contents || "empty")}`);
    writeFileSync(path, contents);
    assert.deepEqual(readDesktopControlSettings(path), {
      enabled: false,
      approvalMode: "sensitive",
    }, `contents: ${JSON.stringify(contents)}`);
  }
});

test("write normalizes unknown approval modes and non-boolean enabled to safe values", () => {
  const path = freshPath("normalize-write");
  const saved = writeDesktopControlSettings({ enabled: 1, approvalMode: "bogus" }, path);
  assert.deepEqual(saved, { enabled: false, approvalMode: "sensitive" });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).desktopControl, {
    enabled: false,
    approvalMode: "sensitive",
  });
});

test("pure helpers agree on the allowed modes", () => {
  assert.equal(isDesktopControlApprovalMode("sensitive"), true);
  assert.equal(isDesktopControlApprovalMode("all"), true);
  assert.equal(isDesktopControlApprovalMode("off"), false);
  assert.equal(isDesktopControlApprovalMode(null), false);
  assert.deepEqual(normalizeDesktopControlSettings({ enabled: true, approvalMode: "all" }), {
    enabled: true,
    approvalMode: "all",
  });
  assert.deepEqual(normalizeDesktopControlSettings(undefined), {
    enabled: false,
    approvalMode: "sensitive",
  });
});
