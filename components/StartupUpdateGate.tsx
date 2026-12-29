"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { APP_RELEASES_URL, PRODUCT_NAME, isIndependentDevelopment } from "@/lib/branding";
import { isTauriDesktop, installLatestDesktopRelease } from "@/lib/desktop-updater";
import { openExternal, quitAppNative, reportDesktopReadyNative } from "@/lib/desktop-native";
import { runStartupUpdateAttempt, type StartupUpdateState } from "@/lib/startup-update";
import { useI18n } from "@/hooks/useI18n";

const STARTUP_CHECK_TIMEOUT_MS = 10_000;

/**
 * Startup gate (modeled after hint's UpdateGate).
 *
 * In a packaged Tauri desktop build the app checks for an update before the
 * main UI mounts. If an update exists, the gate blocks the UI while it
 * downloads, installs and relaunches. A failed *check* (network, updater
 * unavailable) lets the app start; once a target version was found, a
 * download/install failure stays blocking with retry, release-page and quit
 * exits so the user always has a clear way forward.
 */
export function StartupUpdateGate({ children }: { children: ReactNode }) {
  // On the server / browser / e2e (no Tauri runtime) this is true immediately
  // so the app renders normally; only the packaged desktop waits on the gate.
  const [ready, setReady] = useState(() => !isTauriDesktop() || isIndependentDevelopment());
  const [state, setState] = useState<StartupUpdateState>({ phase: "checking" });
  const [openError, setOpenError] = useState("");
  const [openingRelease, setOpeningRelease] = useState(false);
  const mountedRef = useRef(true);
  const autoStartedRef = useRef(false);
  const attemptRef = useRef(0);
  const openingRef = useRef(false);
  const { t } = useI18n();

  const run = useCallback(() => {
    const attempt = ++attemptRef.current;
    setOpenError("");
    setState({ phase: "checking" });
    runStartupUpdateAttempt({
      install: (onProgress) => installLatestDesktopRelease(onProgress, {
        checkTimeoutMs: STARTUP_CHECK_TIMEOUT_MS,
      }),
      isCurrent: () => mountedRef.current && attempt === attemptRef.current,
      onState: (next) => {
        if (mountedRef.current && attempt === attemptRef.current) setState(next);
      },
      onReady: () => {
        if (mountedRef.current && attempt === attemptRef.current) setReady(true);
      },
    });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (ready) {
      return () => {
        mountedRef.current = false;
      };
    }
    // Reveal the hidden desktop shell right away so the user sees live
    // checking progress instead of waiting on the page-load fallback.
    void reportDesktopReadyNative("startup-update-gate");
    // Reset autoStartedRef and bump attemptRef on cleanup so React StrictMode's
    // unmount + remount cycle discards the first attempt and starts a live one.
    if (!autoStartedRef.current) {
      autoStartedRef.current = true;
      run();
    }
    return () => {
      mountedRef.current = false;
      autoStartedRef.current = false;
      attemptRef.current += 1;
    };
  }, [ready, run]);

  const openReleasePage = useCallback(async () => {
    if (isIndependentDevelopment() || openingRef.current) return;
    openingRef.current = true;
    const attempt = attemptRef.current;
    setOpeningRelease(true);
    setOpenError("");
    try {
      await openExternal(APP_RELEASES_URL);
    } catch (error) {
      if (attempt === attemptRef.current) {
        setOpenError(
          t("startupUpdate.openReleaseFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    } finally {
      openingRef.current = false;
      setOpeningRelease(false);
    }
  }, [t]);

  if (ready) return <>{children}</>;

  const progress = state.phase === "updating"
    ? state.progress
    : state.phase === "error"
      ? state.progress
      : undefined;
  const targetVersion = progress?.targetVersion;
  const currentVersion = progress?.currentVersion;
  const notes = typeof progress?.notes === "string" ? progress.notes.trim() : "";
  const downloading = state.phase === "updating" && progress?.phase === "downloading";
  const installing = state.phase === "updating" && progress?.phase === "installing";
  const percent = downloading && progress?.totalBytes
    ? Math.min(100, Math.round(((progress.downloadedBytes ?? 0) / progress.totalBytes) * 100))
    : null;

  const title = state.phase === "checking"
    ? t("startupUpdate.checking")
    : state.phase === "error"
      ? t("startupUpdate.errorTitle")
      : t("startupUpdate.updatingTitle", { product: PRODUCT_NAME });

  return (
    <div
      className="startup-update-gate"
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="startup-update-drag-region" data-tauri-drag-region aria-hidden="true" />
      <div className="startup-update-card">
        <div
          className={`startup-update-brand${state.phase === "error" ? " is-error" : ""}`}
          aria-hidden="true"
        >
          {state.phase === "checking" ? (
            <span className="startup-update-spinner" />
          ) : state.phase === "error" ? (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
          ) : (
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 19V5" />
              <path d="m6 11 6-6 6 6" />
            </svg>
          )}
        </div>
        <h1 className="startup-update-title">{title}</h1>
        {targetVersion && (
          <p className="startup-update-version">
            {t("startupUpdate.version", { version: targetVersion })}
            {currentVersion ? (
              <span className="startup-update-current">
                {" "}{t("startupUpdate.currentVersion", { current: currentVersion })}
              </span>
            ) : null}
          </p>
        )}
        {notes ? (
          <details className="startup-update-notes">
            <summary>{t("startupUpdate.notes")}</summary>
            <div className="startup-update-notes-body">{notes}</div>
          </details>
        ) : null}
        <p
          className={`startup-update-message${state.phase === "error" ? " is-error" : ""}`}
          role={state.phase === "error" ? "alert" : undefined}
        >
          {state.phase === "checking"
            ? t("startupUpdate.checkingDetail")
            : state.phase === "error"
              ? state.message
              : installing
                ? t("startupUpdate.installing")
                : percent !== null
                  ? t("startupUpdate.downloadingPercent", { percent })
                  : t("startupUpdate.downloading")}
        </p>
        {(downloading || installing) && (
          <div
            className="startup-update-progress"
            role="progressbar"
            aria-label={installing ? t("startupUpdate.installing") : t("startupUpdate.downloading")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={installing ? 100 : (percent ?? undefined)}
          >
            <span
              className={`startup-update-progress-bar${!installing && percent === null ? " is-indeterminate" : ""}`}
              style={installing ? { width: "100%" } : percent !== null ? { width: `${percent}%` } : undefined}
            />
          </div>
        )}
        {installing && (
          <div className="startup-update-actions">
            <button
              className="native-button native-button-secondary"
              type="button"
              onClick={() => void quitAppNative()}
            >
              {t("appSettings.quitApp")}
            </button>
          </div>
        )}
        {state.phase === "error" && (
          <div className="startup-update-actions">
            <button className="native-button native-button-primary" type="button" onClick={run}>
              {t("common.retry")}
            </button>
            <button
              className="native-button native-button-secondary"
              type="button"
              disabled={openingRelease}
              onClick={() => void openReleasePage()}
            >
              {openingRelease ? t("startupUpdate.openingRelease") : t("appSettings.openRelease")}
            </button>
            <button
              className="native-button native-button-secondary"
              type="button"
              onClick={() => void quitAppNative()}
            >
              {t("appSettings.quitApp")}
            </button>
          </div>
        )}
        {state.phase === "error" && (
          <p className="startup-update-hint">{t("startupUpdate.errorHint")}</p>
        )}
        {openError && (
          <p role="alert" className="startup-update-open-error">{openError}</p>
        )}
        {state.phase === "checking" && (
          <p className="startup-update-hint">{t("startupUpdate.checkingHint")}</p>
        )}
      </div>
    </div>
  );
}
