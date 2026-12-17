// Adapted from Opensky's app/headless/runner.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// Electron-free batch executor. Only the seven input actions are supported:
// move, click, double_click, right_click, scroll, type, press. Electron-only
// actions (record, copy_region, label, box, line) and app launching (open) are
// intentionally omitted. Positions use the space of screen.bounds() and
// screen.cursor(), which must match driver.move().

import { setTimeout as sleep } from "node:timers/promises";
import {
  validate,
  type ClickCount,
  type DesktopStep,
  type InputDriver,
  type MouseButton,
  type Point,
  type Rect,
  type ScreenDriver,
} from "./actions";
import { movedDuringAction, pointerMode, typeWindowsText } from "./input-guard";

export type {
  ClickCount,
  DesktopStep,
  InputDriver,
  MouseButton,
  Point,
  Rect,
  ScreenDriver,
} from "./actions";
export { validate } from "./actions";

export interface RunnerOptions {
  driver: InputDriver;
  screen: ScreenDriver;
  platform?: string;
  slow?: boolean;
  pointer?: unknown;
  delay?: (ms: number) => Promise<void> | void;
  /** Override the platform default (Windows and Linux click at the pointer). */
  exactClick?: boolean;
}

export type VerifyStep = (step: DesktopStep, method: string) => Promise<void> | void;

export interface ActOptions {
  signal?: AbortSignal;
  /** Runs before every input and throws to stop the batch. */
  verify?: VerifyStep;
  /** Geometry the batch was bound/verified against. */
  bounds?: Rect;
}

export interface Runner {
  act(steps: DesktopStep[], options?: ActOptions): Promise<string>;
}

const defaultDelay = async (ms: number): Promise<void> => {
  await sleep(ms);
};

export function toScreen(bounds: Rect, { x, y }: { x: number; y: number }): Point {
  return {
    x: bounds.x + Math.min(bounds.width - 1, Math.round((x * bounds.width) / 1000)),
    y: bounds.y + Math.min(bounds.height - 1, Math.round((y * bounds.height) / 1000)),
  };
}

// Rejects the whole batch before any input. There are no Electron-only
// actions in this port; validate() rejects anything outside the seven actions.
export function supported(steps: unknown): DesktopStep[] {
  return validate(steps);
}

