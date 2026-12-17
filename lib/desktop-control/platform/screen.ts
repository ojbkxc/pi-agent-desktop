// Adapted from Opensky's app/headless/capture.js (MIT License,
// Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.
//
// Screen capture without Electron. Frames and crops come from system tools,
// geometry from the same API the input driver uses, so the 0..1000 grid maps
// onto the space that move() expects on each platform.
//
// Ported platforms: macOS (screencapture/sips + CoreGraphics via koffi),
// Windows (PowerShell System.Drawing + user32 via koffi), Linux X11
// (xdotool + ffmpeg) and Hyprland (hyprctl + grim). GNOME Wayland's portal
// helper is intentionally not ported.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Point, Rect, Region, ScreenDriver } from "../actions";
import { type Exec, type ExecOptions, createExec } from "./exec";
import { fit, region, windowId } from "./geometry";
import { type KoffiLike } from "./ffi";
import { createQuartzScreen, type MacScreenNative } from "./native-mac";
import { createUser32Screen, type WindowsScreenNative } from "./native-windows";
import { hyprActiveWindow, hyprCursor, hyprMonitor } from "./linux";

const SCRATCH_PREFIX = "pi-desktop-control-";

export interface ScreenOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Injected subprocess runner (tests). */
  exec?: Exec;
  /** Injected native screen binding for macOS/Windows (tests). */
  native?: MacScreenNative | WindowsScreenNative;
  /** Injected koffi-compatible FFI module (tests). */
  ffi?: KoffiLike;
  /** Base directory for temporary capture files (defaults to os.tmpdir()). */
  tmpdir?: string;
  /** Default helper timeout in ms (defaults to 15000). */
  timeoutMs?: number;
  /** Injected spawn used when `exec` is not provided (tests). */
  spawn?: ExecOptions["spawn"];
}

// Setup such as a geometry lookup can outlast a cancel, so the request's
// signal is checked right before each capture helper starts.
function guard(exec: Exec, signal?: AbortSignal) {
  return (file: string, args: readonly string[]): Promise<Buffer | string> => {
    if (signal?.aborted) throw Error("Cancelled");
    return exec(file, args, undefined, signal);
  };
}

const jpeg = (buffer: Buffer | string): string =>
  "data:image/jpeg;base64," + Buffer.from(buffer).toString("base64");
const png = (buffer: Buffer | string): string =>
  "data:image/png;base64," + Buffer.from(buffer).toString("base64");

