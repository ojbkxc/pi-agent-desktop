// Public entry point for the Electron-free screen capture and input drivers.
//
// Adapted from Opensky's app/headless/capture.js, app/native.js, app/linux.js
// (MIT License, Copyright (c) 2026 Saad Kamal and Opensky contributors).
// See ./NOTICE.md for attribution and the list of changes.

export { createScreen, pngSize, scratch } from "./screen";
export type { ScreenOptions } from "./screen";
export { createInputDriver } from "./input";
export type { InputOptions } from "./input";
export { createExec, mapExecError } from "./exec";
export type { Exec, ExecOutput, ExecOptions, SpawnFn } from "./exec";
export { buildChildEnvironment } from "./env";
export { fit, region, toScreen, windowId } from "./geometry";
export { createQuartzScreen, createQuartzInput } from "./native-mac";
export type { MacScreenNative, MacInputNative } from "./native-mac";
export { createUser32Screen, createUser32Input } from "./native-windows";
export type { WindowsScreenNative, WindowsInputNative } from "./native-windows";
export {
  linuxInput,
  chord as linuxChord,
  scrollSteps,
  hyprMonitor,
  hyprCursor,
  hyprActiveWindow,
} from "./linux";
export type { HyprMonitor, LinuxChord } from "./linux";
export type { KoffiLike, KoffiLibrary, KoffiFn } from "./ffi";
export type { ScreenDriver, InputDriver, Point, Rect, Region } from "../actions";