export function createRunner({
  driver,
  screen,
  platform = process.platform,
  slow = false,
  pointer,
  delay = defaultDelay,
  exactClick: exactClickOption,
}: RunnerOptions): Runner {
  const mode = pointerMode(pointer, platform);
  const windows = platform === "win32";
  // These drivers click wherever the pointer is, not at the point passed in.
  const exactClick = exactClickOption ?? (windows || platform === "linux");
  let busy = false;

  // Same policy as alignWindowsPointer, without Electron's DIP conversion:
  // the screen already reports the space the pointer move uses.
  async function align(
    target: Point,
    current: Point,
    { send, read }: {
      send: (method: string, ...args: unknown[]) => Promise<void>;
      read: () => Promise<Point>;
    },
  ): Promise<void> {
    const atTarget = (p: Point): boolean => p.x === target.x && p.y === target.y;
    if (atTarget(current)) return;
    await send("move", target);
    const observed = await read();
    if (atTarget(observed)) return;
    if (!movedDuringAction(mode, target, observed)) {
      await send("move", target);
      if (atTarget(await read())) return;
    }
    throw Error("Paused · The pointer moved off target");
  }

  async function execute(
    steps: DesktopStep[],
    signal?: AbortSignal,
    verify: VerifyStep = async () => {},
    geometry?: Rect,
  ): Promise<string> {
    let step: DesktopStep = steps[0] as DesktopStep;
    let keyTarget: string | null = null;
    const cancelled = (): void => {
      if (signal?.aborted) throw Error("Cancelled");
    };
    // A cancel can land during any await, so check right before every input.
    // verify() can take a while, so look at the pointer again after it.
    const send = async (method: string, ...args: unknown[]): Promise<void> => {
      await verify(step, method);
      cancelled();
      // A wheel event lands at the cursor on every platform. A positioned
      // scroll, like a click at the cursor, must land on the exact point.
      const current = await check();
      const exact =
        (method === "click" && exactClick) ||
        (method === "scroll" && step.x != null);
      if (exact && (current.x !== last.x || current.y !== last.y))
        throw Error("Paused · The pointer moved off target");
      cancelled();
      if (
        windows &&
        (method === "press" || method === "type") &&
        (!keyTarget || (driver.active?.() ?? null) !== keyTarget)
      )
        throw Error("Paused · The target changed. Ask again.");
      const sink = driver as unknown as Record<string, (...input: unknown[]) => Promise<void> | void>;
      await sink[method](...args);
      cancelled();
    };
    const read = async (): Promise<Point> => {
      const point = await screen.cursor();
      cancelled();
      return point;
    };
    const pause = async (ms: number): Promise<void> => {
      await delay(ms);
      cancelled();
    };
    // A bound batch moves in the geometry its targets were checked against.
    const bounds = geometry ?? (await screen.bounds());
    cancelled();
    let last = await screen.cursor();
    cancelled();
    const check = async (): Promise<Point> => {
      const current = await read();
      if (movedDuringAction(mode, last, current) || driver.typing())
        throw Error("Paused · You took control");
      return current;
    };
    for (const s of steps) {
      step = s;
      const a = s.action;
      cancelled();
      // verify() enforces the original approval. Also pin the foreground
      // window across the waits in send(), including the last cursor read.
      if (windows && (a === "press" || a === "type"))
        keyTarget = driver.active?.() ?? null;
      const pointerInput = a.includes("click") || a === "scroll";
      let observed = await check();
      if (s.x != null && (a === "move" || pointerInput)) {
        const p = toScreen(bounds, { x: s.x, y: s.y as number });
        const start = last;
        const frames = slow ? 16 : 1;
        for (let i = 1; i <= frames; i++) {
          // While verify() is pending, takeover is measured from the
          // previous position. Advance it only after the move succeeds.
          const next = {
            x: Math.round(start.x + ((p.x - start.x) * i) / frames),
            y: Math.round(start.y + ((p.y - start.y) * i) / frames),
          };
          await send("move", next);
          last = next;
          if (frames > 1) await pause(12);
        }
        if (a.includes("click")) await pause(15);
        if (a.includes("click") || (a === "scroll" && windows))
          observed = await check();
      }
      if (pointerInput && windows) await align(last, observed, { send, read });
      if (a.includes("click")) {
        const current = await check();
        if (exactClick) await align(last, current, { send, read });
        const button: MouseButton = a === "right_click" ? "right" : "left";
        const count: ClickCount = a === "double_click" ? 2 : 1;
        await send("click", last, button, count);
      }
      if (a === "scroll") {
        await check();
        await send("scroll", s.dy ?? 0);
      }
      if (a === "press") await send("press", s.text ?? "", signal);
      // Paced like the app, stopping once the foreground window changes. Each
      // character still goes through send(), so cancel and verify apply.
      if (a === "type" && windows)
        await typeWindowsText(
          s.text ?? "",
          { active: () => driver.active?.() ?? null, type: (c) => send("type", c) },
          check,
          pause,
          keyTarget,
        );
      else if (a === "type") {
        // One code point per helper on Linux, so focus, takeover and cancel
        // are checked before each one, and a cancel stops the running helper.
        const linux = platform === "linux";
        const text = s.text ?? "";
        const chunks = linux ? [...text] : (text.match(/[\s\S]{1,60}/gu) ?? []);
        for (const chunk of chunks) {
          await check();
          await send("type", chunk, signal);
          await pause(12);
        }
      }
      await pause(slow ? 250 : 55);
    }
    return "";
  }

  // verify(step, method) runs before every input and throws to stop the batch.
  // `bounds` is the geometry verify() checks the display against.
  async function act(
    steps: DesktopStep[],
    { signal, verify, bounds }: ActOptions = {},
  ): Promise<string> {
    supported(steps);
    if (busy) throw Error("Paused · Another action is pending.");
    busy = true;
    try {
      return await execute(steps, signal, verify, bounds);
    } finally {
      busy = false;
    }
  }

  return { act };
}
