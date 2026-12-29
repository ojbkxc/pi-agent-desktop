import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSmokeFixture, removeSmokeRoot } from "./independent-native-smoke.mjs";

const token = "a".repeat(64);
const instance = "b".repeat(64);
const validReceipt = {
  valid: { status: "valid" },
  invalid: { status: "invalid", code: "invalid-projection" },
  autostartDenied: true,
};

async function start(t, overrides = {}) {
  const fixture = createSmokeFixture({ token, instance, ...overrides });
  await new Promise((resolve, reject) => {
    fixture.server.once("error", reject);
    fixture.server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    fixture.server.closeAllConnections();
    await new Promise((done) => fixture.server.close(done));
  });
  return { ...fixture, base: `http://127.0.0.1:${fixture.server.address().port}` };
}

test("native smoke fixture denies navigation before identity and supplies two mismatches before valid receipt", async (t) => {
  const { base, state } = await start(t);
  const first = await fetch(`${base}/api/desktop/identity`);
  assert.equal(first.status, 204);
  assert.notEqual(first.headers.get("x-pi-desktop-instance"), instance);
  const second = await fetch(`${base}/api/desktop/identity`);
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("x-pi-desktop-instance"), null);
  assert.match(await second.text(), /x-pi-desktop-instance/);
  assert.equal((await fetch(base)).status, 503);
  assert.equal(state.badNavigation, true);
  assert.equal(state.pageLoaded, false);
  const third = await fetch(`${base}/api/desktop/identity`);
  assert.equal(third.status, 204);
  assert.equal(third.headers.get("x-pi-desktop-instance"), instance);
  assert.equal(state.confirmed, true);
});

test("native smoke fixture requires expected token and exact IPC receipts; doesn't confuse page load with success", async (t) => {
  const { base, state } = await start(t);
  const submit = (body, value = token) => fetch(`${base}/smoke-result`, {
    method: "POST", headers: { "x-pi-desktop-token": value, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  for (let i = 0; i < 3; i++) await fetch(`${base}/api/desktop/identity`);
  assert.equal((await submit(validReceipt)).status, 403, "cannot report before WebView navigates");
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(state.receipt, false);
  const script = await (await fetch(`${base}/smoke.js`)).text();
  assert.match(script, /window\.__TAURI_INTERNALS__\.invoke/);
  assert.match(script, /validate_independent_team_projection/);
  assert.match(script, /quit_app/);
  assert.doesNotMatch(script, new RegExp(token));
  assert.equal((await submit(validReceipt, "wrong")).status, 403);
  assert.equal((await submit({ valid: { status: "valid" } })).status, 400);
  assert.equal((await submit({ ...validReceipt, autostartDenied: false })).status, 400);
  assert.equal(state.receipt, false);
  assert.equal((await submit(validReceipt)).status, 204);
  assert.equal(state.receipt, true);
  assert.equal((await submit(validReceipt)).status, 403);
});

test("native smoke fixture refuses even valid IPC results when native lock evidence fails", async (t) => {
  const { base, state } = await start(t, { verifyNativeLock: async () => { throw new Error("missing lock"); } });
  for (let i = 0; i < 3; i++) await fetch(`${base}/api/desktop/identity`);
  await fetch(base);
  const result = await fetch(`${base}/smoke-result`, {
    method: "POST", headers: { "x-pi-desktop-token": token, "content-type": "application/json" },
    body: JSON.stringify(validReceipt),
  });
  assert.equal(result.status, 400);
  assert.equal(state.receipt, false);
});

test("native smoke cleanup retries only its own temporary tree, and never hides unrecoverable errors", async () => {
  const calls = [];
  const temporary = join(tmpdir(), "pi-independent-native-smoke-fixture");
  await removeSmokeRoot(temporary, async (root, options) => calls.push({ root, options }));
  assert.deepEqual(calls, [{ root: temporary, options: {
    recursive: true, force: true, maxRetries: 10, retryDelay: 150,
  } }]);
  await assert.rejects(removeSmokeRoot("/home/user", async () => assert.fail("unsafe cleanup")), /non-smoke directory/);
  await assert.rejects(removeSmokeRoot(temporary, async () => {
    throw Object.assign(new Error("permission denied"), { code: "EACCES" });
  }), { code: "EACCES" });
});
