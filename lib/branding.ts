/**
 * Local product branding.
 *
 * Keep this separate from the upstream package/repository names so syncing a
 * newer agegr/pi-web release cannot silently change the user-facing brand.
 */
import independentConfig from "../src-tauri/tauri.independent.dev.conf.json";

/** A positive marker from either the compile-time bundle or runtime is
 * sufficient to deny the compatible release channel. A mismatch must never
 * enable stable update access. Actual independent development supplies both. */
export function isIndependentDevelopment(): boolean {
  // Next replaces the public marker at compile time, including in a WebView
  // without a Node process global. Standalone browser fixtures may omit it.
  try {
    if (process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV === "1") return true;
  } catch {
    // Browser-only bundle with no process shim.
  }
  return typeof process !== "undefined" && process.env.PI_AGENT_INDEPENDENT_DEV === "1";
}

export const INDEPENDENT_PRODUCT_NAME = independentConfig.productName;
export const INDEPENDENT_APP_IDENTIFIER = independentConfig.identifier;
export const PRODUCT_NAME = isIndependentDevelopment() ? INDEPENDENT_PRODUCT_NAME : "Pi Agent";

import desktopPackage from "../src-tauri/pi-agent-desktop-package.json";

/** Name and version of this packaged desktop distribution. */
export const APP_DISTRIBUTION_NAME = "pi-agent-desktop" as const;
/**
 * The repository this build actually ships from.
 *
 * The fork publishes its own signed releases, so pointing these at upstream
 * would tell users a newer version exists that they cannot install — and would
 * break outright if upstream ever disappeared. `src-tauri/tauri.conf.json`'s
 * updater endpoint already names this fork; these must name the same place.
 */
export const APP_REPOSITORY = "ojbkxc/pi-agent-desktop" as const;
export const APP_REPOSITORY_URL = `https://github.com/${APP_REPOSITORY}` as const;
export const APP_RELEASES_URL = `${APP_REPOSITORY_URL}/releases` as const;
export const APP_VERSION = desktopPackage.version;
export const APP_VERSION_DISPLAY = APP_VERSION.endsWith(".0")
  ? APP_VERSION.slice(0, -2)
  : APP_VERSION;
