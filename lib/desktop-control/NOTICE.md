# Third-party notice: Opensky desktop control logic

The modules in this directory contain logic adapted from **Opensky**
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
| `actions.ts` | `app/commands.js` | TypeScript port of `normalizeShortcut`, the chord pattern and the clipboard-safe/keyboard step validation. Dropped the natural-language command parser, app/folder allowlist and Electron-only actions. Added strict unknown-field rejection, typing control-character checks, optional `effect` validation and exported driver/step types. |
| `guard.ts` | `app/controls/guard.js`, `app/controls/cost.js` | TypeScript port of `needsReview`, `safeKey`, `mutates`, `signature`, `repeats`, plus `cost`, `named`, `needsHand` and the `effects` list. Dropped the stateful `Guard` class (approval UI wiring lives in the extension) and the i18n question renderer. |
| `input-guard.ts` | `app/input-guard.js` | TypeScript port of `pointerMode`, `movedDuringAction`, `watchMovement`, `alignWindowsPointer`, `windowsKeys`, `windowsTyping`, `typeWindowsText`, `waitForRelease`, `waitForApprovalRelease`, `waitForEnterRelease`. Electron's cursor conversion is injected as a small `WindowsAlignScreen` interface; default delay uses `node:timers/promises`. |
| `runner.ts` | `app/headless/runner.js` | TypeScript port of `createRunner`, `supported`, `toScreen`, `act`/`execute`. Supports only `move`, `click`, `double_click`, `right_click`, `scroll`, `type`, `press`; removed Electron-only actions (`record`, `copy_region`, `label`, `box`, `line`), `open`, `wait` and mark callbacks. |
| `target.ts` | `app/headless/target.js` | TypeScript port of `bindTarget`, `patch`, `keyboard`. Removed the `open` action from retarget indexing; added injectable `now`/`delay`, explicit errors for a screen driver without `crop`/`focus`, and "running the agent" wording instead of Opensky. |

All files are pure logic: no Electron APIs are used. Tests in this directory
(`*.test.mjs`) exercise the ported behaviour with fake drivers, screens and
clocks and do not move the real pointer or capture the real screen.
