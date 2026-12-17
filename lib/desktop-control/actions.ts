// Adapted from Opensky's app/commands.js (MIT License, Copyright (c) 2026
// Saad Kamal and Opensky contributors). See ./NOTICE.md for attribution and
// the list of changes.
//
// This module keeps the shortcut normalization, chord validation and strict
// step validation from Opensky. The natural-language command parser, app
// allowlist and Electron-only actions are intentionally not ported.
//
// Positions and dimensions are normalized: 0..1000 on each axis of the
// display bounds. ScreenDriver and InputDriver speak display pixels; the
// runner maps between the two spaces.

import { effects, type Effect } from "./guard";

/** A point in display pixel space (the space used by screen.bounds/cursor and driver.move). */
export interface Point {
  x: number;
  y: number;
}

/** Display bounds in pixels. */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** A rectangle in the normalized 0..1000 space (used by ScreenDriver.crop). */
export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const DESKTOP_ACTIONS = [
  "move",
  "click",
  "double_click",
  "right_click",
  "scroll",
  "type",
  "press",
] as const;

export type DesktopAction = (typeof DESKTOP_ACTIONS)[number];

export type MouseButton = "left" | "right";
export type ClickCount = 1 | 2;

/**
 * Read-only desktop surface. `bounds()` and `cursor()` must be in the same
 * coordinate space as `InputDriver.move()` receives.
 */
export interface ScreenDriver {
  bounds(): Promise<Rect>;
  cursor(): Promise<Point>;
  /** Focused window identifier, or null when it cannot be determined. */
  focus?(): Promise<string | null>;
  /** Capture a frame (optional; not required by the runner). */
  frame?(signal?: AbortSignal): Promise<string>;
  /** Capture a normalized target region (0..1000). Required for approval binding. */
  crop?(region: Region, signal?: AbortSignal): Promise<string>;
}

/**
 * Input sink. `move` and `click` take pixel coordinates; `click` uses
 * `"left" | "right"` and a click count of 1 or 2. `typing()` reports whether
 * the human is using the keyboard right now. On win32, `active()` must return
 * the focused window identifier so keyboard input stays bound to one window.
 */
export interface InputDriver {
  move(point: Point): Promise<void> | void;
  click(point: Point, button: MouseButton, count: ClickCount): Promise<void> | void;
  scroll(dy: number): Promise<void> | void;
  type(text: string, signal?: AbortSignal): Promise<void> | void;
  press(chord: string, signal?: AbortSignal): Promise<void> | void;
  typing(): boolean;
  active?(): string | null;
}

export interface DesktopStep {
  action: DesktopAction;
  /** What the caller claims the step does; only ever raises review cost. */
  effect?: Effect;
  x?: number;
  y?: number;
  dy?: number;
  text?: string;
}

export const maxSteps = 8;
export const MAX_TEXT_LENGTH = 5000;
export const MAX_SCROLL = 3000;

// Every desktop driver accepts these chords.
const chordPattern =
  "(?:(?:primary|ctrl|alt|shift|meta)\\s*\\+\\s*){0,4}(?:[a-z0-9,./=[\\]-]|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown)";
export const chordOnly = new RegExp("^" + chordPattern + "$", "i");

// Models and people spell the same keys many ways. Map every alias onto a
// canonical chord the drivers and chordPattern already accept.
const aliasKeys: Readonly<Record<string, string>> = {
  control: "ctrl",
  ctl: "ctrl",
  cmd: "primary",
  command: "primary",
  win: "meta",
  windows: "meta",
  super: "meta",
  os: "meta",
  gui: "meta",
  option: "alt",
  opt: "alt",
  return: "enter",
  cr: "enter",
  esc: "escape",
  del: "delete",
  bs: "backspace",
  spacebar: "space",
  "space bar": "space",
  arrowup: "up",
  arrow_up: "up",
  "arrow up": "up",
  arrowdown: "down",
  arrow_down: "down",
  "arrow down": "down",
  arrowleft: "left",
  arrow_left: "left",
  "arrow left": "left",
  arrowright: "right",
  arrow_right: "right",
  "arrow right": "right",
  pgup: "pageup",
  page_up: "pageup",
  "page up": "pageup",
  prior: "pageup",
  pgdn: "pagedown",
  page_down: "pagedown",
  "page down": "pagedown",
  next: "pagedown",
  equal: "=",
  equals: "=",
  minus: "-",
  dash: "-",
  hyphen: "-",
  comma: ",",
  period: ".",
  dot: ".",
  slash: "/",
  forwardslash: "/",
  bracketleft: "[",
  leftbracket: "[",
  bracketright: "]",
  rightbracket: "]",
};

