# Desktop control (`pi-desktop-control`)

Built-in extension that exposes the desktop-control core as pi tools. Adapted from
Opensky's headless controls (see `lib/desktop-control/NOTICE.md` and
`lib/desktop-control/platform/NOTICE.md`).

## Tools

Registered by `lib/desktop-control/extension.ts` (English names/descriptions):

| Tool | Inputs | Notes |
| --- | --- | --- |
| `desktop_screenshot` | optional `region` `{x,y,w,h}` on a 0..1000 grid | Read-only; returns an image content block plus pixel-size text. |
| `desktop_click` | `x`, `y` (0..1000), optional `button` (`left`/`right`), optional `count` (`1`/`2`) | `right` + `2` is rejected. |
| `desktop_move` | `x`, `y` | Moves the pointer. |
| `desktop_scroll` | `dy` (integer, magnitude at most 3000), optional `x`, `y` | Without `x`/`y` scrolls at the current pointer. |
| `desktop_type` | `text` (max 5000 chars, no C0 controls except tab/CR/LF) | Types into the focused window. |
| `desktop_key` | `keys` chord, normalized by `normalizeShortcut` | e.g. `enter`, `escape`, `ctrl+c`, `primary+l`. |

## Settings

`lib/desktop-control/settings.ts` stores `{ enabled, approvalMode }` under
`desktopControl` in `~/.pi/agent/pi-web/settings.json` and is edited in
Settings › General › Desktop control (`components/DesktopControlSettings.tsx`,
`GET/PUT /api/desktop-control/settings`). Every tool execution re-reads the
settings:

- `enabled: false` (default) rejects every desktop tool — including
  `desktop_screenshot` — before any capture, driver creation or prompt.
- `approvalMode: "sensitive"` asks for confirmation on clicks, typed text,
  non-safe keys, and any step raised by `guard.needsReview` / `guard.cost` +
  `needsHand`. `move` and `scroll` run directly.
- `approvalMode: "all"` asks for confirmation on every input tool.

## Approval and safety

Input tools go through the existing extension UI pipe:
`ctx.ui.confirm(title, message, { timeout, signal })`. The message names the
action, normalized coordinates and percentages, JSON-quoted/escaped text or key
chord, and the `guard.cost` target risk.

Approval is **fail-closed** (unlike `pi-tool-approval`'s fail-open shell guard):

- `hasUI === false`, missing `ctx.ui`/`confirm`, a non-`true` answer, a thrown
  `confirm`, timeout, or abort all stop the action before the input driver is
  created or called. Model parameters have no approval field; extra fields such
  as `approve`/`confirmed` are ignored.
- Screenshots are read-only and need no confirmation but remain gated by
  `enabled`.
- One desktop batch runs at a time; concurrent calls are rejected with
  `Paused · Another desktop action is pending.` Inputs are never retried
  automatically. On a target change after a click the batch re-binds and
  re-approves only the remaining steps.
- Validation, risk classification, target binding and execution reuse
  `lib/desktop-control/{actions,guard,target,runner}.ts`; drivers come from
  `lib/desktop-control/platform`. No screenshot data or typed text is logged or
  persisted by this module; adapters in `platform/` clean up their temp files.

## Assembly

`pi-desktop-control` is appended to `PI_EXTENSION_BUILTIN_NAMES` and wired in
`lib/pi-extension-builtins.ts` (normal sessions only). It is not loaded for
team-member subagents, chat-only / workspace chat sessions, lean members, or
unattended sessions marked with `skipToolApproval`. Users can disable it with
`-builtin:pi-desktop-control` in the `extensions` setting.

## Focus binding

`bindTarget` requires `screen.focus()` whenever a batch types or presses keys
(fail-closed). Windows (user32 active window), Linux (X11/Hyprland active
window) and macOS (CoreGraphics `CGWindowListCopyWindowInfo` frontmost-window
probe in `platform/native-mac.ts`) all provide it. If the probe cannot read the
focused window (returns `null` or throws), the batch is still rejected with the
core "Can’t check which window has focus here" message.

## Tests

- `lib/desktop-control/extension.test.mjs` — fake screen/driver/UI: disabled
  gate, sensitive/all approvals, rejection, timeout, throwing confirm, no UI,
  model approve-field bypass attempt, abort, validation, concurrency lock,
  screenshot image block/region.
- `lib/pi-extension-builtins.integration.test.mjs` — registers the tools,
  `-builtin:pi-desktop-control` switch, excluded for member/lean/unattended.
- `lib/builtin-extensions.test.mjs` — settings switches include the new name.
