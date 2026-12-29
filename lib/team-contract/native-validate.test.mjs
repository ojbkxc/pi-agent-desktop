import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  NATIVE_PROJECTION_MAX_BYTES,
  validateNativeProjection,
  validateNativeProjectionWithContext,
} = await jiti.import("./native-validate.ts");

const origin = "http://127.0.0.1:30142";
const allowed = (invoke) => ({ desktop: true, origin, invoke });

test("SSR/browser/stable/foreign origins never invoke the independent validation command", async () => {
  assert.deepEqual(await validateNativeProjection("{}"), { status: "unsupported" });
  let calls = 0;
  for (const context of [
    { desktop: false, origin },
    { desktop: true, origin: "http://127.0.0.1:30141" },
    { desktop: true, origin: "http://127.0.0.1:38471" },
    { desktop: true, origin: "https://example.com" },
  ]) {
    assert.deepEqual(await validateNativeProjectionWithContext("{}", {
      ...context, invoke: async () => { calls++; return { status: "valid" }; },
    }), { status: "unsupported" });
  }
  assert.equal(calls, 0);
});

test("authorized bridge sends one exact serialized value; never fabricates success on native errors or malformed receipts", async () => {
  const serialized = '{"schemaVersion":1,"teamId":"test","incarnationId":null,"revision":null,"workers":[]}';
  const calls = [];
  assert.deepEqual(await validateNativeProjectionWithContext(serialized, allowed(async (...args) => {
    calls.push(args);
    return { status: "valid" };
  })), { status: "valid" });
  assert.deepEqual(calls, [["validate_independent_team_projection", { serialized }]]);
  for (const nativeReply of [
    null, true, {}, {status: "valid", extra: true}, {status: "invalid", code: "some-other-error"},
    {status: "invalid"}, {status: "unavailable"}, {status: "unsupported", valid: true},
  ]) {
    assert.deepEqual(await validateNativeProjectionWithContext(serialized, allowed(async () => nativeReply)),
      {status: "unavailable"});
  }
  assert.deepEqual(await validateNativeProjectionWithContext(serialized, allowed(async () => {
    throw new Error("not authorized");
  })), {status: "unavailable"});
  for (const result of [{status: "invalid", code: "invalid-projection"}, {status: "invalid", code: "input-too-large"}, {status: "unsupported"}]) {
    assert.deepEqual(await validateNativeProjectionWithContext(serialized, allowed(async () => result)), result);
  }
});

test("UTF-8 bound rejects oversized projection before IPC", async () => {
  let calls = 0;
  const context = allowed(async () => { calls++; return { status: "valid" }; });
  for (const input of ["x".repeat(NATIVE_PROJECTION_MAX_BYTES + 1), "中".repeat(Math.floor(NATIVE_PROJECTION_MAX_BYTES / 3) + 1)]) {
    assert.deepEqual(await validateNativeProjectionWithContext(input, context),
      { status: "invalid", code: "input-too-large" });
  }
  assert.equal(calls, 0);
  assert.deepEqual(await validateNativeProjectionWithContext("x".repeat(NATIVE_PROJECTION_MAX_BYTES), context),
    { status: "valid" });
  assert.equal(calls, 1);
});

test("only the independent configuration grants the narrow native validation permission", () => {
  const file = (path) => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
  const stable = JSON.parse(file("src-tauri/tauri.conf.json"));
  const independent = JSON.parse(file("src-tauri/tauri.independent.dev.conf.json"));
  const cap = JSON.parse(file("src-tauri/capabilities/independent-team-validation.json"));
  assert.ok(!stable.app.security.capabilities.includes(cap.identifier));
  assert.ok(independent.app.security.capabilities.includes(cap.identifier));
  assert.deepEqual(cap.windows, ["main"]);
  assert.deepEqual(cap.remote.urls, ["http://127.0.0.1:30142/*"]);
  assert.deepEqual(cap.permissions, ["allow-validate-independent-team-projection"]);
  assert.match(file("src-tauri/permissions/independent-team-validation.toml"), /commands\.allow = \["validate_independent_team_projection"\]/);
  assert.match(file("src-tauri/src/lib.rs"), /let authorized = INDEPENDENT_DEV[\s\S]{0,450}url\.port\(\) == Some\(30142\)/);
});
