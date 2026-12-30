"use client";

import { useEffect, useRef, useState } from "react";
import {
  APP_DISTRIBUTION_NAME, APP_REPOSITORY, APP_VERSION,
  INDEPENDENT_APP_IDENTIFIER, INDEPENDENT_PRODUCT_NAME, isIndependentDevelopment,
} from "@/lib/branding";
import { decodeCompatibleRelease, type CompatibleReleaseEvidence } from "@/lib/app-release-evidence";
import { handleExternalLinkClick } from "@/lib/desktop-native";
import { summarizeReleaseHighlights } from "@/lib/app-update-summary";
import { installLatestDesktopRelease, type DesktopUpgradeProgress } from "@/lib/desktop-updater";
import { useDesktopChrome } from "./desktop/useDesktopChrome";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "./SettingsUi";

interface Props {
  /** Lets the host settings dialog stay up while a signed update is installing. */
  onBusyChange?: (busy: boolean) => void;
}

/** One version card per actual distribution track. A checked compatible
 * release is metadata; the native updater still verifies the signed bundle. */
export function AppUpdatesSection({ onBusyChange }: Props) {
  const { t, locale } = useI18n();
  const independent = isIndependentDevelopment();
  const { isDesktop } = useDesktopChrome();
  const [evidence, setEvidence] = useState<CompatibleReleaseEvidence>({ kind: "checking" });
  const [checkTick, setCheckTick] = useState(0);
  const checking = useRef(true);
  const upgradeLock = useRef(false);
  const [upgradeProgress, setUpgradeProgress] = useState<DesktopUpgradeProgress | null>(null);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const [unavailableBundle, setUnavailableBundle] = useState(false);

  useEffect(() => {
    if (independent) return;
    checking.current = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      if (!controller.signal.aborted) { setEvidence({ kind: "failed" }); checking.current = false; controller.abort(); }
    }, 15000);
    fetch("/api/updates?refresh=1", { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return decodeCompatibleRelease(await response.json());
      })
      .then(result => { if (!controller.signal.aborted) setEvidence(result); })
      .catch(() => { if (!controller.signal.aborted) setEvidence({ kind: "failed" }); })
      .finally(() => { clearTimeout(timeout); if (!controller.signal.aborted) checking.current = false; });
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [independent, checkTick]);

  const busy = Boolean(upgradeProgress);
  useEffect(() => {
    onBusyChange?.(busy);
    return () => { if (busy) onBusyChange?.(false); };
  }, [busy, onBusyChange]);

  const loading = evidence.kind === "checking";
  const release = "releaseUrl" in evidence ? evidence : null;
  const updateAvailable = evidence.kind === "available";
  const canUpgrade = !independent && isDesktop && updateAvailable && !unavailableBundle && !upgradeProgress && !loading;
  const handleCheck = () => {
    if (independent || checking.current || upgradeLock.current || busy) return;
    checking.current = true;
    setEvidence({ kind: "checking" });
    setUpgradeError(null);
    setUnavailableBundle(false);
    setCheckTick(value => value + 1);
  };
  const downloadPercent = upgradeProgress?.phase === "downloading" && upgradeProgress.totalBytes
    ? Math.min(100, Math.round((upgradeProgress.downloadedBytes ?? 0) / upgradeProgress.totalBytes * 100)) : null;
  const upgradeLabel = upgradeProgress?.phase === "checking" ? t("appSettings.preparing")
    : upgradeProgress?.phase === "downloading" ? (downloadPercent === null ? t("appSettings.downloading") : t("appSettings.downloadingPercent", { percent: downloadPercent }))
    : upgradeProgress?.phase === "installing" ? t("appSettings.installing") : t("appSettings.update");
  const statusText = loading ? t("appSettings.checkingReleases")
    : evidence.kind === "failed" ? t("appSettings.checkFailed")
    : evidence.kind === "unverified" ? t("appSettings.releaseUnverified")
    : evidence.kind === "unpublished" ? t("appSettings.noReleases")
    : evidence.kind === "ahead" ? t("appSettings.aheadOfRelease")
    : updateAvailable ? t("appSettings.updateAvailable") : t("appSettings.upToDate");
  const latestReleaseText = loading ? "…" : release ? `v${release.latestVersion}` : evidence.kind === "unpublished" ? t("appSettings.noReleases") : t("appSettings.releaseUnavailable");
  const releaseSummary = release ? summarizeReleaseHighlights(release.highlights, locale) : null;

  const handleUpgrade = async () => {
    if (!canUpgrade || checking.current || upgradeLock.current) return;
    upgradeLock.current = true;
    setUpgradeError(null);
    try {
      const result = await installLatestDesktopRelease(setUpgradeProgress);
      if (!result.installed) {
        setUpgradeProgress(null);
        setUnavailableBundle(true);
        setUpgradeError(t("appSettings.noSignedBundle", { name: APP_DISTRIBUTION_NAME }));
      }
    } catch (error) {
      setUpgradeProgress(null);
      setUnavailableBundle(true);
      setUpgradeError(error instanceof Error ? error.message : String(error));
    } finally { upgradeLock.current = false; }
  };

  if (independent) return (
    <section className="settings-general-section settings-updates" data-testid="app-version-updates" data-edition="independent-dev">
      <h3 className="settings-general-heading">{t("appSettings.updatesSection")}</h3>
      <div className="settings-update-card">
        <dl className="settings-update-versions">
          <div className="settings-update-row"><dt>{t("appSettings.edition")}</dt><dd>{INDEPENDENT_PRODUCT_NAME}</dd></div>
          <div className="settings-update-row"><dt>{t("appSettings.buildBaseVersion")}</dt><dd>v{APP_VERSION}</dd></div>
          <div className="settings-update-row"><dt>{t("appSettings.appIdentifier")}</dt><dd><code>{INDEPENDENT_APP_IDENTIFIER}</code></dd></div>
          <div className="settings-update-row"><dt>{t("appSettings.updateChannel")}</dt><dd>{t("appSettings.channelNotConfigured")}</dd></div>
        </dl>
      </div>
      <p className="settings-general-description settings-updates-note" role="status">{t("appSettings.independentUpdatesBlocked")}</p>
      <p className="settings-general-description">{t("appSettings.independentBuildNote")}</p>
    </section>
  );

  return (
    <section className="settings-general-section settings-updates" data-testid="app-version-updates" data-edition="compatible">
      <h3 className="settings-general-heading">{t("appSettings.updatesSection")}</h3>
      <div className="settings-update-card">
        <dl className="settings-update-versions">
          <div className="settings-update-row"><dt>{t("appSettings.edition")}</dt><dd>{t("appSettings.compatibleEdition")}</dd></div>
          <div className="settings-update-row"><dt>{t("appSettings.currentVersion")}</dt><dd>v{APP_VERSION}</dd></div>
          <div className="settings-update-row"><dt>{t("appSettings.updateChannel")}</dt><dd><code>{APP_REPOSITORY}</code></dd></div>
          <div className="settings-update-row">
            <dt>{t("appSettings.latestRelease")}</dt>
            <dd className={updateAvailable ? "is-latest" : undefined}>
              {release ? <a href={release.releaseUrl} target="_blank" rel="noreferrer" title={t("appSettings.openRelease")}
                onClick={event => handleExternalLinkClick(event, release.releaseUrl)}>{latestReleaseText} <span aria-hidden="true">↗</span></a> : latestReleaseText}
              {updateAvailable && <span className="settings-update-badge">{t("appSettings.upgradeAvailable")}</span>}
            </dd>
          </div>
          {releaseSummary && <div className="settings-update-row"><dt>{t("appSettings.releaseHighlights")}</dt><dd className="settings-update-summary">{releaseSummary}</dd></div>}
        </dl>
        <div className="settings-update-side">
          <span className="settings-update-status" role="status" data-release-evidence={evidence.kind}>{statusText}</span>
          <ConfigButton aria-disabled={loading || busy || undefined} aria-busy={loading || undefined} onClick={handleCheck}>{t("appSettings.checkForUpdates")}</ConfigButton>
          {(isDesktop && updateAvailable || upgradeProgress) && <ConfigButton variant="primary" disabled={!canUpgrade} onClick={() => void handleUpgrade()}>{upgradeLabel}</ConfigButton>}
        </div>
      </div>
      {updateAvailable && <p className="settings-general-description settings-updates-note">{isDesktop ? t("appSettings.updateNote", { name: APP_DISTRIBUTION_NAME }) : t("appSettings.desktopInstallOnly")}</p>}
      {upgradeError && <p role="alert" className="settings-general-error">{upgradeError}{release && (
        <a className="settings-updates-release-link" href={release.releaseUrl} target="_blank" rel="noreferrer" onClick={event => handleExternalLinkClick(event, release.releaseUrl)}>{t("appSettings.openRelease")}</a>
      )}</p>}
    </section>
  );
}
