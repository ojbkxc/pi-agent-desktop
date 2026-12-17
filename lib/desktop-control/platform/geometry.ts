// Adapted from Opensky's app/headless/capture.js and app/headless/runner.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// The 0..1000 grid is mapped onto the same pixel space that bounds(), cursor()
// and the input driver use, so a normalized target and a pixel move agree.

import type { Point, Rect, Region } from "../actions";

/** Same scaling as Opensky's capture: longest side at most 1440 px. */
export function fit(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, 1440 / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Map a 0..1000 grid rectangle onto a width × height area, kept inside it. */
export function region(arg: Region, width: number, height: number): Rect {
  const left = Math.min(width - 1, Math.max(0, Math.floor((width * arg.x) / 1000)));
  const top = Math.min(height - 1, Math.max(0, Math.floor((height * arg.y) / 1000)));
  return {
    x: left,
    y: top,
    width: Math.max(1, Math.min(width - left, Math.floor((width * arg.w) / 1000))),
    height: Math.max(1, Math.min(height - top, Math.floor((height * arg.h) / 1000))),
  };
}

/** Map a 0..1000 grid point onto the display bounds; matches Opensky's toScreen. */
export function toScreen(bounds: Rect, point: Point): Point {
  return {
    x: bounds.x + Math.min(bounds.width - 1, Math.round((point.x * bounds.width) / 1000)),
    y: bounds.y + Math.min(bounds.height - 1, Math.round((point.y * bounds.height) / 1000)),
  };
}

/**
 * A window ID in the backend's format, or null when no window has focus or
 * the answer cannot be read. Zero means no window on both backends.
 */
export function windowId(value: string, format: RegExp): string | null {
  return format.test(value) && !/^(0x)?0+$/i.test(value) ? value : null;
}
