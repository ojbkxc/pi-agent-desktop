import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { bindTarget, patch, keyboard, pointer } = await jiti.import("./target.ts");

const unitBounds = { x: 0, y: 0, width: 1000, height: 1000 };

function screenDesk({
  bounds = unitBounds,
  cursor = { x: 0, y: 0 },
  focus = "editor",
  patchValue = "button",
} = {}) {
  const state = {
    bounds,
    cursor,
    focus,
    patchValue,
    patchFn: null,
    crops: [],
    boundsCalls: 0,
  };
  const screen = {
    bounds: async () => {
      state.boundsCalls++;
      return state.bounds;
    },
    cursor: async () => state.cursor,
    focus: async () => state.focus,
    crop: async (region) => {
      state.crops.push(region);
      return state.patchFn ? state.patchFn(region) : state.patchValue;
    },
  };
  return { state, screen };
}

test("patch computes the normalized region compared around a click", () => {
  assert.deepEqual(patch({ x: 500, y: 500 }, unitBounds), {
    x: 380,
    y: 446,
    w: 240,
    h: 108,
  });
  assert.deepEqual(patch({ x: 0, y: 0 }, unitBounds), { x: 0, y: 0, w: 240, h: 108 });
  assert.deepEqual(patch({ x: 1000, y: 1000 }, unitBounds), {
    x: 760,
    y: 892,
    w: 240,
    h: 108,
  });
  // Tiny bounds cap the patch at the whole display.
  assert.deepEqual(patch({ x: 500, y: 500 }, { x: 0, y: 0, width: 100, height: 50 }), {
    x: 0,
    y: 0,
    w: 1000,
    h: 1000,
  });
});

test("pointer and keyboard classify steps", () => {
  for (const action of ["click", "double_click", "right_click", "scroll"])
    assert.equal(pointer(action), true, action);
  for (const action of ["move", "type", "press", "wait"])
    assert.equal(pointer(action), false, action);
  for (const action of ["type", "press"]) assert.equal(keyboard(action), true, action);
  for (const action of ["click", "move", "scroll"]) assert.equal(keyboard(action), false, action);
});

test("a positionless click after a move binds to the move target and captures only pointer steps", async () => {
  const { state, screen } = screenDesk();
  const steps = [
    { action: "move", x: 500, y: 500 },
    { action: "click" },
  ];
  const bound = await bindTarget(steps, screen);
  assert.deepEqual(bound.steps, [
    { action: "move", x: 500, y: 500 },
    { action: "click", x: 500, y: 500 },
  ]);
  assert.equal(bound.steps[0], steps[0]);
  assert.equal(bound.bounds, unitBounds);
  assert.deepEqual(state.crops, [patch({ x: 500, y: 500 }, unitBounds)]);
});

test("a positionless click without a prior move uses the pre-batch cursor", async () => {
  const bounds = { x: 100, y: 50, width: 1280, height: 800 };
  const { screen } = screenDesk({ bounds, cursor: { x: 740, y: 450 } });
  const bound = await bindTarget([{ action: "click" }], screen);
  assert.deepEqual(bound.steps[0], { action: "click", x: 500, y: 500 });
});

test("a pointer outside the primary display is rejected", async () => {
  const bounds = { x: 100, y: 50, width: 1280, height: 800 };
  for (const cursor of [
    { x: 99, y: 450 },
    { x: 100 + 1280, y: 450 },
    { x: 740, y: 49 },
    { x: 740, y: 50 + 800 },
  ]) {
    const { screen } = screenDesk({ bounds, cursor });
    await assert.rejects(
      bindTarget([{ action: "click" }], screen),
      /Pointer outside the primary display/,
      JSON.stringify(cursor),
    );
  }
});

test("review false leaves unpositioned steps alone and never needs crop or focus", async () => {
  const { state, screen } = screenDesk();
  delete screen.crop;
  delete screen.focus;
  const steps = [{ action: "click" }, { action: "scroll", dy: 100 }];
  const bound = await bindTarget(steps, screen, { review: false });
  assert.equal(bound.steps[0], steps[0]);
  assert.equal(bound.steps[0].x, undefined);
  assert.equal(bound.steps[1], steps[1]);
  assert.deepEqual(state.crops, []);
  await bound.verify(bound.steps[0], "click");
});

