import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { createScreen, fit, region, toScreen, pngSize, createQuartzScreen, createUser32Screen } =
  await jiti.import("./index.ts");

const image = Buffer.from("not really an image");
const b64 = image.toString("base64");

function fake(reply) {
  const calls = [];
  const exec = async (file, args) => {
    calls.push([file, ...args]);
    return reply(file, args);
  };
  return { calls, exec };
}

function pngHeader(width, height) {
  const b = Buffer.alloc(24);
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

test("fit scales the longest side to 1440 and region/toScreen agree on 0..1000", () => {
  assert.deepEqual(fit(2560, 1600), { width: 1440, height: 900 });
  assert.deepEqual(fit(1080, 1920), { width: 810, height: 1440 });
  assert.deepEqual(fit(1280, 800), { width: 1280, height: 800 });
  assert.deepEqual(region({ x: 500, y: 250, w: 500, h: 500 }, 1280, 800), {
    x: 640,
    y: 200,
    width: 640,
    height: 400,
  });
  assert.deepEqual(region({ x: 990, y: 999, w: 500, h: 500 }, 1280, 800), {
    x: 1267,
    y: 799,
    width: 13,
    height: 1,
  });
  assert.deepEqual(toScreen({ x: 0, y: 0, width: 1280, height: 800 }, { x: 500, y: 500 }), {
    x: 640,
    y: 400,
  });
  assert.deepEqual(toScreen({ x: 100, y: 200, width: 1000, height: 500 }, { x: 1000, y: 0 }), {
    x: 1099,
    y: 200,
  });
  assert.deepEqual(pngSize(pngHeader(3024, 1964)), { width: 3024, height: 1964 });
  assert.throws(() => pngSize(Buffer.alloc(8)), /Invalid PNG/);
});

test("X11 reads geometry and pointer with xdotool and grabs with ffmpeg", async () => {
  const { calls, exec } = fake((file, args) => {
    if (args[0] === "getdisplaygeometry") return Buffer.from("2560 1600\n");
    if (args[0] === "getmouselocation") return Buffer.from("X=12\nY=345\nSCREEN=0\nWINDOW=99\n");
    if (args[0] === "getactivewindow") return Buffer.from("12582919\n");
    return image;
  });
  const screen = createScreen({ platform: "linux", env: { DISPLAY: ":1" }, exec });
  assert.deepEqual(await screen.bounds(), { x: 0, y: 0, width: 2560, height: 1600 });
  assert.deepEqual(await screen.cursor(), { x: 12, y: 345 });
  assert.equal(await screen.focus(), "12582919");
  assert.equal(await screen.frame(), "data:image/jpeg;base64," + b64);
  const frame = calls.at(-1);
  assert.equal(frame[0], "ffmpeg");
  assert.deepEqual(
    frame.slice(frame.indexOf("-video_size"), frame.indexOf("-video_size") + 4),
    ["-video_size", "2560x1600", "-i", ":1+0,0"],
  );
  assert.ok(frame.includes("scale=1440:900"));
  assert.deepEqual(frame.slice(-3), ["-f", "mjpeg", "-"]);
  assert.equal(
    await screen.crop({ x: 500, y: 500, w: 250, h: 100 }),
    "data:image/png;base64," + b64,
  );
  const crop = calls.at(-1);
  assert.equal(crop[crop.indexOf("-video_size") + 1], "640x160");
  assert.equal(crop[crop.indexOf("-i") + 1], ":1+1280,800");
  assert.deepEqual(crop.slice(-5), ["-c:v", "png", "-f", "image2pipe", "-"]);
});

test("X11 refuses plain Wayland, a missing display and unreadable output", async () => {
  assert.throws(
    () => createScreen({ platform: "linux", env: { WAYLAND_DISPLAY: "w" } }),
    /Hyprland or an X11 session/,
  );
  assert.throws(() => createScreen({ platform: "linux", env: {} }), /DISPLAY/);
  const screen = createScreen({
    platform: "linux",
    env: { DISPLAY: ":0" },
    exec: async () => Buffer.from("garbage"),
  });
  await assert.rejects(screen.bounds(), /X11 screen/);
  await assert.rejects(screen.cursor(), /X11 pointer/);
  assert.throws(() => createScreen({ platform: "aix" }), /not supported/);
});

test("Hyprland reuses driver geometry and scales grim output", async () => {
  const output = {
    name: "DP-2",
    x: 100,
    y: 50,
    width: 3840,
    height: 2160,
    scale: 1.5,
    transform: 0,
  };
  const { calls, exec } = fake((file, args) => {
    if (args.includes("monitors")) return Buffer.from(JSON.stringify([output]));
    if (args.includes("cursorpos")) return Buffer.from('{"x":300,"y":400}');
    if (args.includes("activewindow")) return Buffer.from('{"address":"0x5f1c2e0","title":"x"}');
    return image;
  });
  const screen = createScreen({
    platform: "linux",
    env: { HYPRLAND_INSTANCE_SIGNATURE: "t", WAYLAND_DISPLAY: "wayland-1" },
    exec,
  });
  assert.deepEqual(await screen.bounds(), { x: 100, y: 50, width: 2560, height: 1440 });
  assert.deepEqual(await screen.cursor(), { x: 300, y: 400 });
  assert.equal(await screen.focus(), "0x5f1c2e0");
  assert.equal(await screen.frame(), "data:image/jpeg;base64," + b64);
  assert.deepEqual(calls.at(-1), [
    "grim",
    "-o",
    "DP-2",
    "-s",
    "0.5625",
    "-t",
    "jpeg",
    "-q",
    "78",
    "-",
  ]);
  assert.equal(
    await screen.crop({ x: 500, y: 0, w: 500, h: 500 }),
    "data:image/png;base64," + b64,
  );
  assert.deepEqual(calls.at(-1), [
    "grim",
    "-g",
    "1380,50 1280x720",
    "-t",
    "png",
    "-l",
    "1",
    "-",
  ]);
});

test("Hyprland rejects unreadable JSON without leaking output and refuses zero windows", async () => {
  const broken = createScreen({
    platform: "linux",
    env: { HYPRLAND_INSTANCE_SIGNATURE: "t" },
    exec: async () => Buffer.from("not json secret-title"),
  });
  await assert.rejects(broken.bounds(), (error) => {
    assert.match(error.message, /Cannot read the Hyprland display/);
    assert.equal(error.message.includes("secret-title"), false);
    return true;
  });
  await assert.rejects(broken.focus(), /Cannot read the Hyprland focus/);
  const zero = createScreen({
    platform: "linux",
    env: { HYPRLAND_INSTANCE_SIGNATURE: "t" },
    exec: async (file, args) => {
      if (args.includes("monitors")) return Buffer.from(JSON.stringify([{}]));
      return Buffer.from('{"address":"0x0"}');
    },
  });
  assert.equal(await zero.focus(), null);
  await assert.rejects(zero.cursor(), /Cannot read the Hyprland pointer/);
});

test("Hyprland rejects multiple outputs and maps rotated screens", async () => {
  const rotated = {
    name: "DP-2",
    x: 12,
    y: 34,
    width: 2400,
    height: 1800,
    scale: 1.5,
    transform: 1,
  };
  const screen = createScreen({
    platform: "linux",
    env: { HYPRLAND_INSTANCE_SIGNATURE: "t" },
    exec: async () => Buffer.from(JSON.stringify([rotated])),
  });
  assert.deepEqual(await screen.bounds(), { x: 12, y: 34, width: 1200, height: 1600 });
  const multi = createScreen({
    platform: "linux",
    env: { HYPRLAND_INSTANCE_SIGNATURE: "t" },
    exec: async () => Buffer.from("[{},{}]"),
  });
  await assert.rejects(multi.bounds(), /single active output/);
});

function macExec(width, height, baseDirRef) {
  const files = [];
  return fake((file, args) => {
    const out = args.at(-1);
    files.push(out);
    if (baseDirRef) baseDirRef.push(path.dirname(out));
    if (file.endsWith("screencapture")) fs.writeFileSync(out, pngHeader(width, height));
    else fs.writeFileSync(out, image);
    return Buffer.alloc(0);
  });
}

test("macOS uses CoreGraphics points, pi-desktop-control scratch dirs, and cleans up", async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-platform-test-"));
  try {
    const native = {
      bounds: () => ({ x: 0, y: 0, width: 1512, height: 982 }),
      cursor: () => ({ x: 10.4, y: 20.6 }),
    };
    const scratchDirs = [];
    const retina = macExec(3024, 1964, scratchDirs);
    const screen = createScreen({
      platform: "darwin",
      native,
      exec: retina.exec,
      tmpdir: baseDir,
    });
    assert.deepEqual(await screen.bounds(), { x: 0, y: 0, width: 1512, height: 982 });
    assert.deepEqual(await screen.cursor(), { x: 10, y: 21 });
    assert.equal(await screen.frame(), "data:image/jpeg;base64," + b64);
    const [shot, sips] = retina.calls;
    assert.deepEqual(shot.slice(0, 6), [
      "/usr/sbin/screencapture",
      "-x",
      "-m",
      "-t",
      "png",
      shot[5],
    ]);
    assert.ok(path.basename(scratchDirs[0]).startsWith("pi-desktop-control-"));
    assert.deepEqual(sips.slice(0, 8), [
      "/usr/bin/sips",
      "-s",
      "format",
      "jpeg",
      "-s",
      "formatOptions",
      "78",
      "-Z",
    ]);
    assert.equal(sips[8], "1440");
    assert.ok(!fs.existsSync(shot[5]), "temporary files are removed");
    assert.deepEqual(fs.readdirSync(baseDir), [], "scratch directory is removed in finally");

    const small = macExec(1280, 800);
    await createScreen({ platform: "darwin", native, exec: small.exec, tmpdir: baseDir }).frame();
    assert.ok(!small.calls[1].includes("-Z"));

    assert.equal(
      await screen.crop({ x: 500, y: 500, w: 100, h: 100 }),
      "data:image/png;base64," + pngHeader(3024, 1964).toString("base64"),
    );
    assert.deepEqual(retina.calls.at(-1).slice(0, 4), [
      "/usr/sbin/screencapture",
      "-x",
      "-R",
      "756,491,151,98",
    ]);
    assert.deepEqual(fs.readdirSync(baseDir), []);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("macOS cleans up temporary files when a capture helper fails", async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-platform-test-"));
  try {
    const native = {
      bounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      cursor: () => ({ x: 1, y: 2 }),
    };
    const exec = async (file, args) => {
      if (file.endsWith("screencapture")) {
        fs.writeFileSync(args.at(-1), pngHeader(1280, 800));
        return Buffer.alloc(0);
      }
      throw Error("sips failed. Check your desktop session and permissions.");
    };
    const screen = createScreen({ platform: "darwin", native, exec, tmpdir: baseDir });
    await assert.rejects(screen.frame(), /sips failed/);
    assert.deepEqual(fs.readdirSync(baseDir), []);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("macOS cancels before starting sips", async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-platform-test-"));
  try {
    const native = {
      bounds: () => ({ x: 0, y: 0, width: 1280, height: 800 }),
      cursor: () => ({ x: 1, y: 2 }),
    };
    const controller = new AbortController();
    const calls = [];
    const exec = async (file, args) => {
      calls.push(file);
      if (file.endsWith("screencapture")) {
        fs.writeFileSync(args.at(-1), pngHeader(1280, 800));
        controller.abort();
        return Buffer.alloc(0);
      }
      return Buffer.alloc(0);
    };
    const screen = createScreen({ platform: "darwin", native, exec, tmpdir: baseDir });
    await assert.rejects(screen.frame(controller.signal), /Cancelled/);
    assert.equal(calls.length, 1);
    assert.deepEqual(fs.readdirSync(baseDir), []);
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("Windows captures through one PowerShell call in physical pixels", async () => {
  const native = {
    bounds: () => ({ x: 0, y: 0, width: 2880, height: 1800 }),
    cursor: () => ({ x: 7, y: 8 }),
  };
  const { calls, exec } = fake(() => Buffer.from(b64 + "\r\n"));
  const screen = createScreen({ platform: "win32", native, exec });
  assert.deepEqual(await screen.bounds(), { x: 0, y: 0, width: 2880, height: 1800 });
  assert.deepEqual(await screen.cursor(), { x: 7, y: 8 });
  assert.equal(await screen.frame(), "data:image/jpeg;base64," + b64);
  const [file, ...args] = calls[0];
  assert.equal(file, "powershell.exe");
  assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-Command"]);
  assert.match(args[3], /SetProcessDPIAware\(\)/);
  assert.match(args[3], /Quality,\[long\]78/);
  assert.match(args[3], /1440/);

  assert.equal(
    await screen.crop({ x: 12.5, y: 0, w: 500, h: 250 }),
    "data:image/png;base64," + b64,
  );
  assert.match(calls[1][4], /\$s\.Width\*12\.5\/1000/);
  assert.match(calls[1][4], /ImageFormat\]::Png/);
  await assert.rejects(
    screen.crop({ x: "1;Remove-Item C:\\", y: 0, w: 1, h: 1 }),
    /Invalid crop/,
  );
  await assert.rejects(screen.crop({ x: Number.NaN, y: 0, w: 1, h: 1 }), /Invalid crop/);
  assert.equal(calls.length, 2);
  const broken = createScreen({
    platform: "win32",
    native,
    exec: async () => Buffer.from("Exception: access denied"),
  });
  await assert.rejects(broken.frame(), /No screen image/);
});

test("Windows exposes focus when the native binding can read the foreground window", async () => {
  const native = {
    bounds: () => ({ x: 0, y: 0, width: 100, height: 100 }),
    cursor: () => ({ x: 0, y: 0 }),
    active: () => "4660",
  };
  const screen = createScreen({ platform: "win32", native, exec: async () => Buffer.alloc(0) });
  assert.equal(await screen.focus(), "4660");
});

test("a capture cancelled during setup starts no capture helper", async () => {
  const setups = {
    x11: { env: { DISPLAY: ":1" }, slow: "getdisplaygeometry" },
    hyprland: {
      env: { HYPRLAND_INSTANCE_SIGNATURE: "t", WAYLAND_DISPLAY: "w" },
      slow: "monitors",
    },
  };
  for (const { env, slow } of Object.values(setups)) {
    for (const take of [
      (s, signal) => s.frame(signal),
      (s, signal) => s.crop({ x: 0, y: 0, w: 500, h: 500 }, signal),
    ]) {
      let release;
      const { calls, exec } = fake(async (file, args) => {
        if (!args.includes(slow)) return image;
        await new Promise((resolve) => {
          release = resolve;
        });
        return Buffer.from(
          slow === "monitors"
            ? JSON.stringify([
                {
                  name: "DP-1",
                  x: 0,
                  y: 0,
                  width: 1920,
                  height: 1080,
                  scale: 1,
                  transform: 0,
                },
              ])
            : "1920 1080\n",
        );
      });
      const screen = createScreen({ platform: "linux", env, exec });
      const controller = new AbortController();
      const capture = take(screen, controller.signal);
      while (!release) await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      release();
      await assert.rejects(capture, /Cancelled/);
      assert.equal(calls.length, 1);
    }
  }
});

test("macOS exposes a CGWindowList focus probe and skips non-standard windows", async () => {
  const released = [];
  const windowsOptions = [];
  const handlers = {
    CGWindowListCopyWindowInfo: (options, relativeTo) => {
      windowsOptions.push([options, relativeTo]);
      return "window-list";
    },
    CFStringCreateWithCString: (_allocator, text) => `key:${text}`,
    CFDictionaryGetValue: (dict, key) =>
      key === "key:kCGWindowLayer"
        ? `layer:${dict}`
        : key === "key:kCGWindowNumber"
          ? `num:${dict}`
          : null,
    CFArrayGetCount: () => 2,
    CFArrayGetValueAtIndex: (_list, index) => (index === 0 ? "dict-menu" : "dict-window"),
    CFNumberGetValue: (number, _type, out) => {
      if (number === "layer:dict-menu") out.value = 25;
      else if (number === "layer:dict-window") out.value = 0;
      else if (number === "num:dict-window") out.value = 987654n;
      else return false;
      return true;
    },
    CFRelease: (handle) => released.push(handle),
  };
  const ffi = {
    load() {
      return {
        func(declaration) {
          const name = /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(declaration)?.[1] ?? declaration;
          return (...args) => (handlers[name] ? handlers[name](...args) : 0);
        },
      };
    },
    struct() {
      return "struct";
    },
  };
  const screen = createScreen({
    platform: "darwin",
    ffi,
    exec: async () => Buffer.alloc(0),
  });
  assert.equal(await screen.focus(), "987654");
  assert.deepEqual(windowsOptions, [[17, 0]]);
  assert.deepEqual(released, [
    "key:kCGWindowNumber",
    "key:kCGWindowLayer",
    "window-list",
  ]);

  const unreadable = createScreen({
    platform: "darwin",
    ffi: {
      load: () => ({ func: () => () => null }),
      struct: () => "struct",
    },
    exec: async () => Buffer.alloc(0),
  });
  assert.equal(await unreadable.focus(), null);
});

test("macOS and Windows screen bindings declare and use the native FFI calls", () => {
  const lookup = (name) => /([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(name)?.[1] ?? name;
  const calls = { loads: [], structs: [] };
  const ffi = {
    load(lib) {
      calls.loads.push(lib);
      return {
        func(declaration) {
          const name = lookup(declaration);
          if (name === "CGMainDisplayID") return () => 1;
          if (name === "CGDisplayBounds") {
            return () => ({ origin: { x: 0, y: 0 }, size: { x: 1512, y: 982 } });
          }
          if (name === "CGEventCreate") return () => "evt";
          if (name === "CGEventGetLocation") return () => ({ x: 10.4, y: 20.6 });
          if (name === "CFRelease") return () => {};
          if (name === "SetProcessDpiAwarenessContext") return () => 1;
          if (name === "GetSystemMetrics") return (index) => (index === 0 ? 2880 : 1800);
          if (name === "GetCursorPos") {
            return (point) => {
              point.x = 7;
              point.y = 8;
              return 1;
            };
          }
          if (name === "GetForegroundWindow") return () => 4660;
          return () => 0;
        },
      };
    },
    struct(name, definition) {
      calls.structs.push([name, definition]);
      return name;
    },
  };
  const quartz = createQuartzScreen(ffi);
  assert.deepEqual(quartz.bounds(), { x: 0, y: 0, width: 1512, height: 982 });
  assert.deepEqual(quartz.cursor(), { x: 10.4, y: 20.6 });
  assert.match(calls.loads[0], /ApplicationServices\.framework\/ApplicationServices$/);
  assert.deepEqual(calls.structs[0], ["SkyCapturePoint", { x: "double", y: "double" }]);

  const win = createUser32Screen(ffi);
  assert.deepEqual(win.bounds(), { x: 0, y: 0, width: 2880, height: 1800 });
  assert.deepEqual(win.cursor(), { x: 7, y: 8 });
  assert.equal(win.active(), "4660");
  assert.equal(calls.loads[1], "user32.dll");
});

test("repeated screen driver creation reuses Koffi struct definitions and treats '0' HWND as null", () => {
  const registered = new Set();
  const ffi = {
    load: () => ({
      func: (declaration) => {
        if (/GetForegroundWindow/.test(declaration)) return () => "0";
        return () => 0;
      },
    }),
    struct(name) {
      if (registered.has(name)) throw Error(`Duplicate struct definition: ${name}`);
      registered.add(name);
      return name;
    },
  };
  createQuartzScreen(ffi);
  createQuartzScreen(ffi);
  const win1 = createUser32Screen(ffi);
  const win2 = createUser32Screen(ffi);
  assert.equal(win1.active(), null);
  assert.equal(win2.active(), null);
});
