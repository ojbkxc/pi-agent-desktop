import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { createInputDriver, linuxChord: chord, createQuartzInput } = await jiti.import("./index.ts");

const hypr = {
  HYPRLAND_INSTANCE_SIGNATURE: "test",
  WAYLAND_DISPLAY: "wayland-1",
};

function fakeExec(reply) {
  const calls = [];
  const exec = async (...args) => {
    calls.push(args);
    return reply ? reply(...args) : "ok";
  };
  return { calls, exec };
}

function resolveHandler(handlers, name) {
  if (Object.hasOwn(handlers, name)) return handlers[name];
  const match = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(name);
  if (match && Object.hasOwn(handlers, match[1])) return handlers[match[1]];
  return undefined;
}

function fakeFfi(handlers = {}) {
  const calls = { loads: [], structs: [], funcs: {}, invocations: [] };
  const ffi = {
    load(lib) {
      calls.loads.push(lib);
      return {
        func(name, ret, args) {
          calls.funcs[name] = { ret, args };
          return (...fnArgs) => {
            calls.invocations.push([name, ...fnArgs]);
            const handler = resolveHandler(handlers, name);
            return handler ? handler(...fnArgs) : 0;
          };
        },
      };
    },
    struct(name, definition) {
      calls.structs.push([name, definition]);
      return name;
    },
  };
  return { ffi, calls };
}

function declarationName(name) {
  return /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(name)?.[1] ?? name;
}

function invocationsFor(calls, name) {
  return calls.invocations
    .filter((call) => declarationName(call[0]) === name)
    .map((call) => call.slice(1));
}

test("Hyprland dispatch accepts integer coordinates only and keeps text on stdin", async () => {
  const { calls, exec } = fakeExec();
  const driver = createInputDriver({ platform: "linux", env: hypr, exec });
  const { signal } = new AbortController();
  await driver.move({ x: -42, y: 55 });
  await driver.type("--help $(id)", signal);
  await driver.press("primary+shift+v");
  await driver.click({}, "left", 2);
  await driver.scroll(-600);
  await assert.rejects(driver.move({ x: "0);", y: 20 }), /Invalid pointer coordinates/);
  assert.deepEqual(calls, [
    ["hyprctl", ["dispatch", "hl.dsp.cursor.move({ x = -42, y = 55 })"]],
    ["wtype", ["-"], "--help $(id)", signal],
    ["wtype", ["-M", "ctrl", "-M", "shift", "-k", "v", "-m", "shift", "-m", "ctrl"]],
    ["wlrctl", ["pointer", "click", "left"]],
    ["wlrctl", ["pointer", "click", "left"]],
    ["wlrctl", ["pointer", "scroll", "-6", "0"]],
  ]);
  assert.equal(driver.typing(), false);
  assert.equal(driver.active(), null);
});

test("Hyprland rejects rejected dispatches and keeps meta on logo", async () => {
  const rejected = createInputDriver({
    platform: "linux",
    env: hypr,
    exec: async () => "unknown request",
  });
  await assert.rejects(rejected.move({ x: 1, y: 2 }), /Hyprland rejected the action/);

  const { calls, exec } = fakeExec();
  const driver = createInputDriver({ platform: "linux", env: hypr, exec });
  await driver.press("meta+shift+enter");
  assert.deepEqual(calls, [
    [
      "wtype",
      ["-M", "logo", "-M", "shift", "-k", "Return", "-m", "shift", "-m", "logo"],
    ],
  ]);
});

