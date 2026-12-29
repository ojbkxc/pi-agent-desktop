// Adapted from Opensky's app/native.js and app/headless/capture.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// macOS bindings through ApplicationServices (CoreGraphics / Quartz) via
// koffi. Bounds and pointer are CoreGraphics points, the same space
// CGEventCreateMouseEvent accepts, so capture and input stay aligned.

import type { MouseButton, Point, Rect } from "../actions";
import { defineStruct, type KoffiLike, loadKoffi } from "./ffi";

const FRAMEWORK =
  "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices";

export interface MacScreenNative {
  bounds(): Rect;
  cursor(): Point;
  /** Frontmost on-screen window ID (CGWindowID as a string), or null. */
  focus?(): string | null;
}

export interface MacInputNative {
  typing(): boolean;
  move(point: Point): void;
  click(point: Point, button: MouseButton, count: number): void;
  scroll(dy: number): void;
  key(code: number, down: boolean, mask: number): void;
  type(value: string): void;
}

const CF_STRING_UTF8 = 0x08000100;
const CF_NUMBER_SINT64 = 4;
// kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements
const WINDOW_LIST_OPTIONS = (1 << 0) | (1 << 4);
const NULL_EVENT_ERROR =
  "macOS could not create an input event. Grant Accessibility permission in System Settings.";

/**
 * Frontmost standard window (layer 0) in CoreGraphics' front-to-back order.
 * Uses only ApplicationServices/CoreFoundation so it never prompts for
 * Accessibility permission and spawns no helper process. Returns null when
 * the list cannot be read.
 */
function createQuartzFocus(
  ffi: KoffiLike,
  lib: ReturnType<KoffiLike["load"]>,
): () => string | null {
  defineStruct(ffi, "PiDesktopControlInt64", { value: "int64_t" });
  const windowList = lib.func("void *CGWindowListCopyWindowInfo(uint32_t, uint32_t)");
  const createString = lib.func("void *CFStringCreateWithCString(void *, const char *, uint32_t)");
  const dictGet = lib.func("void *CFDictionaryGetValue(void *, const void *)");
  const arrayCount = lib.func("int64_t CFArrayGetCount(void *)");
  const arrayGet = lib.func("void *CFArrayGetValueAtIndex(void *, int64_t)");
  const numberGet = lib.func(
    "bool CFNumberGetValue(void *, int, _Out_ PiDesktopControlInt64 *)",
  );
  const release = lib.func("void CFRelease(void *)");

  function readInt(dict: unknown, key: unknown): number | null {
    const number = dictGet(dict, key);
    if (!number) return null;
    const out: { value?: number | bigint } = {};
    if (!numberGet(number, CF_NUMBER_SINT64, out)) return null;
    const value = Number(out.value);
    return Number.isFinite(value) ? value : null;
  }

  return (): string | null => {
    const list = windowList(WINDOW_LIST_OPTIONS, 0);
    if (!list) return null;
    let layerKey: unknown = null;
    let numberKey: unknown = null;
    try {
      const count = Number(arrayCount(list));
      if (!(count > 0)) return null;
      layerKey = createString(null, "kCGWindowLayer", CF_STRING_UTF8);
      numberKey = createString(null, "kCGWindowNumber", CF_STRING_UTF8);
      if (!layerKey || !numberKey) return null;
      for (let i = 0; i < count; i++) {
        const dict = arrayGet(list, i);
        if (!dict) continue;
        if (readInt(dict, layerKey) !== 0) continue;
        const id = readInt(dict, numberKey);
        if (id === null || id === 0) continue;
        return String(id);
      }
      return null;
    } catch {
      // Focus is an optional probe; unreadable means "cannot check".
      return null;
    } finally {
      if (numberKey) release(numberKey);
      if (layerKey) release(layerKey);
      release(list);
    }
  };
}

export function createQuartzScreen(ffi: KoffiLike = loadKoffi()): MacScreenNative {
  const lib = ffi.load(FRAMEWORK);
  const point = defineStruct(ffi, "SkyCapturePoint", { x: "double", y: "double" });
  const rect = defineStruct(ffi, "SkyCaptureRect", { origin: point, size: point });
  const main = lib.func("uint32_t CGMainDisplayID()");
  const displayBounds = lib.func("CGDisplayBounds", rect, ["uint32_t"]);
  const create = lib.func("void *CGEventCreate(void *)");
  const location = lib.func("CGEventGetLocation", point, ["void *"]);
  const release = lib.func("void CFRelease(void *)");
  const focus = createQuartzFocus(ffi, lib);

  return {
    bounds(): Rect {
      const { origin, size } = displayBounds(main()) as { origin: Point; size: Point };
      return { x: origin.x, y: origin.y, width: size.x, height: size.y };
    },
    cursor(): Point {
      const event = create(null);
      if (!event) throw Error("Cannot read the pointer.");
      try {
        return location(event) as Point;
      } finally {
        release(event);
      }
    },
    focus,
  };
}

export function createQuartzInput(ffi: KoffiLike = loadKoffi()): MacInputNative {
  const lib = ffi.load(FRAMEWORK);
  const point = defineStruct(ffi, "SkyPoint", { x: "double", y: "double" });
  const mouse = lib.func("CGEventCreateMouseEvent", "void *", ["void *", "int", point, "int"]);
  const wheel = lib.func("void *CGEventCreateScrollWheelEvent(void *, int, uint32_t, ...)");
  const keyboard = lib.func("CGEventCreateKeyboardEvent(void *, uint16_t, bool)");
  const unicode = lib.func("void CGEventKeyboardSetUnicodeString(void *, unsigned long, const void *)");
  const flags = lib.func("void CGEventSetFlags(void *, uint64_t)");
  const field = lib.func("void CGEventSetIntegerValueField(void *, int, int64_t)");
  const post = lib.func("void CGEventPost(int, void *)");
  const release = lib.func("void CFRelease(void *)");
  const idle = lib.func("double CGEventSourceSecondsSinceLastEventType(int, uint32_t)");
  const requireEvent = (event: unknown): unknown => {
    if (!event) throw Error(NULL_EVENT_ERROR);
    return event;
  };
  const emit = (event: unknown): void => {
    const safe = requireEvent(event);
    try {
      post(0, safe);
    } finally {
      release(safe);
    }
  };
  // One UTF-16 chunk per keyboard event, as in Opensky's native.js.
  const chunkPattern = new RegExp(".{1,12}", "gsu");

  return {
    typing: () => Number(idle(1, 10)) < 0.032,
    move: (p) => emit(mouse(null, 5, p, 0)),
    click(p, button, count) {
      const right = button === "right";
      for (let i = 1; i <= count; i++) {
        for (const type of right ? [3, 4] : [1, 2]) {
          const event = requireEvent(mouse(null, type, p, right ? 1 : 0));
          field(event, 1, i);
          emit(event);
        }
      }
    },
    scroll: (dy) => emit(wheel(null, 0, 1, "int", -dy)),
    key(code, down, mask) {
      const event = requireEvent(keyboard(null, code, down));
      flags(event, mask);
      emit(event);
    },
    type(value) {
      for (const chunk of value.match(chunkPattern) || []) {
        for (const down of [true, false]) {
          const event = requireEvent(keyboard(null, 0, down));
          flags(event, 0);
          unicode(event, chunk.length, Buffer.from(chunk, "utf16le"));
          emit(event);
        }
      }
    },
  };
}
