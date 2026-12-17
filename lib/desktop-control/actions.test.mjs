import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { normalizeShortcut, isShortcut, chordOnly, validate, maxSteps } = await jiti.import("./actions.ts");

test("normalizeShortcut maps common aliases onto keys every driver supports", () => {
  for (const [value, expected] of [
    ["control+return", "ctrl+enter"],
    ["Ctrl + Option + Del", "ctrl+alt+delete"],
    ["cmd+shift+p", "primary+shift+p"],
    ["win+r", "meta+r"],
    ["super+e", "meta+e"],
    ["opt+bs", "alt+backspace"],
    ["esc", "escape"],
    ["cr", "enter"],
    ["spacebar", "space"],
    ["Space Bar", "space"],
    ["option+arrowleft", "alt+left"],
    ["arrow_right", "right"],
    ["page_up", "pageup"],
    ["shift+pgdn", "shift+pagedown"],
    ["alt+prior", "alt+pageup"],
    ["next", "pagedown"],
    ["equal", "="],
    ["minus", "-"],
    ["dash", "-"],
    ["comma", ","],
    ["dot", "."],
    ["forwardslash", "/"],
    ["bracketleft", "["],
    ["rightbracket", "]"],
    ["Ctrl+Alt+T", "ctrl+alt+t"],
  ]) {
    assert.equal(normalizeShortcut(value), expected, value);
    assert.equal(normalizeShortcut(expected), expected, value);
  }
});

test("normalizeShortcut keeps every component, leaving empty ones invalid", () => {
  for (const [value, normalized] of [
    ["+delete", "+delete"],
    ["ctrl++a", "ctrl++a"],
    ["ctrl+enter+", "ctrl+enter+"],
    ["ctrl++", "ctrl++"],
    ["primary + +", "primary++"],
    ["ctrl+shift++", "ctrl+shift++"],
    ["+", "+"],
    ["alt+", "alt+"],
    ["a+b", "a+b"],
  ]) {
    assert.equal(normalizeShortcut(value), normalized, value);
    assert.equal(isShortcut(value), false, value);
  }
  // Prototype keys must not resolve as aliases.
  assert.equal(normalizeShortcut("constructor"), "constructor");
  assert.equal(normalizeShortcut("__proto__"), "__proto__");
  for (const text of ["f5", "shift", "ctrl+--help", "__proto__", "plus"])
    assert.throws(() => validate([{ action: "press", text }]), /Unsupported shortcut/, text);
});

test("chord validation accepts only canonical shortcuts", () => {
  for (const text of ["primary+[", "Ctrl + Shift + T", "meta+]", "escape", "alt+=", "primary+-"])
    assert.equal(chordOnly.test(normalizeShortcut(text)), true, text);
  for (const text of ["a+b", "ctrl+enter+", "primary+ctrl+alt+shift+meta+a", "f12", "hello world"])
    assert.equal(chordOnly.test(normalizeShortcut(text)), false, text);
});

test("validate accepts the seven actions and stores canonical press chords", () => {
  const steps = [
    { action: "move", x: 0, y: 1000 },
    { action: "click", x: 500, y: 500 },
    { action: "click" },
    { action: "double_click", x: 1, y: 2, effect: "none" },
    { action: "right_click", x: 999, y: 0, effect: "pay" },
    { action: "scroll", dy: -3000, x: 100, y: 100 },
    { action: "type", text: "hello\nworld\t!" },
    { action: "press", text: "control+return" },
  ];
  const result = validate(steps);
  assert.equal(result, steps);
  assert.equal(steps.at(-1).text, "ctrl+enter");
  validate([{ action: "scroll", dy: 0 }]);
  for (const text of ["primary+[", "Ctrl + Shift + T", "meta+]", "escape"])
    validate([{ action: "press", text }]);
  assert.equal(maxSteps, 8);
});

