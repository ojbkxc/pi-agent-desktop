// Adapted from Opensky's app/native.js and app/headless/capture.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// Windows bindings through user32.dll via koffi. Per-monitor DPI awareness
// makes SetCursorPos, GetCursorPos and the screen metrics all use physical
// pixels, the same space PowerShell captures in.

import type { MouseButton, Point, Rect } from "../actions";
import { windowsTyping } from "../input-guard";
import { defineStruct, type KoffiLike, loadKoffi } from "./ffi";

export interface WindowsScreenNative {
  bounds(): Rect;
  cursor(): Point;
  active?(): string | null;
}

export interface WindowsInputNative {
  active(): string | null;
  typing(): boolean;
  enterHeld(): boolean;
  move(point: Point): void;
  click(point: Point, button: MouseButton, count: number): void;
  scroll(dy: number): void;
  key(code: number, down: boolean, mask?: number): void;
  type(value: string): void;
}

function handleString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint" || typeof value === "number" || typeof value === "string") {
    if (!value || value === "0") return null;
    return String(value);
  }
  const str = String(value);
  return !str || str === "0" ? null : str;
}

export function createUser32Screen(ffi: KoffiLike = loadKoffi()): WindowsScreenNative {
  const lib = ffi.load("user32.dll");
  const aware = lib.func("int SetProcessDpiAwarenessContext(intptr_t)");
  const metric = lib.func("int GetSystemMetrics(int)");
  // Declaring the struct registers it for GetCursorPos's out parameter.
  defineStruct(ffi, "SkyCapturePOINT", { x: "int32_t", y: "int32_t" });
  const where = lib.func("int GetCursorPos(_Out_ SkyCapturePOINT *)");
  const foreground = lib.func("uintptr_t GetForegroundWindow()");
  // If awareness was already fixed by a manifest the call fails harmlessly and
  // the three calls still agree with each other.
  aware(-4);
  return {
    bounds: (): Rect => ({ x: 0, y: 0, width: Number(metric(0)), height: Number(metric(1)) }),
    cursor(): Point {
      const p: Record<string, number> = {};
      if (!where(p)) throw Error("Windows could not read the pointer.");
      return { x: Number(p.x), y: Number(p.y) };
    },
    active: () => handleString(foreground()),
  };
}

export function createUser32Input(ffi: KoffiLike = loadKoffi()): WindowsInputNative {
  const lib = ffi.load("user32.dll");
  const aware = lib.func("int SetProcessDpiAwarenessContext(intptr_t)");
  const move = lib.func("int SetCursorPos(int, int)");
  const mouse = lib.func(
    "void mouse_event(uint32_t, uint32_t, uint32_t, uint32_t, uintptr_t)",
  );
  const send = lib.func("uint32_t SendInput(uint32_t, const void *, int)");
  const foreground = lib.func("uintptr_t GetForegroundWindow()");
  const held = lib.func("int16_t GetAsyncKeyState(int)");
  aware(-4);

  // Page Up through the arrows and Delete share scan codes with the keypad.
  // Without the extended flag, Num Lock makes Windows release Shift around them.
  const extended = new Set([33, 34, 35, 36, 37, 38, 39, 40, 46]);
  function key(code: number, down: boolean, unicode = false): void {
    const b = Buffer.alloc(40);
    b.writeUInt32LE(1);
    b.writeUInt16LE(code, unicode ? 10 : 8);
    b.writeUInt32LE((unicode ? 4 : extended.has(code) ? 1 : 0) | (down ? 0 : 2), 12);
    if (!send(1, b, 40)) throw Error("Windows blocked input to this window.");
  }

  return {
    active: () => handleString(foreground()),
    typing: () => windowsTyping((vk) => Number(held(vk))),
    enterHeld: () => Number(held(13)) < 0,
    move: (p) => {
      if (!move(p.x, p.y)) throw Error("Windows could not move the pointer.");
    },
    click(_p, button, count) {
      const flag = button === "right" ? 8 : 2;
      for (let i = 0; i < count; i++) {
        mouse(flag, 0, 0, 0, 0);
        mouse(flag * 2, 0, 0, 0, 0);
      }
    },
    scroll: (dy) => mouse(2048, 0, 0, -dy >>> 0, 0),
    key: (code, down) => key(code, down),
    type(value) {
      for (let i = 0; i < value.length; i++) {
        for (const down of [true, false]) key(value.charCodeAt(i), down, true);
      }
    },
  };
}
