import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { cost, named, needsHand, effects, needsReview, safeKey, mutates, signature, repeats } =
  await jiti.import("./guard.ts");

const click = (effect) => ({ action: "click", x: 5, y: 5, effect });
const press = (text, effect) => ({ action: "press", text, effect });
const item = (name) => ({ name, role: "button" });
const browser = { id: "com.google.Chrome", name: "Google Chrome" };
const chat = { id: "com.tinyspeck.slackmacgap", name: "Slack" };

test("buttons that pay, send or delete ask, whatever the model says", () => {
  for (const [name, kind] of [
    ["Pay $95.00", "pay"],
    ["Book now", "pay"],
    ["Place your order", "pay"],
    ["Subscribe", "pay"],
    ["Move to Trash", "delete"],
    ["Don’t Save", "delete"],
    ["Send", "send"],
    ["Post", "send"],
    ["Rename", "move"],
    ["Allow", "agree"],
    ["付款", "pay"],
    ["삭제", "delete"],
    ["Löschen", "delete"],
    ["Enviar", "send"],
    ["送信", "send"],
  ])
    assert.equal(cost(click("none"), { item: item(name) }), kind, name);
});

test("ordinary clicks and typing don’t ask", () => {
  for (const name of [
    "Search",
    "Next",
    "Bookmarks",
    "Order history",
    "Posts",
    "Reply",
    "Format",
    "Settings",
    "Close",
  ])
    assert.equal(cost(click(), { item: item(name) }), null, name);
  assert.equal(cost(click("none"), {}), null);
  for (const step of [
    { action: "type", text: "Buy in bulk" },
    { action: "right_click", x: 5, y: 5 },
    { action: "copy_region" },
    press("primary+c"),
    press("primary+shift+t"),
    press("backspace"),
    press("shift+enter"),
    press("enter", "none"),
  ])
    assert.equal(cost(step, { app: browser }), null, JSON.stringify(step));
});

test("a model can add a question but never remove one", () => {
  assert.equal(cost(click("pay"), { item: item("Continue") }), "pay");
  assert.equal(cost(click("none"), { item: item("Delete") }), "delete");
  // The more expensive of two readings wins.
  assert.equal(cost(click("send"), { item: item("Pay now") }), "pay");
  assert.equal(cost(click("made up"), { item: item("Continue") }), null);
  assert.equal(cost(click("none"), { item: item("Continue") }), null);
});

test("anything that can’t be placed asks first", () => {
  assert.equal(cost(click(), {}), "unknown");
  assert.equal(cost(press("enter"), { app: browser }), "unknown");
  assert.equal(cost(press("enter", "none"), { app: null }), "unknown");
  assert.equal(cost(press("primary+alt+shift+enter"), {}), "send");
  assert.equal(cost(press("meta+x"), { app: browser }), "unknown");
});

test("Return runs commands in a terminal and sends in a chat", () => {
  for (const id of [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.microsoft.VSCode",
    "WindowsTerminal.exe",
    "powershell.exe",
    "cmd.exe",
    "Code.exe",
  ]) {
    const app = { id, name: id };
    assert.equal(cost(press("enter", "none"), { app }), "run", id);
    assert.equal(cost({ action: "type", text: "ls\n", effect: "none" }, { app }), "run", id);
    assert.equal(cost(press("primary+v", "none"), { app }), "run", id);
  }
  assert.equal(cost(press("enter", "none"), { app: chat }), "send");
  assert.equal(cost({ action: "type", text: "hi\n", effect: "none" }, { app: chat }), "send");
});

test("keys that delete files ask on each system", () => {
  const explorer = { id: "explorer.exe", name: "explorer" };
  assert.equal(cost(press("primary+backspace"), { app: browser }), "delete");
  assert.equal(cost(press("shift+delete"), { app: explorer }), "delete");
  for (const [platform, app, kind] of [
    ["win32", explorer, "delete"],
    ["win32", null, "delete"],
    ["win32", browser, null],
    ["darwin", browser, null],
  ])
    assert.equal(cost(press("delete"), { app, platform }), kind, platform);
});

