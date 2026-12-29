import { isIndependentDevelopment } from "./edition-mode";

export type DesktopUpgradePhase = "checking" | "downloading" | "installing";

export interface DesktopUpgradeProgress {
  phase: DesktopUpgradePhase;
  downloadedBytes?: number;
  totalBytes?: number;
  targetVersion?: string;
  /** Version currently running, when the updater reported it. */
  currentVersion?: string;
  /** Release notes shipped in the updater manifest, when present. */
  notes?: string;
}

export interface DesktopUpgradeResult {
  installed: boolean;
  targetVersion?: string;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriDesktop(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__);
}

/**
 * The proxy the server uses (Settings › General › Network proxy, or the
 * environment), so the updater's own HTTP client goes the same way. The Tauri
 * process does not see that setting; a failed lookup just checks directly.
 */
async function updaterProxy(): Promise<string | undefined> {
  try {
    const response = await fetch("/api/network-proxy", {
      cache: "no-store",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return undefined;
    const data = await response.json() as {
      activeProxy?: unknown;
      effective?: { url?: unknown };
    };
    const url = typeof data.activeProxy === "string" && data.activeProxy
      ? data.activeProxy
      : data.effective?.url;
    return typeof url === "string" && url ? url : undefined;
  } catch {
    return undefined;
  }
}

export interface InstallDesktopReleaseOptions {
  /** Timeout for the updater metadata check in ms (defaults to 30_000). */
  checkTimeoutMs?: number;
}

export async function installLatestDesktopRelease(
  onProgress: (progress: DesktopUpgradeProgress) => void,
  options: InstallDesktopReleaseOptions = {},
): Promise<DesktopUpgradeResult> {
  if (isIndependentDevelopment()) {
    throw new Error("Independent development cannot install compatible releases");
  }
  if (!isTauriDesktop()) {
    throw new Error("Automatic installation is only available in the packaged desktop app.");
  }

  onProgress({ phase: "checking" });
  const [{ check }, { relaunch }] = await Promise.all([
    import("@tauri-apps/plugin-updater"),
    import("@tauri-apps/plugin-process"),
  ]);
  const proxy = await updaterProxy();
  const update = await check({
    timeout: options.checkTimeoutMs ?? 30_000,
    ...(proxy ? { proxy } : {}),
  });
  if (!update) return { installed: false };

  const versionInfo = {
    targetVersion: update.version,
    ...(typeof update.currentVersion === "string" && update.currentVersion
      ? { currentVersion: update.currentVersion }
      : {}),
    ...(typeof update.body === "string" && update.body.trim() ? { notes: update.body } : {}),
  };
  // Report the found release before the download starts, so the startup gate
  // can distinguish "no update / check failed" from a later download failure.
  onProgress({ phase: "downloading", downloadedBytes: 0, ...versionInfo });

  let downloadedBytes = 0;
  let totalBytes: number | undefined;
  await update.downloadAndInstall((event) => {
    if (event.event === "Started") {
      totalBytes = event.data.contentLength;
      onProgress({
        phase: "downloading",
        downloadedBytes,
        totalBytes,
        ...versionInfo,
      });
    } else if (event.event === "Progress") {
      downloadedBytes += event.data.chunkLength;
      onProgress({
        phase: "downloading",
        downloadedBytes,
        totalBytes,
        ...versionInfo,
      });
    } else {
      onProgress({ phase: "installing", ...versionInfo });
    }
  });

  onProgress({ phase: "installing", ...versionInfo });
  await relaunch();
  return { installed: true, targetVersion: update.version };
}