test("X11 uses xdotool, other Wayland compositors never fall through to X11 input", async () => {
  const { calls, exec } = fakeExec();
  const driver = createInputDriver({ platform: "linux", env: {}, exec });
  const { signal } = new AbortController();
  await driver.press("alt+tab", signal);
  await driver.type("hello", signal);
  await assert.rejects(
    createInputDriver({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" }, exec }).type("no"),
    /Hyprland/,
  );
  await assert.rejects(
    createInputDriver({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" }, exec }).move({
      x: 1,
      y: 1,
    }),
    /Hyprland/,
  );
  assert.deepEqual(calls, [
    ["xdotool", ["key", "--clearmodifiers", "alt+Tab"], undefined, signal],
    ["xdotool", ["type", "--delay", "0", "--file", "-"], "hello", signal],
  ]);
  for (const name of ["ctrl+--help", "__proto__", "a+b", "alt+"]) {
    assert.throws(() => chord(name), /Unsupported shortcut/);
  }

  const x11 = createInputDriver({ platform: "linux", env: {}, exec });
  await x11.move({ x: 10, y: 20 });
  await x11.click({ x: 10, y: 20 }, "right", 1);
  await x11.scroll(600);
  assert.deepEqual(calls.slice(-3), [
    ["xdotool", ["mousemove", "10", "20"]],
    ["xdotool", ["click", "--repeat", "1", "3"]],
    ["xdotool", ["click", "--repeat", "6", "--delay", "12", "5"]],
  ]);
});

test("X11 maps meta to super and scroll direction to button 4/5", async () => {
  const { calls, exec } = fakeExec();
  const driver = createInputDriver({ platform: "linux", env: {}, exec });
  await driver.press("meta+d");
  assert.deepEqual(calls, [["xdotool", ["key", "--clearmodifiers", "super+d"], undefined, undefined]]);
  await driver.scroll(-250);
  assert.deepEqual(calls.at(-1), [
    "xdotool",
    ["click", "--repeat", "3", "--delay", "12", "4"],
  ]);
  await driver.scroll(0);
  assert.equal(calls.length, 2, "zero scroll sends nothing");
});

test("X11 never starts a cancelled shortcut, releases keys on abort, and does not retry failures", async () => {
  const untouched = createInputDriver({ platform: "linux", env: {}, exec: assert.fail });
  await assert.rejects(untouched.press("alt+tab", AbortSignal.abort()), /aborted/);
  await assert.rejects(untouched.type("hi", AbortSignal.abort()), /aborted/);

  const failed = [];
  const broken = createInputDriver({
    platform: "linux",
    env: {},
    exec: async (file, args) => {
      failed.push([file, args]);
      throw Error("Helper failed");
    },
  });
  await assert.rejects(broken.press("enter", new AbortController().signal), /Helper failed/);
  assert.deepEqual(failed, [["xdotool", ["key", "--clearmodifiers", "Return"]]]);

  const controller = new AbortController();
  const calls = [];
  const aborting = createInputDriver({
    platform: "linux",
    env: {},
    exec: async (file, args) => {
      calls.push(args);
      if (calls.length === 1) {
        controller.abort();
        throw Error("Cancelled");
      }
      return Buffer.alloc(0);
    },
  });
  await assert.rejects(aborting.press("ctrl+shift+enter", controller.signal), /Cancelled/);
  assert.deepEqual(calls, [
    ["key", "--clearmodifiers", "ctrl+shift+Return"],
    ["keyup", "Return", "shift", "ctrl"],
  ]);
});

test("macOS Quartz input binds CoreGraphics events and sends the expected event stream", async () => {
  let idle = 0.01;
  const { ffi, calls } = fakeFfi({
    CGEventCreateMouseEvent: (...args) => `mouse:${args[1]}`,
    CGEventCreateScrollWheelEvent: () => "wheel",
    CGEventCreateKeyboardEvent: () => "kb",
    CGEventSourceSecondsSinceLastEventType: () => idle,
  });
  const driver = createInputDriver({ platform: "darwin", ffi });
  assert.equal(driver.typing(), true);
  idle = 0.05;
  assert.equal(driver.typing(), false);
  assert.deepEqual(invocationsFor(calls, "CGEventSourceSecondsSinceLastEventType"), [
    [1, 10],
    [1, 10],
  ]);

  await driver.move({ x: 5, y: 6 });
  assert.deepEqual(invocationsFor(calls, "CGEventCreateMouseEvent"), [[null, 5, { x: 5, y: 6 }, 0]]);
  assert.deepEqual(invocationsFor(calls, "CGEventPost"), [[0, "mouse:5"]]);
  assert.deepEqual(invocationsFor(calls, "CFRelease"), [["mouse:5"]]);

  const ffi2 = fakeFfi({
    CGEventCreateMouseEvent: (...args) => `mouse:${args[1]}`,
    CGEventSetIntegerValueField: () => {},
  });
  const driver2 = createInputDriver({ platform: "darwin", ffi: ffi2.ffi });
  await driver2.click({ x: 1, y: 2 }, "right", 2);
  assert.deepEqual(
    invocationsFor(ffi2.calls, "CGEventCreateMouseEvent").map((call) => [call[1], call[3]]),
    [
      [3, 1],
      [4, 1],
      [3, 1],
      [4, 1],
    ],
  );
  assert.deepEqual(invocationsFor(ffi2.calls, "CGEventSetIntegerValueField"), [
    ["mouse:3", 1, 1],
    ["mouse:4", 1, 1],
    ["mouse:3", 1, 2],
    ["mouse:4", 1, 2],
  ]);

  const ffi3 = fakeFfi({
    CGEventCreateScrollWheelEvent: () => "wheel",
    CGEventCreateKeyboardEvent: () => "kb",
    CGEventKeyboardSetUnicodeString: () => {},
    CGEventSetFlags: () => {},
  });
  const driver3 = createInputDriver({ platform: "darwin", ffi: ffi3.ffi });
  await driver3.scroll(-120);
  assert.deepEqual(invocationsFor(ffi3.calls, "CGEventCreateScrollWheelEvent"), [
    [null, 0, 1, "int", 120],
  ]);

  await driver3.press("primary+shift+c");
  assert.deepEqual(invocationsFor(ffi3.calls, "CGEventCreateKeyboardEvent"), [
    [null, 55, true],
    [null, 56, true],
    [null, 8, true],
    [null, 8, false],
    [null, 56, false],
    [null, 55, false],
  ]);
  const primary = 1 << 20;
  const shift = 1 << 17;
  assert.deepEqual(invocationsFor(ffi3.calls, "CGEventSetFlags"), [
    ["kb", primary],
    ["kb", primary | shift],
    ["kb", primary | shift],
    ["kb", primary | shift],
    ["kb", primary],
    ["kb", 0],
  ]);
  await assert.rejects(driver3.press("ctrl+--help"), /Unsupported shortcut/);

  await driver3.type("hello");
  assert.deepEqual(
    invocationsFor(ffi3.calls, "CGEventKeyboardSetUnicodeString").map((call) => [
      call[0],
      call[1],
      Buffer.from(call[2]).toString("utf16le"),
    ]),
    [
      ["kb", 5, "hello"],
      ["kb", 5, "hello"],
    ],
  );

  const ffi4 = fakeFfi({
    CGEventCreateKeyboardEvent: () => "kb",
    CGEventKeyboardSetUnicodeString: () => {},
    CGEventSetFlags: () => {},
  });
  const driver4 = createInputDriver({ platform: "darwin", ffi: ffi4.ffi });
  await driver4.type("a".repeat(13));
  assert.deepEqual(
    invocationsFor(ffi4.calls, "CGEventKeyboardSetUnicodeString").map((call) => call[1]),
    [12, 12, 1, 1],
    "typing is chunked in UTF-16 groups of at most 12 code points",
  );
});

test("macOS Quartz input rejects unreadable pointers and supports abort checks", async () => {
  const { ffi } = fakeFfi({
    CGEventCreateMouseEvent: () => "mouse",
    CGEventCreateKeyboardEvent: () => "kb",
    "void *CGEventCreate(void *)": () => null,
  });
  const driver = createInputDriver({ platform: "darwin", ffi });
  await assert.rejects(driver.press("enter", AbortSignal.abort()), /aborted/);
  await assert.rejects(driver.type("x", AbortSignal.abort()), /aborted/);

  const { ffi: missingEventFfi } = fakeFfi({
    "void *CGEventCreate(void *)": () => null,
  });
  const native = await jiti.import("./native-mac.ts");
  const screenNative = native.createQuartzScreen(missingEventFfi);
  assert.throws(() => screenNative.cursor(), /Cannot read the pointer/);
});

test("Windows user32 input binds SendInput/mouse_event/SetCursorPos and respects flags", async () => {
  const sends = [];
  let sendResult = 1;
  let moveResult = 1;
  let foreground = 4660;
  let held = { 65: -32768 };
  const { ffi, calls } = fakeFfi({
    SetProcessDpiAwarenessContext: () => 1,
    SetCursorPos: () => moveResult,
    mouse_event: () => {},
    SendInput: (count, buffer, size) => {
      sends.push({ count, buffer: Buffer.from(buffer), size });
      return sendResult;
    },
    "uintptr_t GetForegroundWindow()": () => foreground,
    "int16_t GetAsyncKeyState(int)": (vk) => held[vk] ?? 0,
  });
  const driver = createInputDriver({ platform: "win32", ffi });
  assert.equal(driver.typing(), true);
  held = {};
  assert.equal(driver.typing(), false);
  assert.equal(driver.active(), "4660");
  foreground = 0;
  assert.equal(driver.active(), null);

  await driver.move({ x: 10, y: 20 });
  assert.deepEqual(invocationsFor(calls, "SetCursorPos"), [[10, 20]]);
  moveResult = 0;
  await assert.rejects(driver.move({ x: 10, y: 20 }), /Windows could not move the pointer/);
  moveResult = 1;

  await driver.click({ x: 0, y: 0 }, "left", 2);
  await driver.click({ x: 0, y: 0 }, "right", 1);
  assert.deepEqual(invocationsFor(calls, "mouse_event"), [
    [2, 0, 0, 0, 0],
    [4, 0, 0, 0, 0],
    [2, 0, 0, 0, 0],
    [4, 0, 0, 0, 0],
    [8, 0, 0, 0, 0],
    [16, 0, 0, 0, 0],
  ]);

  await driver.scroll(-120);
  assert.deepEqual(invocationsFor(calls, "mouse_event").at(-1), [2048, 0, 0, 120, 0]);
  await driver.scroll(120);
  assert.deepEqual(invocationsFor(calls, "mouse_event").at(-1), [2048, 0, 0, 4294967176, 0]);

  sends.length = 0;
  await driver.press("alt+tab");
  assert.deepEqual(
    sends.map((send) => [send.count, send.size, send.buffer.readUInt16LE(8), send.buffer.readUInt32LE(12)]),
    [
      [1, 40, 18, 0],
      [1, 40, 9, 0],
      [1, 40, 9, 2],
      [1, 40, 18, 2],
    ],
  );

  sends.length = 0;
  await driver.press("delete");
  assert.deepEqual(
    sends.map((send) => [send.buffer.readUInt16LE(8), send.buffer.readUInt32LE(12)]),
    [
      [46, 1],
      [46, 3],
    ],
    "extended keys carry the KEYEVENTF_EXTENDEDKEY flag",
  );

  sends.length = 0;
  await driver.type("A😀");
  assert.deepEqual(
    sends.map((send) => [send.buffer.readUInt16LE(10), send.buffer.readUInt32LE(12)]),
    [
      [65, 4],
      [65, 6],
      [0xd83d, 4],
      [0xd83d, 6],
      [0xde00, 4],
      [0xde00, 6],
    ],
    "text is sent as UTF-16 code units with the unicode flag",
  );

  sendResult = 0;
  await assert.rejects(driver.press("enter"), /Windows blocked input to this window/);
  await assert.rejects(driver.press("ctrl+--help"), /Unsupported shortcut/);
});

test("unsupported platforms fail closed", () => {
  assert.throws(() => createInputDriver({ platform: "aix" }), /not supported/);
});

test("Quartz binding declarations match the native function signatures", () => {
  const { ffi, calls } = fakeFfi();
  createQuartzInput(ffi);
  assert.deepEqual(calls.structs, [["SkyPoint", { x: "double", y: "double" }]]);
  assert.deepEqual(calls.funcs.CGEventCreateMouseEvent, {
    ret: "void *",
    args: ["void *", "int", "SkyPoint", "int"],
  });
  assert.deepEqual(calls.funcs["void *CGEventCreateScrollWheelEvent(void *, int, uint32_t, ...)"], {
    ret: undefined,
    args: undefined,
  });
  assert.equal(
    calls.loads[0],
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
});

test("repeated input driver creation reuses Koffi struct definitions and NULL CGEvents fail cleanly", async () => {
  const registered = new Set();
  const ffi = {
    load: () => ({
      func: () => () => null,
    }),
    struct(name) {
      if (registered.has(name)) throw Error(`Duplicate struct definition: ${name}`);
      registered.add(name);
      return name;
    },
  };
  const q1 = createQuartzInput(ffi);
  const q2 = createQuartzInput(ffi);
  assert.throws(() => q1.move({ x: 1, y: 2 }), /Accessibility permission/);
  assert.throws(() => q2.click({ x: 1, y: 2 }, "left", 1), /Accessibility permission/);
  assert.throws(() => q2.scroll(10), /Accessibility permission/);
  assert.throws(() => q2.key(0, true, 0), /Accessibility permission/);
  assert.throws(() => q2.type("a"), /Accessibility permission/);
});