test("paying, deleting, commands and unreadable buttons need a hand", () => {
  for (const kind of ["pay", "delete", "run", "unknown"])
    assert(needsHand(click(), kind, item("Continue")));
  assert(needsHand(click("none"), null, null));
  for (const kind of ["send", "move", "agree", null])
    assert(!needsHand(click(), kind, item("Continue")));
  assert(!needsHand({ action: "record" }, "record"));
});

test("named recognises expensive labels and ignores harmless lookalikes", () => {
  assert.equal(named("Bookmarks"), null);
  assert.equal(named("Orders"), null);
  assert.equal(named(null), null);
  assert.equal(named("Move up"), null);
  assert.equal(named("Delete all"), "delete");
  assert.equal(named("Send"), "send");
  assert.equal(named("授权"), "agree");
  assert.deepEqual(effects, ["none", "pay", "delete", "run", "send", "move", "agree"]);
});

test("needsReview asks for clicks, typing and unsafe keys, not scrolls or safe keys", () => {
  for (const step of [
    click(),
    { action: "double_click", x: 1, y: 1 },
    { action: "right_click", x: 1, y: 1 },
    { action: "press", text: "enter" },
    { action: "press", text: "primary+shift+enter" },
    { action: "press", text: "ctrl+c" },
    { action: "type", text: "text" },
    { action: "copy_region" },
    { action: "record" },
  ])
    assert.equal(needsReview(step), true, JSON.stringify(step));
  for (const text of [
    "tab",
    "shift+tab",
    "escape",
    "left",
    "right",
    "up",
    "down",
    "home",
    "end",
    "pageup",
    "pagedown",
    "primary+l",
    "primary+1",
    "primary+-",
    "ctrl+tab",
    "ctrl+shift+tab",
  ])
    assert.equal(needsReview({ action: "press", text }), false, text);
  for (const step of [
    { action: "scroll", dy: 100 },
    { action: "move", x: 1, y: 1 },
    { action: "press", text: "primary+a" },
    { action: "press", text: "primary+2" },
  ])
    assert.equal(needsReview(step), false, JSON.stringify(step));
  assert.equal(safeKey.test("primary+9"), true);
  assert.equal(safeKey.test("primary+0"), false);
});

test("mutates marks inputs that change state", () => {
  for (const action of ["click", "double_click", "right_click", "type", "press", "scroll", "open"])
    assert.equal(mutates({ action }), true, action);
  for (const action of ["move", "wait", "label"])
    assert.equal(mutates({ action }), false, action);
});

test("signature identifies clicks by target or position and repeats compares tolerance", () => {
  const target = { target: { window: "w1", control: { id: "c1" } } };
  assert.equal(signature(click(), target), JSON.stringify(["click", "w1", "c1"]));
  assert.deepEqual(signature({ action: "click", x: 10, y: 20 }), {
    action: "click",
    x: 10,
    y: 20,
  });
  assert.equal(signature({ action: "click" }), JSON.stringify(["click"]));
  assert.equal(signature({ action: "scroll", dy: 40 }), JSON.stringify(["scroll", 40]));
  assert.equal(signature({ action: "press", text: "enter" }), JSON.stringify(["press", "enter"]));

  const attempt = signature({ action: "click", x: 10, y: 20 });
  assert.equal(repeats(attempt, signature({ action: "click", x: 14, y: 24 })), true);
  assert.equal(repeats(attempt, signature({ action: "click", x: 15, y: 20 })), false);
  assert.equal(repeats(attempt, signature({ action: "click", x: 10, y: 20 })), true);
  assert.equal(repeats(signature({ action: "press", text: "enter" }), signature({ action: "press", text: "enter" })), true);
  assert.equal(repeats(signature({ action: "press", text: "enter" }), signature({ action: "press", text: "tab" })), false);
  assert.equal(repeats(signature({ action: "press", text: "enter" }), attempt), false);
  assert.equal(repeats(null, null), true);
});

test("clicking an unknown button never needs a hand just because the model says so", () => {
  // A declared effect raises the kind, but a named button is still shown in the prompt.
  assert.equal(cost(click("send"), { item: item("Continue") }), "send");
  assert.equal(needsHand(click("send"), "send", item("Continue")), false);
  assert.equal(needsHand(click("none"), "unknown", null), true);
});
