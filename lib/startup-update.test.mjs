import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { runStartupUpdateAttempt } = await jiti.import("./startup-update.ts");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function recorder() {
  const states = [];
  let ready = 0;
  return {
    states,
    get readyCount() {
      return ready;
    },
    onState: (state) => states.push(state),
    onReady: () => {
      ready += 1;
    },
  };
}

test("a failed check lets the app start instead of locking it behind the gate", async () => {
  const rec = recorder();
  runStartupUpdateAttempt({
    install: () => Promise.reject(new Error("network unreachable")),
    onState: rec.onState,
    onReady: rec.onReady,
  });
  await tick();
  assert.equal(rec.readyCount, 1);
  assert.deepEqual(rec.states, [{ phase: "checking" }]);
});

test("a synchronous throw while checking also lets the app start", () => {
  const rec = recorder();
  runStartupUpdateAttempt({
    install: () => {
      throw new Error("updater unavailable");
    },
    onState: rec.onState,
    onReady: rec.onReady,
  });
  assert.equal(rec.readyCount, 1);
  assert.deepEqual(rec.states, [{ phase: "checking" }]);
});

test("no update lets the app start after the checking state", async () => {
  const rec = recorder();
  runStartupUpdateAttempt({
    install: (onProgress) => {
      onProgress({ phase: "checking" });
      return Promise.resolve({ installed: false });
    },
    onState: rec.onState,
    onReady: rec.onReady,
  });
  await tick();
  assert.equal(rec.readyCount, 1);
  assert.deepEqual(rec.states.map((state) => state.phase), ["checking", "checking"]);
});

test("a download failure after an update was found stays blocking with an error state", async () => {
  const rec = recorder();
  runStartupUpdateAttempt({
    install: (onProgress) => {
      onProgress({ phase: "checking" });
      onProgress({
        phase: "downloading",
        downloadedBytes: 0,
        targetVersion: "0.9.5",
        currentVersion: "0.9.4",
        notes: "fixes",
      });
      return Promise.reject(new Error("download interrupted"));
    },
    onState: rec.onState,
    onReady: rec.onReady,
  });
  await tick();
  assert.equal(rec.readyCount, 0);
  const last = rec.states.at(-1);
  assert.equal(last.phase, "error");
  assert.equal(last.message, "download interrupted");
  assert.equal(last.progress.targetVersion, "0.9.5");
  assert.equal(last.progress.notes, "fixes");
});

test("installing a found update keeps blocking instead of releasing the old build", async () => {
  const rec = recorder();
  runStartupUpdateAttempt({
    install: (onProgress) => {
      onProgress({ phase: "downloading", downloadedBytes: 10, targetVersion: "0.9.5" });
      return Promise.resolve({ installed: true, targetVersion: "0.9.5" });
    },
    onState: rec.onState,
    onReady: rec.onReady,
  });
  await tick();
  assert.equal(rec.readyCount, 0);
  const last = rec.states.at(-1);
  assert.equal(last.phase, "updating");
  assert.equal(last.progress.phase, "installing");
  assert.equal(last.progress.targetVersion, "0.9.5");
});

test("a stale attempt is ignored after a retry or unmount", async () => {
  const rec = recorder();
  let current = true;
  let reject;
  runStartupUpdateAttempt({
    install: (onProgress) => {
      onProgress({ phase: "downloading", targetVersion: "0.9.5" });
      return new Promise((_, rej) => {
        reject = rej;
      });
    },
    onState: rec.onState,
    onReady: rec.onReady,
    isCurrent: () => current,
  });
  const countBefore = rec.states.length;
  current = false;
  reject(new Error("late"));
  await tick();
  assert.equal(rec.readyCount, 0);
  assert.equal(rec.states.length, countBefore);
});