/**
 * Empty components stay in the result so chordOnly and the drivers reject
 * "+delete", "ctrl++a" and "ctrl+enter+" instead of dropping them. A literal
 * plus stays unsupported: unshifted "=" types "=" on a US layout.
 */
export function normalizeShortcut(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*\+\s*/g, "+")
    .split("+")
    .map((part) => (Object.hasOwn(aliasKeys, part) ? aliasKeys[part] : part))
    .join("+");
}

/** True when `value` normalizes to a canonical chord the drivers accept. */
export function isShortcut(value: unknown): boolean {
  return typeof value === "string" && chordOnly.test(normalizeShortcut(value));
}

const EFFECTS = new Set<string>(effects);

const allowedFields: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["move", new Set(["action", "effect", "x", "y"])],
  ["click", new Set(["action", "effect", "x", "y"])],
  ["double_click", new Set(["action", "effect", "x", "y"])],
  ["right_click", new Set(["action", "effect", "x", "y"])],
  ["scroll", new Set(["action", "effect", "x", "y", "dy"])],
  ["type", new Set(["action", "effect", "text"])],
  ["press", new Set(["action", "effect", "text"])],
]);

// Tab, line feed and carriage return stay allowed: line breaks are meaningful
// in typed text (they can submit a form or run a command). Other C0 controls,
// DEL and lone surrogates are rejected.
const ALLOWED_TEXT_CONTROLS = new Set([0x09, 0x0a, 0x0d]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnitCoordinate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1000;
}

function isValidTypingText(text: string): boolean {
  if (!text || text.length > MAX_TEXT_LENGTH) return false;
  for (const character of text) {
    const code = character.codePointAt(0) as number;
    if (code >= 0xd800 && code <= 0xdfff) return false; // lone surrogate
    if (code === 0x7f) return false;
    if (code < 0x20 && !ALLOWED_TEXT_CONTROLS.has(code)) return false;
  }
  return true;
}

/**
 * Validate a whole batch before any input. Rejects unknown fields, wrong
 * types, out-of-range coordinates/scroll amounts, oversize or control-laden
 * text and unsupported chords. Normalizes `press.text` in place (the same
 * object is kept so target binding can track step identity).
 */
export function validate(steps: unknown): DesktopStep[] {
  if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps)
    throw Error(`Expected 1–${maxSteps} actions`);

  for (const entry of steps) {
    if (!isPlainObject(entry)) throw Error("Unsupported action");
    const s = entry;
    const action = s.action;
    if (typeof action !== "string" || !(DESKTOP_ACTIONS as readonly string[]).includes(action))
      throw Error("Unsupported action");

    const allowed = allowedFields.get(action) as ReadonlySet<string>;
    for (const key of Object.keys(s)) {
      if (!allowed.has(key)) throw Error("Unknown field: " + key);
    }
    if (Object.getOwnPropertySymbols(s).length) throw Error("Unknown field: symbol");

    if ("effect" in s) {
      if (typeof s.effect !== "string" || !EFFECTS.has(s.effect))
        throw Error("Unsupported effect");
    }

    if (action === "type" || action === "press") {
      if (typeof s.text !== "string" || !s.text || s.text.length > MAX_TEXT_LENGTH)
        throw Error("Invalid text");
    }
    if (action === "type" && !isValidTypingText(s.text as string)) throw Error("Invalid text");
    if (action === "press") {
      const normalized = normalizeShortcut(s.text as string);
      if (!chordOnly.test(normalized)) throw Error("Unsupported shortcut");
      s.text = normalized;
    }

    if (action === "scroll") {
      if (
        typeof s.dy !== "number" ||
        !Number.isInteger(s.dy) ||
        Math.abs(s.dy) > MAX_SCROLL
      )
        throw Error("Invalid scroll amount");
    }

    const hasX = Object.hasOwn(s, "x");
    const hasY = Object.hasOwn(s, "y");
    if (action === "move" || hasX || hasY) {
      if (!hasX || !hasY || !isUnitCoordinate(s.x) || !isUnitCoordinate(s.y))
        throw Error("Invalid position");
    }
  }

  return steps as DesktopStep[];
}
