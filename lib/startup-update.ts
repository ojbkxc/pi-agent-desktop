/**
 * Startup update gate state machine, kept out of the React component so the
 * check-failure / update-found / download-failure distinctions are testable
 * without a DOM.
 *
 * Rules (mirrors hint's UpdateGate):
 * - A failure to check for an update (network, updater unavailable, malformed
 *   manifest) must let the app start; an update gate must never brick startup.
 * - Once the updater reports a target version, the gate stays blocking until
 *   the install completes and relaunches the app. A download/install failure
 *   shows an error state with retry; there is no silent skip.
 */
import type { DesktopUpgradeProgress, DesktopUpgradeResult } from "./desktop-updater";

export type StartupUpdateState =
  | { phase: "checking" }
  | { phase: "updating"; progress: DesktopUpgradeProgress }
  | { phase: "error"; message: string; progress?: DesktopUpgradeProgress };

export interface StartupUpdateAttemptOptions {
  install: (onProgress: (progress: DesktopUpgradeProgress) => void) => Promise<DesktopUpgradeResult>;
  onState: (state: StartupUpdateState) => void;
  /** Called when no update applies (or the check failed): let the app start. */
  onReady: () => void;
  /** False once the component unmounted or a newer retry superseded this attempt. */
  isCurrent?: () => boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function runStartupUpdateAttempt(options: StartupUpdateAttemptOptions): void {
  const { install, onState, onReady } = options;
  const isCurrent = options.isCurrent ?? (() => true);
  let sawUpdate = false;
  let lastProgress: DesktopUpgradeProgress | undefined;

  onState({ phase: "checking" });

  const handleFailure = (error: unknown): void => {
    if (!isCurrent()) return;
    if (!sawUpdate) {
      // We never got far enough to know whether an update exists: allow
      // startup instead of trapping the user behind a broken update server.
      onReady();
      return;
    }
    onState({ phase: "error", message: errorMessage(error), progress: lastProgress });
  };

  const onProgress = (progress: DesktopUpgradeProgress): void => {
    if (!isCurrent()) return;
    if (progress.phase === "checking") {
      onState({ phase: "checking" });
      return;
    }
    if (progress.targetVersion) sawUpdate = true;
    lastProgress = progress;
    onState({ phase: "updating", progress });
  };

  let pending: Promise<DesktopUpgradeResult>;
  try {
    pending = install(onProgress);
  } catch (error) {
    handleFailure(error);
    return;
  }

  void pending.then((result) => {
    if (!isCurrent()) return;
    if (!result.installed) {
      if (sawUpdate) {
        onState({
          phase: "error",
          message: "The updater did not install the new version.",
          progress: lastProgress,
        });
      } else {
        onReady();
      }
      return;
    }
    // downloadAndInstall() + relaunch() normally exit the process; if it
    // returns anyway, keep the gate blocking on the installed version rather
    // than letting an old build into the main UI.
    const installed: DesktopUpgradeProgress = {
      ...(lastProgress ?? {}),
      phase: "installing",
      ...(result.targetVersion ? { targetVersion: result.targetVersion } : {}),
    };
    lastProgress = installed;
    onState({ phase: "updating", progress: installed });
  }).catch(handleFailure);
}
