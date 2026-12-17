# Third-party notice: Opensky platform drivers

The modules in this directory contain code adapted from **Opensky**
(`opensky` v0.8.0, MIT License) — source snapshot used for this port:
`E:\github\opensky-main`.

Original copyright:

> MIT License
>
> Copyright (c) 2026 Saad Kamal and Opensky contributors
>
> Permission is hereby granted, free of charge, to any person obtaining a copy
> of this software and associated documentation files (the "Software"), to deal
> in the Software without restriction, including without limitation the rights
> to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
> copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all
> copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
> IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
> FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
> AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
> LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
> SOFTWARE.

## Source files and changes

| Local file | Adapted from (Opensky) | Changes |
| --- | --- | --- |
| `screen.ts` | `app/headless/capture.js` | TypeScript port of `createScreen`, `fit`, `region`, `run` (`guard`/`run` replaced by the shared `exec.ts`), `pngSize`, `scratch`, `windowId`, the X11/Hyprland/macOS/Windows screen drivers and the PowerShell capture script. Scratch directory prefix changed from `opensky-capture-` to `pi-desktop-control-`; capture failures now go through the shared sanitized child environment. Added Windows `focus()` backed by `GetForegroundWindow`. GNOME Wayland portal support was not ported. |
| `native-mac.ts` | `app/native.js` (`quartz`), `app/headless/capture.js` (`quartz`) | TypeScript port of the CoreGraphics/ApplicationServices koffi bindings for pointer, scroll, keyboard and Unicode typing events, plus screen bounds and cursor. Added a CoreGraphics `CGWindowListCopyWindowInfo` focus probe (frontmost layer-0 window ID, no Accessibility prompt or helper process; new for this port). Bindings accept an injected koffi-compatible FFI module. |
| `native-windows.ts` | `app/native.js` (`windows`), `app/headless/capture.js` (`user32`) | TypeScript port of the user32 koffi bindings (`SetCursorPos`, `mouse_event`, `SendInput` key events, `GetForegroundWindow`, `GetAsyncKeyState`, DPI awareness, screen metrics, cursor). Uses the shared `windowsTyping` from `../input-guard.ts`. |
| `linux.ts` | `app/linux.js`, `app/wayland.js` (`scrollSteps`), `app/headless/capture.js` (`x11`/`hyprland` geometry) | TypeScript port of the X11/Hyprland input driver (`move`, `click`, `scroll`, `press`, `type`, `chord`), Hyprland monitor/cursor/active-window helpers and `scrollSteps`. Dropped app launching, the GNOME portal driver, niri/Sway helpers and the Electron bar's `keyboardTarget`/`clipboard` paths. |
| `keyboard.ts` | `app/native.js` (key tables, `press`) | TypeScript port of the key/modifier tables and chord press hold/release logic shared by macOS and Windows. |
| `ffi.ts` | — | Lazy `koffi` loader and minimal structural types (new for this port; `koffi` 3.5.0 is an exact runtime dependency). |
| `exec.ts` | `app/headless/capture.js` (`run`), `app/linux.js` (`run`) | Unified subprocess runner using `spawn` with argv arrays (no shell), the repository's shared sanitized child environment (`buildChildEnvironment`), stdin support, timeouts, abort handling that waits for the helper to close, and error messages that never include stderr or environment values. |
| `env.ts` | — | Thin wrapper around `lib/project-command-env.ts` (`sanitizeProjectCommandEnvironment`) so helper processes inherit the same strip list as other child processes. |
| `geometry.ts` | `app/headless/capture.js` (`fit`, `region`, `windowId`), `app/headless/runner.js` (`toScreen`) | Shared normalized 0..1000 ↔ pixel coordinate helpers. |
| `input.ts` / `index.ts` | `app/headless/cli.js` (`defaultDriver`) | `createInputDriver` factory selecting Quartz/user32/Linux adapters, plus the public exports for this directory. |

Tests in this directory (`*.test.mjs`) exercise the ported behaviour with
injected `exec`/`spawn`, injected koffi-compatible FFI fakes and fake native
bindings; they never move the real pointer or capture the real screen.