/** The PNG header stores the pixel size at a fixed offset. */
export function pngSize(buffer: Buffer): { width: number; height: number } {
  if (buffer.length < 24) throw Error("Invalid PNG image from screen capture.");
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export async function scratch<T>(
  work: (file: (name: string) => string) => Promise<T>,
  baseDir: string = tmpdir(),
): Promise<T> {
  const dir = await mkdtemp(path.join(baseDir, SCRATCH_PREFIX));
  try {
    return await work((name) => path.join(dir, name));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function x11(exec: Exec, env: NodeJS.ProcessEnv): ScreenDriver {
  if (env.WAYLAND_DISPLAY) {
    throw Error("Screen capture requires Hyprland or an X11 session.");
  }
  const display = env.DISPLAY;
  if (!display) throw Error("No X11 display. Set DISPLAY to capture.");

  async function bounds(): Promise<Rect> {
    const [width, height] = String(await exec("xdotool", ["getdisplaygeometry"]))
      .trim()
      .split(/\s+/)
      .map(Number);
    if (!(width > 0 && height > 0)) throw Error("Cannot read the X11 screen.");
    return { x: 0, y: 0, width, height };
  }

  const grab = (r: Rect): string[] => [
    "-loglevel",
    "error",
    "-f",
    "x11grab",
    // The desktop app's captures don't include the pointer either.
    "-draw_mouse",
    "0",
    "-video_size",
    r.width + "x" + r.height,
    "-i",
    display + "+" + r.x + "," + r.y,
    "-frames:v",
    "1",
  ];

  return {
    bounds,
    // The focused window's ID, as a decimal X11 window ID.
    focus: async () =>
      windowId(String(await exec("xdotool", ["getactivewindow"])).trim(), /^\d+$/),
    async cursor(): Promise<Point> {
      const out = String(await exec("xdotool", ["getmouselocation", "--shell"]));
      const x = Number(/^X=(-?\d+)$/m.exec(out)?.[1]);
      const y = Number(/^Y=(-?\d+)$/m.exec(out)?.[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        throw Error("Cannot read the X11 pointer.");
      }
      return { x, y };
    },
    async frame(signal?: AbortSignal): Promise<string> {
      const b = await bounds();
      const size = fit(b.width, b.height);
      // mjpeg q:v 5 is close to JPEG quality 78 in size and detail.
      return jpeg(
        await guard(exec, signal)("ffmpeg", [
          ...grab(b),
          "-vf",
          "scale=" + size.width + ":" + size.height,
          "-q:v",
          "5",
          "-f",
          "mjpeg",
          "-",
        ]),
      );
    },
    async crop(arg: Region, signal?: AbortSignal): Promise<string> {
      const b = await bounds();
      return png(
        await guard(exec, signal)("ffmpeg", [
          ...grab(region(arg, b.width, b.height)),
          "-c:v",
          "png",
          "-f",
          "image2pipe",
          "-",
        ]),
      );
    },
  };
}

// grim works in logical layout coordinates, like hyprctl and the driver.
function hyprland(exec: Exec): ScreenDriver {
  return {
    bounds: async () => {
      const { x, y, width, height } = await hyprMonitor(exec);
      return { x, y, width, height };
    },
    cursor: () => hyprCursor(exec),
    focus: () => hyprActiveWindow(exec),
    async frame(signal?: AbortSignal): Promise<string> {
      const m = await hyprMonitor(exec);
      const scale = Math.min(1, 1440 / Math.max(m.width, m.height));
      return jpeg(
        await guard(exec, signal)("grim", [
          "-o",
          m.name,
          "-s",
          String(scale),
          "-t",
          "jpeg",
          "-q",
          "78",
          "-",
        ]),
      );
    },
    async crop(arg: Region, signal?: AbortSignal): Promise<string> {
      const m = await hyprMonitor(exec);
      const r = region(arg, m.width, m.height);
      const geometry = m.x + r.x + "," + (m.y + r.y) + " " + r.width + "x" + r.height;
      return png(
        await guard(exec, signal)("grim", [
          "-g",
          geometry,
          "-t",
          "png",
          "-l",
          "1",
          "-",
        ]),
      );
    },
  };
}

// Bounds and pointer are CoreGraphics points, the space CGEventCreateMouseEvent
// uses in native-mac.ts. screencapture -R also takes points.
function mac(exec: Exec, cg: MacScreenNative, baseDir: string): ScreenDriver {
  const bounds = async (): Promise<Rect> => {
    const b = cg.bounds();
    return {
      x: Math.round(b.x),
      y: Math.round(b.y),
      width: Math.round(b.width),
      height: Math.round(b.height),
    };
  };
  const screen: ScreenDriver = {
    bounds,
    async cursor(): Promise<Point> {
      const { x, y } = cg.cursor();
      return { x: Math.round(x), y: Math.round(y) };
    },
    frame: (signal?: AbortSignal) =>
      scratch(async (file) => {
        await guard(exec, signal)("/usr/sbin/screencapture", [
          "-x",
          "-m",
          "-t",
          "png",
          file("s.png"),
        ]);
        const { width, height } = pngSize(await readFile(file("s.png")));
        const resize = Math.max(width, height) > 1440 ? ["-Z", "1440"] : [];
        await guard(exec, signal)("/usr/bin/sips", [
          "-s",
          "format",
          "jpeg",
          "-s",
          "formatOptions",
          "78",
          ...resize,
          file("s.png"),
          "--out",
          file("s.jpg"),
        ]);
        return jpeg(await readFile(file("s.jpg")));
      }, baseDir),
    crop: (arg: Region, signal?: AbortSignal) =>
      scratch(async (file) => {
        const b = await bounds();
        const r = region(arg, b.width, b.height);
        const rect = [b.x + r.x, b.y + r.y, r.width, r.height].join(",");
        await guard(exec, signal)("/usr/sbin/screencapture", [
          "-x",
          "-R",
          rect,
          "-t",
          "png",
          file("c.png"),
        ]);
        return png(await readFile(file("c.png")));
      }, baseDir),
  };
  // Focus is optional on macOS; expose it when the native binding can read
  // the frontmost window (createQuartzScreen provides it).
  if (typeof cg.focus === "function") {
    screen.focus = async () => cg.focus?.() ?? null;
  }
  return screen;
}

interface CropNumbers {
  x: number;
  y: number;
  w: number;
  h: number;
}

// Only finite numbers reach the script, never model text.
function shot(kind: "frame" | "crop", r?: CropNumbers): string {
  const head = `$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type -Namespace Sky -Name Dpi -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][Sky.Dpi]::SetProcessDPIAware()
$s=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$o=New-Object System.IO.MemoryStream
`;
  if (kind === "crop") {
    const values = r as CropNumbers;
    return (
      head +
      `$x=[math]::Min($s.Width-1,[math]::Floor($s.Width*${values.x}/1000))
$y=[math]::Min($s.Height-1,[math]::Floor($s.Height*${values.y}/1000))
$w=[math]::Max(1,[math]::Min($s.Width-$x,[math]::Floor($s.Width*${values.w}/1000)))
$h=[math]::Max(1,[math]::Min($s.Height-$y,[math]::Floor($s.Height*${values.h}/1000)))
$b=New-Object System.Drawing.Bitmap($w,$h)
$g=[System.Drawing.Graphics]::FromImage($b)
$g.CopyFromScreen($s.X+$x,$s.Y+$y,0,0,$b.Size)
$b.Save($o,[System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($o.ToArray())`
    );
  }
  return (
    head +
    `$b=New-Object System.Drawing.Bitmap($s.Width,$s.Height)
$g=[System.Drawing.Graphics]::FromImage($b)
$g.CopyFromScreen($s.X,$s.Y,0,0,$b.Size)
$k=[math]::Min(1,1440/[math]::Max($s.Width,$s.Height))
$w=[math]::Max(1,[math]::Round($s.Width*$k))
$h=[math]::Max(1,[math]::Round($s.Height*$k))
$t=New-Object System.Drawing.Bitmap($w,$h)
$q=[System.Drawing.Graphics]::FromImage($t)
$q.InterpolationMode='HighQualityBilinear'
$q.DrawImage($b,0,0,$w,$h)
$c=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders()|Where-Object{$_.MimeType -eq 'image/jpeg'}
$p=New-Object System.Drawing.Imaging.EncoderParameters(1)
$p.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality,[long]78)
$t.Save($o,$c,$p)
[Convert]::ToBase64String($o.ToArray())`
  );
}

function windows(exec: Exec, win: WindowsScreenNative): ScreenDriver {
  const powershell = async (script: string, signal?: AbortSignal): Promise<Buffer> => {
    const out = String(
      await guard(exec, signal)("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        script,
      ]),
    ).trim();
    if (!/^[A-Za-z0-9+/]+=*$/.test(out)) throw Error("No screen image from PowerShell.");
    return Buffer.from(out, "base64");
  };
  const screen: ScreenDriver = {
    bounds: async () => win.bounds(),
    cursor: async () => {
      const { x, y } = win.cursor();
      return { x, y };
    },
    frame: async (signal?: AbortSignal) => jpeg(await powershell(shot("frame"), signal)),
    async crop(arg: Region, signal?: AbortSignal): Promise<string> {
      const r: CropNumbers = { x: 0, y: 0, w: 0, h: 0 };
      for (const key of ["x", "y", "w", "h"] as const) {
        const value: unknown = arg[key];
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw Error("Invalid crop region.");
        }
        r[key] = value;
      }
      return png(await powershell(shot("crop", r), signal));
    },
  };
  // Focus is optional on Windows; expose it when the native binding can read
  // the foreground window.
  if (typeof win.active === "function") {
    screen.focus = async () => win.active?.() ?? null;
  }
  return screen;
}

export function createScreen(options: ScreenOptions = {}): ScreenDriver {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const baseDir = options.tmpdir ?? tmpdir();
  const exec =
    options.exec ??
    createExec({
      env,
      platform,
      timeoutMs: options.timeoutMs ?? 15000,
      maxBuffer: 64 * 1024 * 1024,
      spawn: options.spawn,
    });

  if (platform === "darwin") {
    const native = (options.native as MacScreenNative | undefined) ?? createQuartzScreen(options.ffi);
    return mac(exec, native, baseDir);
  }
  if (platform === "win32") {
    const native = (options.native as WindowsScreenNative | undefined) ?? createUser32Screen(options.ffi);
    return windows(exec, native);
  }
  if (platform === "linux") {
    return env.HYPRLAND_INSTANCE_SIGNATURE ? hyprland(exec) : x11(exec, env);
  }
  throw Error("Screen capture is not supported on " + platform + ".");
}
