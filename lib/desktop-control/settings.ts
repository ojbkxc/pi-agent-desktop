import { getPiWebSettingsPath, readStored, updatePiWebSettings } from "../artifact-settings";

/**
 * Desktop control settings (screenshots + mouse/keyboard control + approval).
 *
 * Stored in Pi Web's own settings file (`~/.pi/agent/pi-web/settings.json`)
 * under the `desktopControl` key, next to `artifactsPrompt` / `toolApprovalMode`,
 * because the pi CLI and other hosts have no desktop control and must not see a
 * key they would not act on.
 *
 * Consumers import from here:
 * - route: `app/api/desktop-control/settings/route.ts`
 * - extension: `lib/desktop-control/extension.ts` (same directory: `./settings`
 *   or `@/lib/desktop-control/settings`)
 *
 * Exports:
 * - `DesktopControlApprovalMode` (`"sensitive" | "all"`)
 * - `DesktopControlSettings` (`{ enabled: boolean; approvalMode }`)
 * - `DESKTOP_CONTROL_SETTINGS_DEFAULTS` (`{ enabled: false, approvalMode: "sensitive" }`)
 * - `readDesktopControlSettings(settingsPath?)`
 * - `writeDesktopControlSettings(settings, settingsPath?)`
 *
 * Reads are tolerant: a missing/corrupt settings file, a non-object value or an
 * unknown approval mode falls back to the defaults instead of throwing, so a
 * broken preferences file can never crash the server or the extension. The
 * default is off: the user must turn desktop control on explicitly.
 */

export type DesktopControlApprovalMode = "sensitive" | "all";

export interface DesktopControlSettings {
  enabled: boolean;
  approvalMode: DesktopControlApprovalMode;
}

export const DESKTOP_CONTROL_SETTINGS_KEY = "desktopControl";

export const DESKTOP_CONTROL_APPROVAL_MODES: readonly DesktopControlApprovalMode[] = ["sensitive", "all"];

export const DESKTOP_CONTROL_SETTINGS_DEFAULTS: DesktopControlSettings = Object.freeze({
  enabled: false,
  approvalMode: "sensitive",
});

export function isDesktopControlApprovalMode(value: unknown): value is DesktopControlApprovalMode {
  return value === "sensitive" || value === "all";
}

/** Coerce any stored/input value into a complete, valid settings object. */
export function normalizeDesktopControlSettings(value: unknown): DesktopControlSettings {
  const record = value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  return {
    enabled: record.enabled === true,
    approvalMode: isDesktopControlApprovalMode(record.approvalMode)
      ? record.approvalMode
      : DESKTOP_CONTROL_SETTINGS_DEFAULTS.approvalMode,
  };
}

/** Effective settings; never throws. A corrupt or missing file reads as the defaults. */
export function readDesktopControlSettings(settingsPath = getPiWebSettingsPath()): DesktopControlSettings {
  try {
    return normalizeDesktopControlSettings(readStored(settingsPath)[DESKTOP_CONTROL_SETTINGS_KEY]);
  } catch {
    return { ...DESKTOP_CONTROL_SETTINGS_DEFAULTS };
  }
}

/**
 * Merge the desktop control settings into the settings file, leaving every
 * other key as it was, then read back the effective value. Input is normalized
 * before writing, so an unknown approval mode is stored as `"sensitive"`.
 * Throws only when the settings file itself cannot be read or written; the
 * route catches that into a 500 response.
 */
export function writeDesktopControlSettings(
  settings: DesktopControlSettings,
  settingsPath = getPiWebSettingsPath(),
): DesktopControlSettings {
  const next = normalizeDesktopControlSettings(settings);
  updatePiWebSettings({ [DESKTOP_CONTROL_SETTINGS_KEY]: next }, settingsPath);
  return readDesktopControlSettings(settingsPath);
}