test("keyboard steps bind to the focused window and fail closed without one", async () => {
  const { state, screen } = screenDesk({ focus: "editor" });
  const steps = [{ action: "type", text: "hi" }];
  const bound = await bindTarget(steps, screen);
  assert.equal(bound.steps[0], steps[0]);
  await bound.verify(bound.steps[0], "type");
  state.focus = "other";
  await assert.rejects(bound.verify(bound.steps[0], "type"), /The target changed/);
  state.focus = null;
  await assert.rejects(bound.verify(bound.steps[0], "type"), /The target changed/);

  for (const focus of [null, undefined]) {
    const desk = screenDesk();
    desk.screen.focus = async () => focus;
    await assert.rejects(
      bindTarget([{ action: "type", text: "hi" }], desk.screen),
      /Can’t check which window has focus/,
    );
  }
  const missing = screenDesk();
  delete missing.screen.focus;
  await assert.rejects(
    bindTarget([{ action: "press", text: "enter" }], missing.screen),
    /Can’t check which window has focus/,
  );
  const throwing = screenDesk();
  throwing.screen.focus = async () => {
    throw Error("No active window");
  };
  await assert.rejects(
    bindTarget([{ action: "type", text: "hi" }], throwing.screen),
    /Can’t check which window has focus/,
  );
});

test("pointer steps are bound to their region unless they are moves", async () => {
  const { state, screen } = screenDesk();
  const steps = [{ action: "move", x: 500, y: 500 }];
  const bound = await bindTarget(steps, screen);
  assert.deepEqual(state.crops, []);
  state.bounds = { ...unitBounds };
  await bound.verify(bound.steps[0], "move");
});

test("a changed region stops a click before any input", async () => {
  const { state, screen } = screenDesk();
  const bound = await bindTarget([{ action: "click", x: 500, y: 500 }], screen);
  await bound.verify(bound.steps[0], "click");
  state.patchValue = "terminal";
  await assert.rejects(bound.verify(bound.steps[0], "click"), {
    message: "Paused · The target changed. Ask again.",
  });
});

test("a display change before or after binding stops the batch", async () => {
  const { state, screen } = screenDesk();
  const steps = [{ action: "type", text: "hi" }];
  const bound = await bindTarget(steps, screen);
  state.bounds = { x: 0, y: 0, width: 800, height: 600 };
  await assert.rejects(bound.verify(bound.steps[0], "type"), /The target changed/);
});

test("a changed region after a click names the step that needs new approval", async () => {
  const { state, screen } = screenDesk();
  const aRegion = patch({ x: 100, y: 100 }, unitBounds);
  const bRegion = patch({ x: 500, y: 500 }, unitBounds);
  let aValue = "button";
  let bValue = "button";
  state.patchFn = (region) => (region.x === bRegion.x ? bValue : aValue);
  const steps = [
    { action: "click", x: 100, y: 100 },
    { action: "click", x: 500, y: 500 },
  ];
  const bound = await bindTarget(steps, screen);
  const [a, b] = bound.steps;
  assert.deepEqual(state.crops.slice(0, 2), [aRegion, bRegion]);

  await bound.verify(a, "move");
  await bound.verify(a, "click");
  bValue = "terminal";
  // Moving onto b does not mark it started; the click check sees the change.
  await bound.verify(b, "move");
  await assert.rejects(bound.verify(b, "click"), (error) => {
    assert.match(error.message, /target changed after a click/);
    assert.equal(error.retarget, b);
    return true;
  });
  // A already started: a later mismatch is not retargetable.
  aValue = "terminal";
  await assert.rejects(bound.verify(a, "click"), {
    message: "Paused · The target changed. Ask again.",
  });

  // Once b has started, changing it is a plain mismatch too.
  const fresh = screenDesk();
  const freshBound = await bindTarget(
    [
      { action: "click", x: 100, y: 100 },
      { action: "click", x: 500, y: 500 },
    ],
    fresh.screen,
  );
  const [freshA, freshB] = freshBound.steps;
  await freshBound.verify(freshA, "click");
  await freshBound.verify(freshB, "move");
  await freshBound.verify(freshB, "click");
  fresh.state.patchValue = "terminal";
  await assert.rejects(freshBound.verify(freshB, "click"), {
    message: "Paused · The target changed. Ask again.",
  });
});

test("a step before the first click is never retargetable", async () => {
  const { state, screen } = screenDesk();
  const bound = await bindTarget([{ action: "click", x: 500, y: 500 }], screen);
  state.patchValue = "terminal";
  await assert.rejects(bound.verify(bound.steps[0], "click"), (error) => {
    assert.equal(error.retarget, undefined);
    assert.match(error.message, /The target changed/);
    return true;
  });
});

