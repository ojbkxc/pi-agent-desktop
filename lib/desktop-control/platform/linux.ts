// Adapted from Opensky's app/linux.js and app/headless/capture.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// Linux input through xdotool (X11) or hyprctl/wtype/wlrctl (Hyprland).
// Deliberately unprivileged: never interpolate a prompt into a shell, always
// pass argv arrays and send typed text on stdin.

import { normalizeShortcut, type InputDriver, type MouseButton, type Point } from "../actions";
import type { Exec } from "./exec";
import { windowId } from "./geometry";

export interface HyprMonitor {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LinuxChord {
  mods: string[];
  key: string;
}

const symbols: Record<string, string> = {
  enter: "Return",
  tab: "Tab",
  backspace: "BackSpace",
  space: "space",
  escape: "Escape",
  delete: "Delete",
  home: "Home",
  end: "End",
  left: "Left",
  up: "Up",
  down: "Down",
  right: "Right",
  pageup: "Prior",
  pagedown: "Next",
  "-": "minus",
  "=": "equal",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "[": "bracketleft",
  "]": "bracketright",
};

const modifiers: Record<string, string> = {
  ctrl: "ctrl",
  primary: "ctrl",
  alt: "alt",
  shift: "shift",
  meta: "super",
};

export function chord(value: string): LinuxChord {
  const parts = normalizeShortcut(value)
    .split("+")
    .map((part) => part.trim());
  const key = parts.pop() ?? "";
  if (
    parts.length > 4 ||
    parts.some((modifier) => !Object.hasOwn(modifiers, modifier)) ||
    (!/^[a-z0-9]$/.test(key) && !Object.hasOwn(symbols, key))
  ) {
    throw Error("Unsupported shortcut");
  }
  return { mods: parts.map((modifier) => modifiers[modifier]), key: symbols[key] || key };
}

export function scrollSteps(dy: number): number {
  return Math.sign(dy) * Math.max(1, Math.round(Math.abs(dy) / 100));
}

async function readHyprJson(
  exec: Exec,
  args: readonly string[],
  errorMessage: string,
): Promise<unknown> {
  const raw = String(await exec("hyprctl", args));
  try {
    return JSON.parse(raw);
  } catch {
    // A JSON parser error can include raw window titles; never forward it.
    throw Error(errorMessage);
  }
}

export async function hyprMonitor(exec: Exec): Promise<HyprMonitor> {
  const monitors = await readHyprJson(exec, ["-j", "monitors"], "Cannot read the Hyprland display.");
  if (!Array.isArray(monitors) || monitors.length !== 1) {
    throw Error("Hyprland control currently requires a single active output.");
  }
  const monitor = monitors[0] as Record<string, unknown>;
  const { x, y, width, height, scale, transform, name } = monitor;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    typeof scale !== "number" ||
    typeof transform !== "number" ||
    typeof name !== "string" ||
    !(scale > 0) ||
    ![x, y, width, height].every(Number.isFinite) ||
    !Number.isFinite(transform)
  ) {
    throw Error("Cannot read the Hyprland display.");
  }
  const rotated = transform % 2 === 1;
  return {
    name,
    x,
    y,
    width: Math.round((rotated ? height : width) / scale),
    height: Math.round((rotated ? width : height) / scale),
  };
}

export async function hyprCursor(exec: Exec): Promise<Point> {
  const value = await readHyprJson(exec, ["-j", "cursorpos"], "Cannot read the Hyprland pointer.");
  const candidate = (value ?? {}) as { x?: unknown; y?: unknown };
  const { x, y } = candidate;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw Error("Cannot read the Hyprland pointer.");
  }
  return { x, y };
}

export async function hyprActiveWindow(exec: Exec): Promise<string | null> {
  const value = await readHyprJson(exec, ["-j", "activewindow"], "Cannot read the Hyprland focus.");
  const address = value && typeof value === "object" ? (value as { address?: unknown }).address : undefined;
  if (typeof address !== "string") return null;
  return windowId(address.trim(), /^0x[0-9a-f]+$/i);
}

export function linuxInput(exec: Exec, env: NodeJS.ProcessEnv = process.env): InputDriver {
  const hypr = Boolean(env.HYPRLAND_INSTANCE_SIGNATURE);

  function supported(): void {
    if (!hypr && env.WAYLAND_DISPLAY) {
      throw Error("Input requires Hyprland or an X11 session.");
    }
  }

  async function dispatch(expr: string): Promise<void> {
    const output = await exec("hyprctl", ["dispatch", expr]);
    if (String(output).trim() !== "ok") {
      throw Error("Hyprland rejected the action. Check your Hyprland version.");
    }
  }

  return {
    typing: () => false,
    // Focus checks on Linux go through ScreenDriver.focus(); no sync handle.
    active: () => null,

    async move({ x, y }: Point): Promise<void> {
      supported();
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
        throw Error("Invalid pointer coordinates.");
      }
      if (hypr) {
        await dispatch("hl.dsp.cursor.move({ x = " + x + ", y = " + y + " })");
        return;
      }
      await exec("xdotool", ["mousemove", String(x), String(y)]);
    },

    async click(_point: Point, button: MouseButton, count: number): Promise<void> {
      supported();
      if (hypr) {
        for (let i = 0; i < count; i++) {
          await exec("wlrctl", ["pointer", "click", button]);
        }
        return;
      }
      await exec("xdotool", [
        "click",
        "--repeat",
        String(count),
        button === "right" ? "3" : "1",
      ]);
    },

    async scroll(dy: number): Promise<void> {
      supported();
      if (!dy) return;
      const steps = scrollSteps(dy);
      if (hypr) {
        await exec("wlrctl", ["pointer", "scroll", String(steps), "0"]);
        return;
      }
      await exec("xdotool", [
        "click",
        "--repeat",
        String(Math.abs(steps)),
        "--delay",
        "12",
        dy > 0 ? "5" : "4",
      ]);
    },

    async press(value: string, signal?: AbortSignal): Promise<void> {
      supported();
      signal?.throwIfAborted();
      const { mods, key } = chord(value);
      if (hypr) {
        const wtypeMods = mods.map((modifier) => (modifier === "super" ? "logo" : modifier));
        await exec("wtype", [
          ...wtypeMods.flatMap((modifier) => ["-M", modifier]),
          "-k",
          key,
          ...[...wtypeMods].reverse().flatMap((modifier) => ["-m", modifier]),
        ]);
        return;
      }
      try {
        await exec(
          "xdotool",
          ["key", "--clearmodifiers", [...mods, key].join("+")],
          undefined,
          signal,
        );
      } catch (error) {
        // Stop can land between key down and key up. Only release keys in this
        // shortcut, in reverse order, without the cancelled signal.
        if (signal?.aborted) {
          await exec("xdotool", ["keyup", key, ...[...mods].reverse()]).catch(() => {});
        }
        throw error;
      }
    },

    async type(text: string, signal?: AbortSignal): Promise<void> {
      supported();
      signal?.throwIfAborted();
      if (hypr) {
        await exec("wtype", ["-"], text, signal);
        return;
      }
      await exec("xdotool", ["type", "--delay", "0", "--file", "-"], text, signal);
    },
  };
}