test("validate rejects malformed batches before anything runs", () => {
  for (const bad of [
    null,
    undefined,
    "click",
    {},
    [],
    Array(maxSteps + 1).fill({ action: "move", x: 1, y: 1 }),
    [null],
    [[]],
    [{ action: "explode" }],
    [{ action: "open", text: "browser" }],
    [{ action: "record", seconds: 3 }],
    [{ action: "copy_region", x: 1, y: 1, w: 10, h: 10 }],
    [{ action: "label", text: "x", x: 1, y: 1 }],
    [{ action: "box", x: 1, y: 1, w: 2, h: 2 }],
    [{ action: "line", x: 1, y: 1 }],
    [{ action: "wait" }],
    [{ action: "MOVE", x: 1, y: 1 }],
  ]) {
    assert.throws(() => validate(bad), /Expected|Unsupported action/, JSON.stringify(bad));
  }
});

test("validate rejects unknown fields and non-enum effects", () => {
  for (const [step, message] of [
    [{ action: "click", x: 1, y: 1, confirmed: true }, /Unknown field: confirmed/],
    [{ action: "click", x: 1, y: 1, text: "approved" }, /Unknown field: text/],
    [{ action: "press", text: "enter", x: 5 }, /Unknown field: x/],
    [{ action: "move", x: 1, y: 1, dy: 5 }, /Unknown field: dy/],
    [{ action: "type", text: "hi", w: 10 }, /Unknown field: w/],
    [{ action: "scroll", dy: 10, text: "down" }, /Unknown field: text/],
    [{ action: "click", x: 1, y: 1, effect: "approved" }, /Unsupported effect/],
    [{ action: "click", x: 1, y: 1, effect: 3 }, /Unsupported effect/],
  ]) {
    assert.throws(() => validate([step]), message, JSON.stringify(step));
  }
  const symbol = { action: "click", x: 1, y: 1 };
  symbol[Symbol("x")] = 1;
  assert.throws(() => validate([symbol]), /Unknown field: symbol/);
});

test("validate rejects invalid positions and scroll amounts", () => {
  for (const step of [
    { action: "move" },
    { action: "move", x: -1, y: 0 },
    { action: "move", x: 0, y: 1001 },
    { action: "move", x: Number.NaN, y: 0 },
    { action: "move", x: Number.POSITIVE_INFINITY, y: 0 },
    { action: "move", x: "5", y: 5 },
    { action: "move", x: 5 },
    { action: "move", y: 5 },
    { action: "move", x: null, y: 5 },
    { action: "click", x: 5 },
    { action: "click", y: 5 },
    { action: "click", x: 5, y: null },
    { action: "double_click", x: -0.1, y: 0 },
    { action: "right_click", x: 1000.1, y: 0 },
    { action: "scroll", dy: 10, x: 5 },
  ]) {
    assert.throws(() => validate([step]), /Invalid position/, JSON.stringify(step));
  }
  for (const step of [
    { action: "scroll" },
    { action: "scroll", dy: 1.5 },
    { action: "scroll", dy: "100" },
    { action: "scroll", dy: 3001 },
    { action: "scroll", dy: -3001 },
    { action: "scroll", dy: Number.NaN },
  ]) {
    assert.throws(() => validate([step]), /Invalid scroll amount/, JSON.stringify(step));
  }
});

test("validate rejects empty, oversize, control-laden and malformed text", () => {
  for (const text of [
    "",
    null,
    3,
    "a".repeat(5001),
    "ok\u0000bad",
    "ok\u0007bell",
    "ok\u001bescape",
    "ok\u007fdel",
    "lone\uD800surrogate",
  ]) {
    assert.throws(() => validate([{ action: "type", text }]), /Invalid text/, String(text));
  }
  assert.doesNotThrow(() => validate([{ action: "type", text: "a".repeat(5000) }]));
  assert.doesNotThrow(() => validate([{ action: "type", text: "tab\there\nnewline\r\nend" }]));
  assert.doesNotThrow(() => validate([{ action: "type", text: "你好🌐é" }]));

  for (const text of ["", null, "a".repeat(5001), "enter\u0000", "ctrl+a\nb"]) {
    assert.throws(() => validate([{ action: "press", text }]), /Invalid text|Unsupported shortcut/);
  }
});
