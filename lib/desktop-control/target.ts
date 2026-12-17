// Adapted from Opensky's app/headless/target.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// The terminal prompt takes focus and can cover the target, and the user may
// move the pointer while answering. So a guarded batch is bound to what was on
// screen when the prompt appeared, and only runs once that is back.

import { setTimeout as sleepTimer } from "node:timers/promises";
import type { DesktopStep, Rect, Region, ScreenDriver } from "./actions";

export type { DesktopStep, Point, Rect, Region, ScreenDriver } from "./actions";

export const pointer = (action: string): boolean =>
  action.includes("click") || action === "scroll";
export const keyboard = (action: string): boolean =>
  action === "type" || action === "press";

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const changed = (): Error => Error("Paused · The target changed. Ask again.");
const cancelled = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw Error("Cancelled");
};

// About the patch the app compares around a click, in the 0–1000 grid.
export function patch({ x, y }: { x: number; y: number }, bounds: Rect): Region {
  const w = Math.min(1000, 240000 / bounds.width);
  const h = Math.min(1000, 108000 / bounds.height);
  const start = (v: number, size: number): number =>
    Math.min(1000 - size, Math.max(0, v - size / 2));
  return { x: start(x, w), y: start(y, h), w, h };
}

export interface RetargetError extends Error {
  retarget?: DesktopStep;
}

export interface BindTargetOptions {
  signal?: AbortSignal;
  /** Whether the batch will be approved (needs per-pointer region patches). */
  review?: boolean;
  patience?: number;
  interval?: number;
  onWait?: () => void;
  now?: () => number;
  delay?: (ms: number) => Promise<void> | void;
}

export interface ReadyOptions {
  patience?: number;
  interval?: number;
  onWait?: () => void;
}

export interface BoundTarget {
  steps: DesktopStep[];
  bounds: Rect;
  /**
   * Before every input of the approved batch. A thrown error with `retarget`
   * names the first step that needs a new approval.
   */
  verify(step: DesktopStep, method: string): Promise<void>;
  ready(options?: ReadyOptions): Promise<void>;
}

/**
 * `review` is whether the batch will be approved. With or without a prompt,
 * model keys are bound to the focused window, so they need one that can be
 * read: even a pointer move can shift focus under focus-follows-mouse.
 */
export async function bindTarget(
  steps: DesktopStep[],
  screen: ScreenDriver,
  options: BindTargetOptions = {},
): Promise<BoundTarget> {
  const {
    signal,
    review = true,
    patience: defaultPatience = 15000,
    interval: defaultInterval = 150,
    onWait: defaultOnWait,
    now = () => Date.now(),
    delay = async (ms: number): Promise<void> => {
      await sleepTimer(ms);
    },
  } = options;

  // Every capture can be slow, and a cancelled batch must not take another.
  const read = async <T>(promise: Promise<T> | T): Promise<T> => {
    const value = await promise;
    cancelled(signal);
    return value;
  };
  cancelled(signal);
  const bounds = await read(screen.bounds());
  const at = await read(screen.cursor());

  // Model clicks and scrolls without a position use the latest pointer in the
  // batch, or the cursor as it was before the batch started.
  let positioned: { x: number; y: number } | null = null;
  const bound = steps.map((s) => {
    if (
      s.x != null &&
      s.y != null &&
      (s.action === "move" || pointer(s.action))
    ) {
      positioned = { x: s.x, y: s.y };
      return s;
    }
    if (!review || !pointer(s.action) || s.x != null) return s;
    if (positioned !== null) return { ...s, ...positioned };
    const x = ((at.x - bounds.x) * 1000) / bounds.width;
    const y = ((at.y - bounds.y) * 1000) / bounds.height;
    if (!(x >= 0 && y >= 0 && x < 1000 && y < 1000))
      throw Error("Pointer outside the primary display.");
    return { ...s, x, y };
  });

  // A click can move focus or change what is on screen, so a later step whose
  // target no longer matches stops the batch there, and the rest is bound and
  // approved again. Before that, any mismatch stops the batch.
  const first = bound.findIndex((s) => s.action.includes("click"));
  const later = new Set(first < 0 ? [] : bound.slice(first + 1));

  const focus = async (): Promise<string | null> => {
    let id: string | null = null;
    try {
      id = (await screen.focus?.()) || null;
    } catch {}
    cancelled(signal);
    return id;
  };
  const typing = bound.some((s) => keyboard(s.action));
  const window = typing ? await focus() : null;
  if (typing && !window)
    throw Error(
      "Paused · Can’t check which window has focus here, so this typing can’t be checked.",
    );

  const patches = new Map<DesktopStep, Region>(
    bound
      .filter((s) => review && pointer(s.action))
      .map((s) => [
        s,
        patch({ x: s.x as number, y: s.y as number }, bounds),
      ]),
  );
  const look = async (s: DesktopStep): Promise<string> => {
    const region = patches.get(s);
    if (!region) throw changed();
    if (!screen.crop)
      throw Error("Screen driver cannot capture target regions for approval.");
    return read(screen.crop(region, signal));
  };
  const expected = new Map<DesktopStep, string>();
  for (const s of patches.keys()) expected.set(s, await look(s));
  const shown = async (s: DesktopStep): Promise<boolean> =>
    same(await look(s), expected.get(s));

  const display = async (): Promise<void> => {
    if (!same(await read(screen.bounds()), bounds)) throw changed();
  };
  // Focus and occlusion come back once the user leaves the terminal.
  const restored = async (): Promise<boolean> => {
    if (window && (await focus()) !== window) return false;
    for (const s of patches.keys()) if (!(await shown(s))) return false;
    return true;
  };
  const started = new Set<DesktopStep>();
  const mismatch = (step: DesktopStep): RetargetError => {
    if (!later.has(step) || started.has(step)) return changed();
    return Object.assign(
      Error("Paused · The target changed after a click. Ask again."),
      { retarget: step },
    );
  };

  return {
    steps: bound,
    bounds,
    verify: async (step: DesktopStep, method: string): Promise<void> => {
      await display();
      const checkPatch = review && (method === "click" || method === "scroll");
      const ok = keyboard(step.action)
        ? (await focus()) === window
        : !checkPatch || (await shown(step));
      if (!ok) throw mismatch(step);
      // Moving onto a target sends nothing it could receive.
      if (method !== "move") started.add(step);
    },
    ready: async (readyOptions: ReadyOptions = {}): Promise<void> => {
      const {
        patience = defaultPatience,
        interval = defaultInterval,
        onWait = defaultOnWait,
      } = readyOptions;
      const deadline = now() + patience;
      // Answering needs the terminal focused. If the typing would go to that
      // same window, it would reach the CLI's own input. If the answering
      // window can't be read, it may be that one.
      if (window) {
        const answered = await focus();
        if (!answered)
          throw Error(
            "Paused · Can’t check which window answered the prompt. Nothing was sent.",
          );
        if (answered === window)
          throw Error(
            "Paused · This would type into the terminal running the agent. Nothing was sent.",
          );
      }
      for (let waited = false; ; waited = true) {
        cancelled(signal);
        await display();
        if (await restored()) {
          cancelled(signal);
          return;
        }
        if (now() >= deadline) throw changed();
        if (!waited) onWait?.();
        await delay(interval);
      }
    },
  };
}
