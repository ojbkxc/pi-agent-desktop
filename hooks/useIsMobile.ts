"use client";

import { useSyncExternalStore } from "react";
import { SPLIT_PANEL_MIN_WIDTH } from "@/lib/panel-layout";

// Mobile breakpoint shared with app/globals.css (max-width: 640px).
const MOBILE_QUERY = "(max-width: 640px)";

function subscribeToQuery(query: string, cb: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => {};
  const mql = window.matchMedia(query);
  mql.addEventListener("change", cb);
  return () => mql.removeEventListener("change", cb);
}

function queryMatches(query: string): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia(query).matches;
}

const subscribeMobile = (cb: () => void) => subscribeToQuery(MOBILE_QUERY, cb);
const getMobileSnapshot = () => queryMatches(MOBILE_QUERY);

function getServerSnapshot(): boolean {
  return false;
}

/**
 * Returns true when the viewport is at or below the mobile breakpoint.
 * SSR-safe: renders as desktop (false) on the server and first client paint,
 * then syncs to the real viewport after hydration.
 */
export function useIsMobile(): boolean {
  return useSyncExternalStore(subscribeMobile, getMobileSnapshot, getServerSnapshot);
}


// The file/workspace panel becomes a modal overlay below the split minimum,
// including compact desktop widths that are not mobile.
const COMPACT_WORKSPACE_QUERY = `(max-width: ${SPLIT_PANEL_MIN_WIDTH - 1}px)`;
const subscribeCompactWorkspace = (cb: () => void) => subscribeToQuery(COMPACT_WORKSPACE_QUERY, cb);
const getCompactWorkspaceSnapshot = () => queryMatches(COMPACT_WORKSPACE_QUERY);
export function useIsCompactWorkspace() {
  return useSyncExternalStore(subscribeCompactWorkspace, getCompactWorkspaceSnapshot, getServerSnapshot);
}
