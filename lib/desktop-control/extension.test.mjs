import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const {
  createDesktopControlExtension,
  DESKTOP_CONFIRM_TITLE,
  DESKTOP_DISABLED_MESSAGE,
  DESKTOP_NO_UI_MESSAGE,
  DESKTOP_PENDING_MESSAGE,
  DESKTOP_APPROVAL_REJECTED_MESSAGE,
  DESKTOP_APPROVAL_TIMEOUT_MESSAGE,
  DESKTOP_APPROVAL_FAILED_MESSAGE,
  DESKTOP_CANCELLED_MESSAGE,
  stepNeedsApproval,
} = await jiti.import("./extension.ts");

const TOOL_NAMES = [
  "desktop_screenshot",
  "desktop_click",
  "desktop_move",
  "desktop_scroll",
  "desktop_type",
  "desktop_key",
];

const BOUNDS = { x: 0, y: 0, width: 1000, height: 1000 };

function pngDataUrl(width, height) {
  const bytes = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

const DEFAULT_FRAME = pngDataUrl(2, 3);
const DEFAULT_CROP = pngDataUrl(120, 80);

/**
 * Fake screen + input driver that speak the same 1000×1000 pixel space.
 * Focus sequence defaults to ["target", "other", "target"] so type/press
 * passes bind → ready (the prompt window was not the target) → restored.
 */
function makeDesk({
  pointer = { x: 0, y: 0 },
  typing = false,
  focusSequence = ["target", "other", "target"],
  frame = DEFAULT_FRAME,
  crop = DEFAULT_CROP,
} = {}) {
  const state = { pointer: { ...pointer }, typing, focus: [...focusSequence] };
  const screenCalls = { bounds: 0, cursor: 0, crop: [], frame: 0, focus: 0 };
  const driverCalls = [];
  const screen = {
    bounds: async () => {
      screenCalls.bounds += 1;
      return BOUNDS;
    },
    cursor: async () => {
      screenCalls.cursor += 1;
      return { ...state.pointer };
    },
    focus: async () => {
      screenCalls.focus += 1;
      if (state.focus.length > 1) return state.focus.shift();
      return state.focus[0] ?? null;
    },
    frame: async (signal) => {
      screenCalls.frame += 1;
      if (signal?.aborted) throw Error("Cancelled");
      return typeof frame === "function" ? frame(signal) : frame;
    },
    crop: async (region, signal) => {
      screenCalls.crop.push(region);
      if (signal?.aborted) throw Error("Cancelled");
      return typeof crop === "function" ? crop(region, signal) : crop;
    },
  };
  const driver = {
    async move(point) {
      driverCalls.push(["move", point.x, point.y]);
      state.pointer = { ...point };
    },
    async click(point, button, count) {
      driverCalls.push(["click", point.x, point.y, button, count]);
    },
    async scroll(dy) {
      driverCalls.push(["scroll", dy]);
    },
    async type(text) {
      driverCalls.push(["type", text]);
    },
    async press(chord) {
      driverCalls.push(["press", chord]);
    },
    typing: () => state.typing,
    active: () => "target",
  };
  return { screen, driver, calls: { screen: screenCalls, driver: driverCalls }, state };
}

function setup({
  settings = { enabled: true, approvalMode: "sensitive" },
  desk = makeDesk(),
  confirm = async () => true,
  ctx = { hasUI: true, ui: { confirm } },
  extensionOptions = {},
} = {}) {
  const tools = new Map();
  const confirmCalls = [];
  const ui = {
    confirm: (title, message, opts) => {
      confirmCalls.push({ title, message, opts });
      return confirm(title, message, opts);
    },
  };
  const effectiveCtx = ctx && typeof ctx === "object" && "ui" in ctx
    ? (ctx.ui ? { ...ctx, ui: { confirm: ui.confirm } } : ctx)
    : ctx;
  const created = { screen: 0, driver: 0 };
  const pi = {
    registerTool: (tool) => {
      tools.set(tool.name, tool);
    },
  };
  createDesktopControlExtension({
    readSettings: () => settings,
    createScreen: () => {
      created.screen += 1;
      return desk.screen;
    },
    createInputDriver: () => {
      created.driver += 1;
      return desk.driver;
    },
    platform: "darwin",
    lock: { busy: false },
    ...extensionOptions,
  })(pi);
  const call = (name, params, { signal, ctx: callCtx } = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} must be registered`);
    return tool.execute("call-1", params, signal, undefined, callCtx === undefined ? effectiveCtx : callCtx);
  };
  return { tools, call, confirmCalls, created, desk, settings };
}

const textOf = (result) =>
  (result.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");

// ───────────────────────── registration ─────────────────────────

test("registers all six desktop tools with English names and descriptions", () => {
  const { tools } = setup();
  for (const name of TOOL_NAMES) {
    const tool = tools.get(name);
    assert.ok(tool, `${name} must be registered`);
    assert.match(tool.description, /[A-Za-z]/);
  }
  assert.equal(tools.size, 6);
});

// ───────────────────────── settings gate ─────────────────────────

test("enabled=false rejects every desktop tool before capture, driver creation or confirmation", async () => {
  const s = setup({ settings: { enabled: false, approvalMode: "sensitive" } });
  const calls = [
    ["desktop_screenshot", {}],
    ["desktop_click", { x: 500, y: 500 }],
    ["desktop_move", { x: 100, y: 100 }],
    ["desktop_scroll", { dy: 120 }],
    ["desktop_type", { text: "hello" }],
    ["desktop_key", { keys: "enter" }],
  ];
  for (const [name, params] of calls) {
    const result = await s.call(name, params);
    assert.equal(result.isError, true, name);
    assert.equal(textOf(result), DESKTOP_DISABLED_MESSAGE, name);
    assert.match(textOf(result), /Settings/);
  }
  assert.equal(s.created.screen, 0, "must not create a screen driver while disabled");
  assert.equal(s.created.driver, 0, "must not create an input driver while disabled");
  assert.equal(s.confirmCalls.length, 0);
  assert.deepEqual(s.desk.calls.screen, { bounds: 0, cursor: 0, crop: [], frame: 0, focus: 0 });
  assert.deepEqual(s.desk.calls.driver, []);
});

test("settings are re-read on every execution", async () => {
  const settings = { enabled: false, approvalMode: "sensitive" };
  const s = setup({ settings });
  const first = await s.call("desktop_move", { x: 10, y: 20 });
  assert.equal(first.isError, true);
  settings.enabled = true;
  const second = await s.call("desktop_move", { x: 10, y: 20 });
  assert.equal(second.isError, undefined);
  assert.deepEqual(s.desk.calls.driver, [["move", 10, 20]]);
});

// ───────────────────────── approval: sensitive vs all ─────────────────────────

test("sensitive mode asks for clicks, sends the action/percentages/risk, and runs after approval", async () => {
  const desk = makeDesk();
  const s = setup({ desk });
  const result = await s.call("desktop_click", { x: 500, y: 250 });
  assert.equal(result.isError, undefined);
  assert.equal(s.confirmCalls.length, 1);
  const { title, message, opts } = s.confirmCalls[0];
  assert.equal(title, DESKTOP_CONFIRM_TITLE);
  assert.match(message, /left click/);
  assert.match(message, /\(500, 250\)/);
  assert.match(message, /50\.0%/);
  assert.match(message, /25\.0%/);
  assert.match(message, /target risk/);
  assert.equal(typeof opts?.timeout, "number");
  assert.ok(opts?.signal instanceof AbortSignal);
  assert.deepEqual(desk.calls.driver, [["move", 500, 250], ["click", 500, 250, "left", 1]]);
});

test("sensitive mode: a rejected click is blocked and never creates the input driver", async () => {
  const desk = makeDesk();
  const s = setup({ desk, confirm: async () => false });
  const result = await s.call("desktop_click", { x: 10, y: 20 });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_APPROVAL_REJECTED_MESSAGE);
  assert.equal(s.confirmCalls.length, 1);
  assert.deepEqual(desk.calls.driver, []);
  assert.equal(s.created.driver, 0);
});

test("sensitive mode: confirm returning a non-true value is rejected", async () => {
  const desk = makeDesk();
  const s = setup({ desk, confirm: async () => undefined });
  const result = await s.call("desktop_click", { x: 10, y: 20 });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_APPROVAL_REJECTED_MESSAGE);
  assert.deepEqual(desk.calls.driver, []);
});

test("desktop_type needs confirmation, escapes the text in the prompt, and runs after approval", async () => {
  const desk = makeDesk();
  const s = setup({ desk });
  const text = 'hello "world"\nsecond line';
  const result = await s.call("desktop_type", { text });
  assert.equal(result.isError, undefined);
  assert.equal(s.confirmCalls.length, 1);
  assert.match(s.confirmCalls[0].message, /type text/);
  assert.ok(s.confirmCalls[0].message.includes(JSON.stringify(text)), "text must be quoted/escaped");
  assert.match(s.confirmCalls[0].message, /\\n/, "newlines must be escaped, not raw");
  assert.deepEqual(desk.calls.driver, [["type", text]]);
});

test("sensitive mode: non-safe key chords need confirmation; safe keys run directly", async () => {
  const desk = makeDesk();
  const s = setup({ desk, confirm: async () => false });
  const rejected = await s.call("desktop_key", { keys: "ctrl+c" });
  assert.equal(rejected.isError, true);
  assert.equal(s.confirmCalls.length, 1);
  assert.match(s.confirmCalls[0].message, /press key "ctrl\+c"/);
  assert.deepEqual(desk.calls.driver, []);

  const safeDesk = makeDesk({ focusSequence: ["target"] });
  const s2 = setup({ desk: safeDesk });
  const direct = await s2.call("desktop_key", { keys: "escape" });
  assert.equal(direct.isError, undefined);
  assert.equal(s2.confirmCalls.length, 0);
  assert.deepEqual(safeDesk.calls.driver, [["press", "escape"]]);
});

test("sensitive mode: move and scroll run without confirmation", async () => {
  const desk = makeDesk();
  const s = setup({ desk });
  const moved = await s.call("desktop_move", { x: 100, y: 200 });
  assert.equal(moved.isError, undefined);
  const scrolled = await s.call("desktop_scroll", { dy: 120 });
  assert.equal(scrolled.isError, undefined);
  assert.equal(s.confirmCalls.length, 0);
  assert.deepEqual(desk.calls.driver, [["move", 100, 200], ["scroll", 120]]);
});

test("all mode asks for move and scroll too, and rejection blocks them", async () => {
  const settings = { enabled: true, approvalMode: "all" };
  const allowedDesk = makeDesk();
  const allowed = setup({ settings, desk: allowedDesk });
  const move = await allowed.call("desktop_move", { x: 10, y: 20 });
  assert.equal(move.isError, undefined);
  const scroll = await allowed.call("desktop_scroll", { dy: 60 });
  assert.equal(scroll.isError, undefined);
  assert.equal(allowed.confirmCalls.length, 2);
  assert.match(allowed.confirmCalls[0].message, /approval mode: all/);
  // In all mode the scroll is reviewed like a pointer target, so bindTarget fills
  // in the cursor position and the runner moves to it before scrolling.
  assert.deepEqual(allowedDesk.calls.driver, [["move", 10, 20], ["move", 10, 20], ["scroll", 60]]);

  const deniedDesk = makeDesk();
  const denied = setup({ settings, desk: deniedDesk, confirm: async () => false });
  const deniedMove = await denied.call("desktop_move", { x: 10, y: 20 });
  const deniedScroll = await denied.call("desktop_scroll", { dy: 60 });
  assert.equal(deniedMove.isError, true);
  assert.equal(deniedScroll.isError, true);
  assert.equal(denied.confirmCalls.length, 2);
  assert.deepEqual(deniedDesk.calls.driver, []);
});

test("stepNeedsApproval matches sensitive vs all semantics", () => {
  assert.equal(stepNeedsApproval({ action: "click", x: 1, y: 1 }, "sensitive", "darwin"), true);
  assert.equal(stepNeedsApproval({ action: "type", text: "hi" }, "sensitive", "darwin"), true);
  assert.equal(stepNeedsApproval({ action: "press", text: "enter" }, "sensitive", "darwin"), true);
  assert.equal(stepNeedsApproval({ action: "press", text: "escape" }, "sensitive", "darwin"), false);
  assert.equal(stepNeedsApproval({ action: "move", x: 1, y: 1 }, "sensitive", "darwin"), false);
  assert.equal(stepNeedsApproval({ action: "scroll", dy: 10 }, "sensitive", "darwin"), false);
  assert.equal(stepNeedsApproval({ action: "move", x: 1, y: 1 }, "all", "darwin"), true);
  assert.equal(stepNeedsApproval({ action: "scroll", dy: 10 }, "all", "darwin"), true);
  assert.equal(stepNeedsApproval({ action: "press", text: "escape" }, "all", "darwin"), true);
});

// ───────────────────────── fail-closed approval failures ─────────────────────────

test("confirmation timeout blocks the action", async () => {
  const desk = makeDesk();
  const s = setup({
    desk,
    // A UI that never answers and ignores the abort signal.
    confirm: () => new Promise(() => {}),
    extensionOptions: { confirmTimeoutMs: 20 },
  });
  const result = await s.call("desktop_click", { x: 10, y: 20 });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_APPROVAL_TIMEOUT_MESSAGE);
  assert.equal(s.confirmCalls.length, 1);
  assert.deepEqual(desk.calls.driver, []);
  assert.equal(s.created.driver, 0);
});

test("a throwing confirm is fail-closed", async () => {
  const desk = makeDesk();
  const s = setup({
    desk,
    confirm: async () => {
      throw Error("ui exploded");
    },
  });
  const result = await s.call("desktop_click", { x: 10, y: 20 });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_APPROVAL_FAILED_MESSAGE);
  assert.doesNotMatch(textOf(result), /ui exploded/);
  assert.deepEqual(desk.calls.driver, []);
});

test("no UI is fail-closed for input tools (hasUI=false, missing ui, missing confirm, missing ctx)", async () => {
  const contexts = [
    { hasUI: false, ui: { confirm: async () => true } },
    { hasUI: true },
    { hasUI: true, ui: {} },
    undefined,
  ];
  for (const ctx of contexts) {
    const desk = makeDesk();
    const s = setup({ desk });
    const result = await s.call("desktop_click", { x: 10, y: 20 }, { ctx: ctx ?? {} });
    assert.equal(result.isError, true, JSON.stringify(ctx));
    assert.equal(textOf(result), DESKTOP_NO_UI_MESSAGE);
    assert.equal(s.confirmCalls.length, 0);
    assert.deepEqual(desk.calls.driver, []);
  }
});

test("model parameters such as approve/confirmed cannot bypass confirmation", async () => {
  const desk = makeDesk();
  const s = setup({ desk, confirm: async () => false });
  const result = await s.call("desktop_click", { x: 10, y: 20, approve: true, confirmed: true });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_APPROVAL_REJECTED_MESSAGE);
  assert.equal(s.confirmCalls.length, 1);
  assert.deepEqual(desk.calls.driver, []);
});

test("an already-aborted signal cancels before capture or prompt", async () => {
  const desk = makeDesk();
  const s = setup({ desk });
  const controller = new AbortController();
  controller.abort();
  const result = await s.call("desktop_click", { x: 10, y: 20 }, { signal: controller.signal });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_CANCELLED_MESSAGE);
  assert.equal(s.confirmCalls.length, 0);
  assert.equal(s.created.screen, 0);
  assert.deepEqual(desk.calls.driver, []);
});

test("aborting while the confirmation is pending cancels the action", async () => {
  const desk = makeDesk();
  const controller = new AbortController();
  const s = setup({
    desk,
    confirm: (_title, _message, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal.addEventListener("abort", () => reject(Error("aborted by host")), { once: true });
      }),
  });
  const pending = s.call("desktop_click", { x: 10, y: 20 }, { signal: controller.signal });
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_CANCELLED_MESSAGE);
  assert.deepEqual(desk.calls.driver, []);
});

// ───────────────────────── validation ─────────────────────────

test("invalid coordinates, chords, text and scroll amounts are rejected before any screen/driver/confirm", async () => {
  const cases = [
    ["desktop_click", { x: 1001, y: 500 }, /Invalid position/],
    ["desktop_click", { x: -1, y: 500 }, /Invalid position/],
    ["desktop_click", { x: "500", y: 500 }, /Invalid position/],
    ["desktop_click", { x: 500, y: 500, button: "middle" }, /Invalid button/],
    ["desktop_click", { x: 500, y: 500, button: "right", count: 2 }, /Right double-click/],
    ["desktop_click", { x: 500, y: 500, count: 3 }, /Invalid click count/],
    ["desktop_move", { x: 500 }, /Invalid position/],
    ["desktop_scroll", { dy: 3001 }, /Invalid scroll amount/],
    ["desktop_scroll", { dy: 1.5 }, /Invalid scroll amount/],
    ["desktop_scroll", { x: 100, dy: 10 }, /Invalid position/],
    ["desktop_type", { text: "" }, /Invalid text/],
    ["desktop_type", { text: "bad\u0000text" }, /Invalid text/],
    ["desktop_type", { text: "x".repeat(5001) }, /Invalid text/],
    ["desktop_key", { keys: "rm -rf" }, /Unsupported shortcut/],
    ["desktop_key", { keys: "ctrl++a" }, /Unsupported shortcut/],
    ["desktop_key", { keys: "" }, /Invalid text/],
  ];
  for (const [name, params, pattern] of cases) {
    const s = setup();
    const result = await s.call(name, params);
    assert.equal(result.isError, true, `${name} ${JSON.stringify(params)}`);
    assert.match(textOf(result), pattern, `${name} ${JSON.stringify(params)}`);
    assert.equal(s.confirmCalls.length, 0, `${name} must not prompt`);
    assert.equal(s.created.screen, 0, `${name} must not create a screen`);
    assert.equal(s.created.driver, 0, `${name} must not create a driver`);
    assert.deepEqual(s.desk.calls.driver, [], name);
  }
});

// ───────────────────────── concurrency lock ─────────────────────────

test("only one desktop action batch runs at a time; a concurrent call is rejected", async () => {
  const desk = makeDesk();
  let releaseConfirm;
  let confirmStarted;
  const started = new Promise((resolve) => {
    confirmStarted = resolve;
  });
  const s = setup({
    desk,
    confirm: () => {
      confirmStarted();
      return new Promise((resolve) => {
        releaseConfirm = resolve;
      });
    },
  });
  const first = s.call("desktop_click", { x: 500, y: 500 });
  await started;

  const second = await s.call("desktop_move", { x: 10, y: 20 });
  assert.equal(second.isError, true);
  assert.equal(textOf(second), DESKTOP_PENDING_MESSAGE);
  const third = await s.call("desktop_screenshot", {});
  assert.equal(third.isError, true);
  assert.equal(textOf(third), DESKTOP_PENDING_MESSAGE);
  assert.equal(s.confirmCalls.length, 1);

  releaseConfirm(true);
  const done = await first;
  assert.equal(done.isError, undefined);
  assert.deepEqual(desk.calls.driver, [["move", 500, 500], ["click", 500, 500, "left", 1]]);
  assert.equal(desk.calls.screen.frame, 0, "rejected screenshot must not capture");

  // Lock is released afterwards.
  const after = await s.call("desktop_move", { x: 10, y: 20 });
  assert.equal(after.isError, undefined);
});

// ───────────────────────── screenshots ─────────────────────────

test("desktop_screenshot returns an image block plus the pixel size", async () => {
  const desk = makeDesk({ frame: DEFAULT_FRAME });
  const s = setup({ desk });
  const result = await s.call("desktop_screenshot", {});
  assert.equal(result.isError, undefined);
  const image = result.content.find((block) => block.type === "image");
  assert.ok(image, "must include an image content block");
  assert.equal(image.mimeType, "image/png");
  assert.equal(image.data, DEFAULT_FRAME.split(",")[1]);
  assert.match(textOf(result), /2×3 px/);
  assert.equal(desk.calls.screen.frame, 1);
  assert.equal(s.confirmCalls.length, 0, "screenshots are read-only and need no confirmation");
});

test("desktop_screenshot reports JPEG dimensions from the image header", async () => {
  // Minimal JPEG with an APP0 segment and SOF0 (height 480, width 640).
  const bytes = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80,
    0x03, 0x01, 0x22, 0x00, 0xff, 0xd9,
  ]);
  const frame = `data:image/jpeg;base64,${bytes.toString("base64")}`;
  const desk = makeDesk({ frame });
  const s = setup({ desk });
  const result = await s.call("desktop_screenshot", {});
  assert.equal(result.isError, undefined);
  const image = result.content.find((block) => block.type === "image");
  assert.equal(image.mimeType, "image/jpeg");
  assert.match(textOf(result), /640×480 px/);
});

test("desktop_screenshot crop passes the normalized region and reports its size", async () => {
  const desk = makeDesk({ crop: pngDataUrl(120, 80) });
  const s = setup({ desk });
  const result = await s.call("desktop_screenshot", { region: { x: 100, y: 200, w: 500, h: 400 } });
  assert.equal(result.isError, undefined);
  assert.deepEqual(desk.calls.screen.crop, [{ x: 100, y: 200, w: 500, h: 400 }]);
  assert.equal(desk.calls.screen.frame, 0);
  const image = result.content.find((block) => block.type === "image");
  assert.ok(image);
  assert.match(textOf(result), /120×80 px/);
  assert.match(textOf(result), /region/);
});

test("desktop_screenshot rejects invalid regions before creating a screen", async () => {
  const bad = [
    { x: -1, y: 0, w: 100, h: 100 },
    { x: 0, y: 0, w: 0, h: 100 },
    { x: 0, y: 0, w: 100, h: -5 },
    { x: 900, y: 0, w: 200, h: 100 },
    { x: 0, y: 0, w: 100, h: 100, extra: 1 },
    { x: "0", y: 0, w: 100, h: 100 },
    "region",
  ];
  for (const region of bad) {
    const s = setup();
    const result = await s.call("desktop_screenshot", { region });
    assert.equal(result.isError, true, JSON.stringify(region));
    assert.match(textOf(result), /Invalid region|Unknown region field/);
    assert.equal(s.created.screen, 0);
  }
});

test("desktop_screenshot works without a confirmation UI but is still gated by enabled", async () => {
  const desk = makeDesk();
  const s = setup({ desk, ctx: { hasUI: false } });
  const ok = await s.call("desktop_screenshot", {});
  assert.equal(ok.isError, undefined);
  const disabled = setup({ settings: { enabled: false, approvalMode: "sensitive" } });
  const blocked = await disabled.call("desktop_screenshot", {});
  assert.equal(blocked.isError, true);
  assert.equal(textOf(blocked), DESKTOP_DISABLED_MESSAGE);
});

test("screenshot frame errors are reported without leaking image data", async () => {
  const desk = makeDesk({ frame: () => "not-a-data-url" });
  const s = setup({ desk });
  const result = await s.call("desktop_screenshot", {});
  assert.equal(result.isError, true);
  assert.match(textOf(result), /invalid image data/i);
  assert.doesNotMatch(textOf(result), /not-a-data-url/);
});

// ───────────────────────── safety & concurrency regressions ─────────────────────────

test("sensitive mode: safe keys do not call ready() and succeed when focus stays on target", async () => {
  const desk = makeDesk({ focusSequence: ["target"] });
  const s = setup({ desk });
  const result = await s.call("desktop_key", { keys: "escape" });
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(s.confirmCalls.length, 0);
  assert.deepEqual(desk.calls.driver, [["press", "escape"]]);
});

test("two extension instances share the default process-wide lock", async () => {
  let releaseConfirm;
  const confirmPromise = new Promise((resolve) => {
    releaseConfirm = resolve;
  });
  const desk1 = makeDesk();
  const desk2 = makeDesk();
  const tools1 = new Map();
  const tools2 = new Map();
  createDesktopControlExtension({
    readSettings: () => ({ enabled: true, approvalMode: "sensitive" }),
    createScreen: () => desk1.screen,
    createInputDriver: () => desk1.driver,
    platform: "darwin",
  })({ registerTool: (tool) => tools1.set(tool.name, tool) });
  createDesktopControlExtension({
    readSettings: () => ({ enabled: true, approvalMode: "sensitive" }),
    createScreen: () => desk2.screen,
    createInputDriver: () => desk2.driver,
    platform: "darwin",
  })({ registerTool: (tool) => tools2.set(tool.name, tool) });

  const first = tools1.get("desktop_click").execute(
    "c1",
    { x: 100, y: 100 },
    undefined,
    undefined,
    { hasUI: true, ui: { confirm: () => confirmPromise } },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));

  const second = await tools2.get("desktop_move").execute(
    "c2",
    { x: 200, y: 200 },
    undefined,
    undefined,
    { hasUI: true, ui: { confirm: async () => true } },
  );
  assert.equal(second.isError, true);
  assert.equal(textOf(second), DESKTOP_PENDING_MESSAGE);
  assert.deepEqual(desk2.calls.driver, []);

  releaseConfirm(false);
  const done = await first;
  assert.equal(done.isError, true);
});

test("disabling desktop control while approval is pending aborts before execution", async () => {
  const settings = { enabled: true, approvalMode: "sensitive" };
  const desk = makeDesk();
  const s = setup({
    settings,
    desk,
    confirm: async () => {
      settings.enabled = false;
      return true;
    },
  });
  const result = await s.call("desktop_click", { x: 100, y: 100 });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_DISABLED_MESSAGE);
  assert.deepEqual(desk.calls.driver, []);
  assert.equal(s.created.driver, 0);
});

test("approval timeout does not trigger an unhandled rejection when confirm rejects later", async () => {
  let rejectLate;
  const desk = makeDesk();
  const s = setup({
    desk,
    confirm: () => new Promise((_, reject) => {
      rejectLate = reject;
    }),
    extensionOptions: { confirmTimeoutMs: 15 },
  });
  const result = await s.call("desktop_click", { x: 10, y: 20 });
  assert.equal(result.isError, true);
  assert.equal(textOf(result), DESKTOP_APPROVAL_TIMEOUT_MESSAGE);
  rejectLate(Error("late dialog rejection"));
  await new Promise((resolve) => setTimeout(resolve, 10));
});
