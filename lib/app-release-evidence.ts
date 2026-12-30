import type { AppReleaseHighlights } from "./app-update-types";
import { APP_REPOSITORY, APP_VERSION } from "./branding";
import { compareAppVersions } from "./app-updates";

/** The release listing is not an updater receipt. Accept only the configured
 * compatible repository, local package version, and internally consistent state.
 * Neither a cached error nor an unknown/unpublished result proves up-to-date. */
export type CompatibleReleaseEvidence =
  | { kind: "checking" | "failed" | "unverified" | "unpublished" }
  | { kind: "latest" | "ahead" | "available"; latestVersion: string; releaseUrl: string; highlights?: AppReleaseHighlights };

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
function releaseLink(value: unknown, version: string): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.origin !== "https://github.com" || url.username || url.password || url.search || url.hash) return null;
    const prefix = `/${APP_REPOSITORY}/releases/tag/`;
    if (!url.pathname.startsWith(prefix)) return null;
    const tag = decodeURIComponent(url.pathname.slice(prefix.length));
    if (tag.replace(/^v/i, "") !== version || tag.includes("/")) return null;
    return url.href;
  } catch { return null; }
}
function releaseHighlights(value: unknown): AppReleaseHighlights | undefined {
  if (!isRecord(value)) return;
  const strings = (list: unknown): string[] | null => Array.isArray(list) && list.length <= 8 && list.every(item => typeof item === "string" && item.length <= 80) ? list : null;
  const en = strings(value.en), zh = strings(value.zh);
  return en && zh ? { en, zh } : undefined;
}
export function decodeCompatibleRelease(value: unknown): CompatibleReleaseEvidence {
  if (!isRecord(value) || !Array.isArray(value.components)) return { kind: "unverified" };
  if (value.errors !== undefined) {
    if (!Array.isArray(value.errors) || value.errors.some(error => !isRecord(error) || typeof error.project !== "string")) return { kind: "unverified" };
    if (value.errors.some(error => error.project === "pi-agent-desktop")) return { kind: "failed" };
  }
  const matches = value.components.filter(component => isRecord(component) && component.project === "pi-agent-desktop");
  if (matches.length !== 1) return { kind: "unverified" };
  const release = matches[0];
  if (release.repository !== APP_REPOSITORY || typeof release.currentVersion !== "string" || typeof release.updateAvailable !== "boolean") return { kind: "unverified" };
  try {
    // The component version is the same bundled package value on the server.
    // A different value can indicate a stale client/server pairing; it is not
    // permission to install anything the UI did not actually review.
    if (release.currentVersion !== APP_VERSION) return { kind: "unverified" };
    if (release.releaseStatus === "unpublished" && release.latestVersion === null && release.releaseUrl === null && !release.updateAvailable) return { kind: "unpublished" };
    if (release.releaseStatus !== "available" || typeof release.latestVersion !== "string") return { kind: "unverified" };
    const comparison = compareAppVersions(release.latestVersion, APP_VERSION);
    const url = releaseLink(release.releaseUrl, release.latestVersion);
    if (!url || release.updateAvailable !== (comparison > 0)) return { kind: "unverified" };
    return { kind: comparison > 0 ? "available" : comparison === 0 ? "latest" : "ahead", latestVersion: release.latestVersion,
      releaseUrl: url, highlights: releaseHighlights(release.highlights) };
  } catch { return { kind: "unverified" }; }
}
