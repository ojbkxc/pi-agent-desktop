// Adapted from Opensky's app/input-guard.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// Pure pointer/keyboard takeover detection and Windows-specific key helpers.
// No Electron APIs are used: the caller supplies raw cursor positions, key
// states and injection callbacks.

import { setTimeout as sleep } from "node:timers/promises";
import type { Point } from "./actions";

export type PointerMode = "sensitive" | "standard" | "controller";

// Distances use the logical screen coordinates reported by the desktop.
const limits: Record<PointerMode, number> = {
  sensitive: 5,
  standard: 10,
  controller: 16,
};

export function pointerMode(value: unknown, platform: string = process.platform): PointerMode {
  if (typeof value === "string" && Object.hasOwn(limits, value)) return value as PointerMode;
  return platform === "win32" ? "standard" : "sensitive";
}

const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

// While executing, always measure from the intended position. An accepted
// offset must never let the next step drift farther from its target.
export function movedDuringAction(
  mode: unknown,
  expected: Point,
  current: Point,
): boolean {
  return distance(expected, current) > limits[pointerMode(mode)];
}

// Start fresh for each model wait. Only Controller follows gradual drift.
// Compare before following, and cap both the per-sample and total allowance
// so a long event-loop stall or a series of small moves can't hide a takeover.
export function watchMovement(
  mode: unknown,
): (point: Point, now?: number) => boolean {
  const limit = Math.max(6, limits[pointerMode(mode)]);
  let origin: Point | undefined;
  let anchor: Point | undefined;
  let previous: number | undefined;
  return (point: Point, now: number = performance.now()) => {
    if (!origin || !anchor) {
      origin = anchor = point;
      previous = now;
      return false;
    }
    const offset = distance(anchor, point);
    if (offset > limit) return true;
    if (mode === "controller") {
      if (distance(origin, point) > 64) return true;
      // Allow up to 25 logical pixels per second of slow stick drift.
      const allowance = Math.min(150, Math.max(0, now - (previous as number))) / 40;
      previous = now;
      const fraction = offset ? Math.min(1, allowance / offset) : 0;
      anchor = {
        x: anchor.x + (point.x - anchor.x) * fraction,
        y: anchor.y + (point.y - anchor.y) * fraction,
      };
    }
    return false;
  };
}

/** Physical-coordinate conversion used by the Windows pointer realignment. */
export interface WindowsAlignScreen {
  dipToScreenPoint(point: Point): Point;
  getCursorScreenPoint(): Point;
}

// Windows sends a click wherever the cursor is. Use the user's tolerance to
// decide whether to retry a drifting pointer, never to accept a nearby click.
export function alignWindowsPointer(
  target: Point,
  current: Point,
  screen: WindowsAlignScreen,
  move: (point: Point) => void,
  mode?: unknown,
): void {
  const atTarget = (p: Point): boolean => p.x === target.x && p.y === target.y;
  if (atTarget(current)) return;
  const physical = screen.dipToScreenPoint(target);
  move(physical);
  const observed = screen.getCursorScreenPoint();
  if (atTarget(observed)) return;
  if (mode && !movedDuringAction(mode, target, observed)) {
    move(physical);
    if (atTarget(screen.getCursorScreenPoint())) return;
  }
  throw Error("Paused · The pointer moved off target");
}

export function* windowsKeys(held: (vk: number) => number): Generator<number> {
  for (let vk = 8; vk < 223; vk++) {
    // VK_GAMEPAD_A through VK_GAMEPAD_RIGHT_THUMBSTICK_LEFT are controller
    // states. A separately mapped keyboard key still counts as typing.
    if (vk >= 0xc3 && vk <= 0xda) continue;
    if (held(vk) < 0) yield vk;
  }
}

export function windowsTyping(held: (vk: number) => number): boolean {
  return !windowsKeys(held).next().done;
}

export interface WindowsTypeDriver {
  active(): unknown;
  type(character: string): Promise<void> | void;
}

// Notepad can repeat the last VK_PACKET character in a burst. Give the
// receiving window time to process each code point, including surrogate pairs.
// The caller must supply the window selected before any approval wait.
export async function typeWindowsText(
  text: string,
  driver: WindowsTypeDriver,
  check: () => unknown,
  delay: (ms: number) => Promise<void> | void,
  target: unknown,
): Promise<void> {
  for (const character of text) {
    await check();
    if (!target || driver.active() !== target)
      throw Error("Paused · The target changed. Ask again.");
    await driver.type(character);
    await delay(15);
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("This operation was aborted");
    error.name = "AbortError";
    throw error;
  }
}

export interface WaitForReleaseOptions {
  signal?: AbortSignal;
  interrupted: () => boolean;
  delay?: (ms: number) => Promise<void> | void;
  now?: () => number;
}

const defaultDelay = async (ms: number): Promise<void> => {
  await sleep(ms);
};

// Windows fires on key down. Only keys held at the first sample may
// remain down, and each loses its exception as soon as it's released.
export async function waitForRelease(
  held: (vk: number) => number,
  allowed: Iterable<number>,
  {
    signal,
    interrupted,
    delay = defaultDelay,
    now = () => performance.now(),
  }: WaitForReleaseOptions,
): Promise<void> {
  let remaining = new Set(allowed);
  const deadline = now() + 600;
  for (;;) {
    throwIfAborted(signal);
    const down = [...windowsKeys(held)];
    if (
      now() >= deadline ||
      interrupted() ||
      [1, 2, 4, 5, 6].some((button) => held(button) < 0) ||
      down.some((key) => !remaining.has(key))
    )
      throw Error("Paused · You took control");
    if (!down.length) return;
    remaining = new Set(down);
    await delay(12);
  }
}

export function waitForApprovalRelease(
  held: (vk: number) => number,
  options: WaitForReleaseOptions,
): Promise<void> {
  // Ctrl+Shift+Enter including the left and right modifier variants.
  return waitForRelease(held, [13, 16, 17, 0xa0, 0xa1, 0xa2, 0xa3], options);
}

export function waitForEnterRelease(
  held: (vk: number) => number,
  options: WaitForReleaseOptions,
): Promise<void> {
  return waitForRelease(held, [13], options);
}
