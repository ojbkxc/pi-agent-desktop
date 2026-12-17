"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { APP_RELEASES_URL, PRODUCT_NAME } from "@/lib/branding";
import { isTauriDesktop, installLatestDesktopRelease } from "@/lib/desktop-updater";
import { openExternal, quitAppNative } from "@/lib/desktop-native";
import { runStartupUpdateAttempt, type StartupUpdateState } from "@/lib/startup-update";
import { useI18n } from "@/hooks/useI18n";

/**
 * Startup gate (modeled after hint's UpdateGate).
 *
 * In a packaged Tauri desktop build the app checks for an update before the
 * main UI mounts. If an update exists, the gate blocks the UI while it
 * downloads, installs and relaunches. A failed *check* (network, updater
 * unavailable) silently lets the app start; once a target version was found,
 * a download/install failure stays blocking with retry, release-page and quit
 * exits so the user is never locked out without a way forward.
 */
export function StartupUpdateGate({ children }: { children: ReactNode }) {
  // On the server / browser / e2e (no Tauri runtime) this is true immediately
  // so the app renders normally; only the packaged desktop waits on the gate.
  const [ready, setReady] = useState(() => !isTauriDesktop());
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
      install: installLatestDesktopRelease,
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
    // StrictMode runs setup -> cleanup -> setup; the ref makes the automatic
    // startup check run exactly once while Retry still calls run() directly.
    if (!autoStartedRef.current) {
      autoStartedRef.current = true;
      run();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [ready, run]);

  const openReleasePage = useCallback(async () => {
    if (openingRef.current) return;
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
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        background: "var(--bg)",
        color: "var(--text)",
      }}
    >
      <div
        className="startup-update-card"
        style={{
          width: "min(520px, 100%)",
          display: "flex",
          flexDirection: "column",
          gap: 12,
          padding: "24px 24px 20px",
          border: "var(--hairline) solid var(--border)",
          borderRadius: "var(--radius-lg)",
          background: "var(--bg-panel)",
          boxShadow: "var(--shadow-dialog)",
        }}
      >
        <div
          className="startup-update-brand"
          aria-hidden="true"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 44,
            height: 44,
            borderRadius: "var(--radius-md)",
            background: "var(--bg)",
            color: "var(--accent)",
          }}
        >
          ↑
        </div>
        <h1 style={{ margin: 0, fontSize: "var(--fs-title)", fontWeight: "var(--fw-bold)" }}>{title}</h1>
        {targetVersion && (
          <p className="startup-update-version" style={{ margin: 0, fontSize: "var(--fs-body)" }}>
            {t("startupUpdate.version", { version: targetVersion })}
            {currentVersion ? (
              <span style={{ color: "var(--text-muted)" }}>
                {" "}{t("startupUpdate.currentVersion", { current: currentVersion })}
              </span>
            ) : null}
          </p>
        )}
        {notes ? (
          <details className="startup-update-notes">
            <summary>{t("startupUpdate.notes")}</summary>
            <div
              className="startup-update-notes-body"
              style={{
                maxHeight: 180,
                overflowY: "auto",
                marginTop: 8,
                whiteSpace: "pre-wrap",
                color: "var(--text-muted)",
                fontSize: "var(--fs-caption)",
              }}
            >
              {notes}
            </div>
          </details>
        ) : null}
        <p
          className="startup-update-message"
          role={state.phase === "error" ? "alert" : undefined}
          style={{ margin: 0, color: state.phase === "error" ? "var(--danger)" : "var(--text-muted)" }}
        >
          {state.phase === "checking"
            ? t("startupUpdate.checkingDetail")
            : state.phase === "error"
              ? state.message
              : progress?.phase === "installing"
                ? t("startupUpdate.installing")
                : percent !== null
                  ? t("startupUpdate.downloadingPercent", { percent })
                  : t("startupUpdate.downloading")}
        </p>
        {downloading && (
          <div
            className="startup-update-progress"
            role="progressbar"
            aria-label={t("startupUpdate.downloading")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent ?? undefined}
            style={{ height: 6, overflow: "hidden", borderRadius: 999, background: "var(--bg)" }}
          >
            <span
              style={{
                display: "block",
                width: percent === null ? "35%" : `${percent}%`,
                height: "100%",
                background: "var(--accent)",
                transition: "width 150ms ease-out",
              }}
            />
          </div>
        )}
        {state.phase === "updating" && progress?.phase === "installing" && (
          <div className="startup-update-actions" style={{ display: "flex", justifyContent: "flex-end" }}>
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
          <div className="startup-update-actions" style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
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
          <p style={{ margin: 0, color: "var(--text-dim)", fontSize: "var(--fs-caption)", lineHeight: 1.45 }}>
            {t("startupUpdate.errorHint")}
          </p>
        )}
        {openError && (
          <p role="alert" style={{ margin: 0, color: "var(--danger)", fontSize: "var(--fs-caption)" }}>
            {openError}
          </p>
        )}
        {state.phase === "checking" && (
          <p style={{ margin: 0, color: "var(--text-dim)", fontSize: "var(--fs-caption)" }}>
            {t("startupUpdate.checkingHint")}
          </p>
        )}
      </div>
    </div>
  );
}
