// Adapted from Opensky's app/native.js (MIT License, Copyright (c) 2026
// Saad Kamal and Opensky contributors). See ./NOTICE.md.
//
// Key table and chord press logic shared by the macOS (Quartz) and Windows
// (user32) drivers. Each key entry is [macOS virtual keycode, Windows VK].

import { normalizeShortcut } from "../actions";

export type KeyPair = readonly [number, number];

export const keys: Record<string, KeyPair> = {
  enter: [36, 13],
  tab: [48, 9],
  space: [49, 32],
  escape: [53, 27],
  backspace: [51, 8],
  delete: [117, 46],
  left: [123, 37],
  right: [124, 39],
  down: [125, 40],
  up: [126, 38],
  home: [115, 36],
  end: [119, 35],
  pageup: [116, 33],
  pagedown: [121, 34],
  primary: [55, 17],
  ctrl: [59, 17],
  shift: [56, 16],
  alt: [58, 18],
  meta: [55, 91],
  "-": [27, 189],
  "=": [24, 187],
  ",": [43, 188],
  ".": [47, 190],
  "/": [44, 191],
  "[": [33, 219],
  "]": [30, 221],
};

// macOS virtual keycodes for a..z, Windows VK for A..Z (65 + i).
[
  0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32,
  9, 13, 7, 16, 6,
].forEach((code, i) => {
  keys[String.fromCharCode(97 + i)] = [code, 65 + i];
});

// macOS keycodes for 0..9, Windows VK for digits (48 + i).
[29, 18, 19, 20, 21, 23, 22, 26, 28, 25].forEach((code, i) => {
  keys[String(i)] = [code, 48 + i];
});

export type PressKey = (code: number, down: boolean, mask: number) => void;

/**
 * Build the press(chord) implementation for a native key dispatcher.
 * `mac` picks the first keycode from each pair (Quartz flags use `mask`;
 * Windows ignores the mask because modifiers are separate key events).
 */
export function createPress(mac: boolean, pressKey: PressKey): (value: string) => void {
  const modifiers: Record<string, number> = {
    primary: 1 << 20,
    meta: 1 << 20,
    shift: 1 << 17,
    ctrl: 1 << 18,
    alt: 1 << 19,
  };
  return (value: string): void => {
    const chord = normalizeShortcut(value).split("+");
    if (
      chord.length > 5 ||
      chord.some(
        (key, i) =>
          !Object.hasOwn(keys, key) ||
          (i < chord.length - 1 && !Object.hasOwn(modifiers, key)),
      )
    ) {
      throw Error("Unsupported shortcut");
    }
    let mask = 0;
    const held: string[] = [];
    try {
      for (const key of chord) {
        mask |= modifiers[key] || 0;
        pressKey(keys[key][mac ? 0 : 1], true, mask);
        held.unshift(key);
      }
    } finally {
      for (const key of held) {
        mask &= ~(modifiers[key] || 0);
        pressKey(keys[key][mac ? 0 : 1], false, mask);
      }
    }
  };
}
