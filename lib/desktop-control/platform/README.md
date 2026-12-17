# `lib/desktop-control/platform`

Electron-free screen capture and cross-platform input drivers ported from
Opensky (`app/headless/capture.js`, `app/native.js`, `app/linux.js`). See
`NOTICE.md` for MIT attribution and per-file changes.

## Exports

- `createScreen(options?) -> ScreenDriver`
  - `bounds()`, `cursor()`, `focus()`, `frame(signal?)`, `crop(region, signal?)`
  - Frames are JPEG data URLs with the longest side ≤ 1440 px; crops are PNG data
    URLs of the normalized 0..1000 `region`; macOS temporary files live under a
    `pi-desktop-control-*` scratch directory that is always removed in `finally`.
- `createInputDriver(options?) -> InputDriver`
  - `move(point)`, `click(point, button, count)`, `scroll(dy)`,
    `press(chord, signal?)`, `type(text, signal?)`, `typing()`, `active()`
- Shared types (`ScreenDriver`, `InputDriver`, `Point`, `Rect`, `Region`) come
  from `../actions.ts`.
- Low-level helpers for reuse/testing: `createExec`, `buildChildEnvironment`,
  `fit`, `region`, `toScreen`, `windowId`, `createQuartzScreen`,
  `createQuartzInput`, `createUser32Screen`, `createUser32Input`, `linuxInput`.

## Platforms

| Platform | Screen | Input |
| --- | --- | --- |
| macOS (`darwin`) | CoreGraphics bounds/cursor/focus (koffi) + `screencapture`/`sips` | Quartz events via koffi |
| Windows (`win32`) | user32 metrics/cursor (koffi) + PowerShell `System.Drawing` | user32 `SetCursorPos`/`mouse_event`/`SendInput` via koffi |
| Linux X11 | `xdotool` geometry + `ffmpeg` x11grab | `xdotool` |
| Linux Hyprland (`HYPRLAND_INSTANCE_SIGNATURE`) | `hyprctl` + `grim` | `hyprctl`/`wtype`/`wlrctl` |

GNOME Wayland's portal helper is intentionally out of scope. Other Wayland
sessions fail closed (no fall-through to X11 input).

## Safety & testability

- Every child process is spawned with an argv array (never `shell: true` or a
  shell string). Typed text goes through stdin.
- Child environments pass through `lib/project-command-env.ts`'s
  `sanitizeProjectCommandEnvironment`, stripping host secrets such as
  `PI_WEB_PASSWORD`, `PI_DESKTOP_API_TOKEN`, `__NEXT_PRIVATE_*` and, in the
  desktop server, `PORT`/`NODE_ENV`.
- Helper errors never include stderr or environment values.
- `createScreen`/`createInputDriver` accept injected `exec`, `spawn`, `ffi`,
  `native` and `tmpdir`, so the unit tests (`*.test.mjs`) run without touching
  the real pointer, clipboard or display.