test("approval-bound batches need a screen driver that can crop", async () => {
  const { screen } = screenDesk();
  delete screen.crop;
  await assert.rejects(
    bindTarget([{ action: "click", x: 500, y: 500 }], screen),
    /cannot capture target regions/,
  );
  // Without pointer steps, crop is not needed.
  await assert.doesNotReject(
    bindTarget([{ action: "type", text: "hi" }], screen),
  );
});

test("ready waits until focus and covered regions are restored", async () => {
  const { state, screen } = screenDesk({ focus: "editor" });
  let now = 0;
  let polls = 0;
  const bound = await bindTarget([{ action: "type", text: "hi" }], screen, {
    now: () => now,
    delay: async (ms) => {
      now += ms;
      if (++polls === 3) state.focus = "editor";
    },
  });
  // While the prompt is answered the terminal takes focus.
  state.focus = "terminal";
  let waits = 0;
  await bound.ready({
    patience: 1000,
    interval: 100,
    onWait: () => waits++,
  });
  assert.equal(polls, 3);
  assert.equal(waits, 1);
  assert.equal(now, 300);
});

test("ready waits until a covered click region is visible again", async () => {
  const { state, screen } = screenDesk();
  let now = 0;
  let polls = 0;
  const bound = await bindTarget([{ action: "click", x: 500, y: 500 }], screen, {
    now: () => now,
    delay: async (ms) => {
      now += ms;
      if (++polls === 2) state.patchValue = "button";
    },
  });
  state.patchValue = "terminal";
  let waits = 0;
  await bound.ready({
    patience: 1000,
    interval: 150,
    onWait: () => waits++,
  });
  assert.equal(polls, 2);
  assert.equal(waits, 1);
  assert.equal(now, 300);
});

test("ready refuses typing into the terminal that answered, or when focus can't be read", async () => {
  const same = screenDesk({ focus: "editor" });
  const boundSame = await bindTarget([{ action: "type", text: "hi" }], same.screen);
  // Focus stays on the window that was bound (the CLI's own window).
  await assert.rejects(
    boundSame.ready({ patience: 50, interval: 10 }),
    /would type into the terminal running the agent. Nothing was sent/,
  );

  const missing = screenDesk({ focus: "editor" });
  const boundMissing = await bindTarget([{ action: "type", text: "hi" }], missing.screen);
  missing.state.focus = null;
  await assert.rejects(
    boundMissing.ready({ patience: 50, interval: 10 }),
    /Can’t check which window answered the prompt. Nothing was sent/,
  );
});

test("ready gives up after patience and reports the target changed", async () => {
  const { state, screen } = screenDesk({ focus: "editor" });
  let now = 0;
  let waits = 0;
  const bound = await bindTarget([{ action: "type", text: "hi" }], screen, {
    now: () => now,
    delay: async (ms) => {
      now += ms;
    },
  });
  state.focus = "terminal";
  await assert.rejects(
    bound.ready({ patience: 200, interval: 100, onWait: () => waits++ }),
    { message: "Paused · The target changed. Ask again." },
  );
  assert.equal(waits, 1);
  assert.equal(now, 200);
});

test("ready stops when the display changes or the batch is cancelled", async () => {
  const desk = screenDesk();
  const bound = await bindTarget([{ action: "click", x: 500, y: 500 }], desk.screen, {
    now: () => 0,
    delay: async () => {},
  });
  desk.state.bounds = { x: 0, y: 0, width: 800, height: 600 };
  await assert.rejects(bound.ready({ patience: 100, interval: 10 }), /The target changed/);

  const controller = new AbortController();
  const cancelledDesk = screenDesk();
  const cancelledBound = await bindTarget(
    [{ action: "click", x: 500, y: 500 }],
    cancelledDesk.screen,
    { signal: controller.signal },
  );
  controller.abort();
  await assert.rejects(cancelledBound.ready({ patience: 100, interval: 10 }), /Cancelled/);
  await assert.rejects(
    cancelledBound.verify(cancelledBound.steps[0], "click"),
    /Cancelled/,
  );
});

test("cancelling during binding stops before any further capture", async () => {
  const controller = new AbortController();
  const { state, screen } = screenDesk();
  const originalBounds = screen.bounds;
  screen.bounds = async () => {
    const value = await originalBounds();
    controller.abort();
    return value;
  };
  await assert.rejects(
    bindTarget(
      [{ action: "type", text: "hi" }],
      screen,
      { signal: controller.signal },
    ),
    /Cancelled/,
  );
  assert.equal(state.crops.length, 0);

  controller.abort();
  await assert.rejects(
    bindTarget([{ action: "type", text: "hi" }], screen, { signal: controller.signal }),
    /Cancelled/,
  );
});
