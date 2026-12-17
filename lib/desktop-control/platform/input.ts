// Adapted from Opensky's app/native.js and app/linux.js (MIT License,
// Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// Input drivers:
// - macOS: CoreGraphics events via koffi (no helper process on the input path)
// - Windows: user32 SendInput/SetCursorPos/mouse_event via koffi
// - Linux: xdotool on X11, hyprctl/wtype/wlrctl on Hyprland
// Coordinates are the same space as ScreenDriver.bounds()/cursor().

import type { ClickCount, InputDriver, MouseButton, Point } from "../actions";
import { type Exec, type ExecOptions, createExec } from "./exec";
import { type KoffiLike } from "./ffi";
import { createPress } from "./keyboard";
import { createQuartzInput, type MacInputNative } from "./native-mac";
import { createUser32Input, type WindowsInputNative } from "./native-windows";
import { linuxInput } from "./linux";

export interface InputOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Injected subprocess runner for Linux (tests). */
  exec?: Exec;
  /** Injected native input binding for macOS/Windows (tests). */
  native?: MacInputNative | WindowsInputNative;
  /** Injected koffi-compatible FFI module (tests). */
  ffi?: KoffiLike;
  /** Default helper timeout in ms for Linux helpers (defaults to 6000). */
  timeoutMs?: number;
  /** Injected spawn used when `exec` is not provided (tests). */
  spawn?: ExecOptions["spawn"];
}

export function createInputDriver(options: InputOptions = {}): InputDriver {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;

  if (platform === "linux") {
    const exec =
      options.exec ??
      createExec({
        env,
        platform,
        timeoutMs: options.timeoutMs ?? 6000,
        maxBuffer: 48 * 1024 * 1024,
        spawn: options.spawn,
      });
    return linuxInput(exec, env);
  }

  if (platform === "darwin") {
    const native = (options.native as MacInputNative | undefined) ?? createQuartzInput(options.ffi);
    const press = createPress(true, native.key);
    return {
      typing: () => native.typing(),
      move: async (point: Point): Promise<void> => {
        native.move(point);
      },
      click: async (point: Point, button: MouseButton, count: ClickCount): Promise<void> => {
        native.click(point, button, count);
      },
      scroll: async (dy: number): Promise<void> => {
        native.scroll(dy);
      },
      type: async (text: string, signal?: AbortSignal): Promise<void> => {
        signal?.throwIfAborted();
        native.type(text);
      },
      press: async (value: string, signal?: AbortSignal): Promise<void> => {
        signal?.throwIfAborted();
        press(value);
      },
      active: () => null,
    };
  }

  if (platform === "win32") {
    const native =
      (options.native as WindowsInputNative | undefined) ?? createUser32Input(options.ffi);
    const press = createPress(false, native.key);
    return {
      typing: () => native.typing(),
      move: async (point: Point): Promise<void> => {
        native.move(point);
      },
      click: async (point: Point, button: MouseButton, count: ClickCount): Promise<void> => {
        native.click(point, button, count);
      },
      scroll: async (dy: number): Promise<void> => {
        native.scroll(dy);
      },
      type: async (text: string, signal?: AbortSignal): Promise<void> => {
        signal?.throwIfAborted();
        native.type(text);
      },
      press: async (value: string, signal?: AbortSignal): Promise<void> => {
        signal?.throwIfAborted();
        press(value);
      },
      active: () => native.active(),
    };
  }

  throw Error("Input is not supported on " + platform + ".");
}
