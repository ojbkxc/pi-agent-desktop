"use client";

import { useEffect, useId, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useServerSetting } from "@/hooks/useServerSetting";
import { getDesktopPlatform, type DesktopPlatform } from "@/lib/desktop-window";
import type { DesktopControlApprovalMode, DesktopControlSettings } from "@/lib/desktop-control/settings";
import { AppSelect } from "./AppSelect";
import { ConfigSwitch } from "./SettingsUi";
import { field, shown } from "./server-setting-machine";

/**
 * Settings › General › Desktop control: screenshots and mouse/keyboard control
 * for the model, plus its approval mode.
 *
 * The server owns the state (`lib/desktop-control/settings.ts`), so this row
 * only talks to `/api/desktop-control/settings` and never imports the node-side
 * settings module at runtime. Defaults are off / "sensitive"; the user has to
 * turn it on here. The privacy note and the platform permission hint are
 * always visible so the user knows screenshots leave the machine and that the
 * OS may ask for Accessibility / Screen Recording permission.
 */

const DEFAULT_APPROVAL_MODE: DesktopControlApprovalMode = "sensitive";

const DEFAULT_SETTINGS: DesktopControlSettings = {
  enabled: false,
  approvalMode: DEFAULT_APPROVAL_MODE,
};

function isApprovalMode(value: unknown): value is DesktopControlApprovalMode {
  return value === "sensitive" || value === "all";
}

function readSettings(payload: unknown): DesktopControlSettings | undefined {
  const enabled = field(payload, "enabled");
  const approvalMode = field(payload, "approvalMode");
  if (typeof enabled !== "boolean" || !isApprovalMode(approvalMode)) return undefined;
  return { enabled, approvalMode };
}

export function DesktopControlSettings() {
  const { t } = useI18n();
  const enabledHintId = useId();
  const approvalHintId = useId();
  const [platform, setPlatform] = useState<DesktopPlatform>(null);

  const { value, saving, failed, saved, update } = useServerSetting<DesktopControlSettings>({
    endpoint: "/api/desktop-control/settings",
    body: (next) => next,
    read: readSettings,
    fallback: DEFAULT_SETTINGS,
  });
  const settings = shown(value, DEFAULT_SETTINGS);

  // Reading navigator after mount keeps the first render (including SSR) stable.
  useEffect(() => {
    setPlatform(getDesktopPlatform());
  }, []);

  const approvalOptions = [
    { value: "sensitive", label: t("settings.desktopControlApprovalSensitive") },
    { value: "all", label: t("settings.desktopControlApprovalAll") },
  ];
  const approvalHint = settings.approvalMode === "all"
    ? t("settings.desktopControlApprovalAllHint")
    : t("settings.desktopControlApprovalSensitiveHint");
  const permissionHint = platform === "macos"
    ? t("settings.desktopControlPermissionsMac")
    : platform === "windows"
      ? t("settings.desktopControlPermissionsWindows")
      : t("settings.desktopControlPermissionsOther");

  return (
    <section className="settings-general-section desktop-control-settings-section">
      <h3 className="settings-general-heading">{t("settings.desktopControl")}</h3>
      <p className="settings-general-description">{t("settings.desktopControlHint")}</p>
      <div className="settings-option-list">
        <div className="settings-option">
          <span className="settings-option-text">
            <span className="settings-option-title">{t("settings.desktopControlEnabled")}</span>
            <span id={enabledHintId} className="settings-option-hint" role="status" aria-live="polite">
              {failed
                ? t("settings.desktopControlFailed")
                : saved
                  ? t("settings.saved")
                  : t("settings.desktopControlEnabledHint")}
            </span>
          </span>
          <ConfigSwitch
            checked={settings.enabled}
            loading={saving}
            label={t("settings.desktopControlEnabled")}
            describedBy={enabledHintId}
            onChange={(enabled) => update({ ...settings, enabled })}
          />
        </div>

        <div className={`settings-option${settings.enabled ? "" : " is-disabled"}`}>
          <span className="settings-option-text">
            <span className="settings-option-title">{t("settings.desktopControlApproval")}</span>
            <span id={approvalHintId} className="settings-option-hint">{approvalHint}</span>
          </span>
          <AppSelect
            aria-label={t("settings.desktopControlApproval")}
            aria-describedby={approvalHintId}
            value={settings.approvalMode}
            onValueChange={(next) => update({
              ...settings,
              approvalMode: isApprovalMode(next) ? next : DEFAULT_APPROVAL_MODE,
            })}
            options={approvalOptions}
            disabled={saving || !settings.enabled}
          />
        </div>

        <div className="settings-option">
          <span className="settings-option-text">
            <span className="settings-option-title">{t("settings.desktopControlPrivacyTitle")}</span>
            <span className="settings-option-hint">{t("settings.desktopControlPrivacy")}</span>
            <span className="settings-option-hint">{permissionHint}</span>
          </span>
        </div>
      </div>
    </section>
  );
}
