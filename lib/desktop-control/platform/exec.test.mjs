import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { createExec, buildChildEnvironment, mapExecError } = await jiti.import("./index.ts");

function writableRecorder() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });
  stream.chunks = chunks;
  return stream;
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = writableRecorder();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

function fakeSpawn(handler) {
  const calls = [];
  const spawn = (file, args, options) => {
    const child = fakeChild();
    calls.push({ file, args, options, child });
    queueMicrotask(() => handler(child, file, args, options));
    return child;
  };
  return { calls, spawn };
}

test("buildChildEnvironment strips host runtime secrets but keeps session variables", () => {
  const cleaned = buildChildEnvironment(
    {
      PATH: "/usr/bin",
      HOME: "/home/me",
      DISPLAY: ":1",
      WAYLAND_DISPLAY: "wayland-1",
      PI_WEB_PASSWORD: "web-password-secret",
      PI_DESKTOP_API_TOKEN: "desktop-token-secret",
      PI_DESKTOP_INSTANCE_ID: "instance-id",
      __NEXT_PRIVATE_STANDALONE_CONFIG: "{}",
      NEXT_PUBLIC_HINT: "1",
      PORT: "30141",
      NODE_ENV: "production",
      HOSTNAME: "host",
      PI_WEB_PARENT_PID: "123",
    },
    "linux",
  );
  for (const key of [
    "PI_WEB_PASSWORD",
    "PI_DESKTOP_API_TOKEN",
    "PI_DESKTOP_INSTANCE_ID",
    "__NEXT_PRIVATE_STANDALONE_CONFIG",
    "NEXT_PUBLIC_HINT",
    "PORT",
    "NODE_ENV",
    "HOSTNAME",
    "PI_WEB_PARENT_PID",
  ]) {
    assert.equal(key in cleaned, false, `${key} must be stripped`);
  }
  assert.equal(cleaned.PATH, "/usr/bin");
  assert.equal(cleaned.HOME, "/home/me");
  assert.equal(cleaned.DISPLAY, ":1");
  assert.equal(cleaned.WAYLAND_DISPLAY, "wayland-1");
});

test("buildChildEnvironment honors POSIX case-sensitivity, win32 folds case", () => {
  const posix = buildChildEnvironment({ pi_web_password: "pw", next_x: "1" }, "linux");
  assert.equal(posix.pi_web_password, "pw");
  assert.equal(posix.next_x, "1");
  const win = buildChildEnvironment({ pi_web_password: "pw", next_x: "1", Port: "1" }, "win32");
  assert.deepEqual(win, {});
});

test("createExec spawns with an argv array, no shell, and the sanitized environment", async () => {
  const { calls, spawn } = fakeSpawn((child) => {
    child.stdout.write(Buffer.from("ok"));
    child.emit("close", 0, null);
  });
  const exec = createExec({
    platform: "linux",
    env: {
      PATH: "/usr/bin",
      DISPLAY: ":1",
      PI_WEB_PASSWORD: "pw-secret",
      PI_DESKTOP_API_TOKEN: "tok-secret",
      NEXT_PUBLIC_X: "1",
    },
    spawn,
  });
  const output = await exec("xdotool", ["key", "--clearmodifiers", "ctrl+c"]);
  assert.equal(output.toString(), "ok");
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.file, "xdotool");
  assert.deepEqual(call.args, ["key", "--clearmodifiers", "ctrl+c"]);
  assert.notEqual(call.options.shell, true);
  assert.equal(call.options.shell, undefined);
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.env.PATH, "/usr/bin");
  assert.equal(call.options.env.DISPLAY, ":1");
  assert.equal("PI_WEB_PASSWORD" in call.options.env, false);
  assert.equal("PI_DESKTOP_API_TOKEN" in call.options.env, false);
  assert.equal("NEXT_PUBLIC_X" in call.options.env, false);
});

test("createExec forwards stdin and resolves concatenated stdout", async () => {
  const { calls, spawn } = fakeSpawn((child) => {
    child.stdout.write(Buffer.from("hello "));
    child.stdout.write("world");
    child.emit("close", 0, null);
  });
  const exec = createExec({ spawn, env: {} });
  assert.equal((await exec("wtype", ["-"], "typed text")).toString(), "hello world");
  assert.equal(Buffer.concat(calls[0].child.stdin.chunks).toString(), "typed text");
});

test("createExec maps missing helpers without leaking stderr or environment", async () => {
  const missing = fakeSpawn((child) => {
    const error = Object.assign(new Error("spawn xdotool ENOENT"), { code: "ENOENT" });
    child.emit("error", error);
  });
  const exec = createExec({ spawn: missing.spawn, env: { PI_WEB_PASSWORD: "pw-secret" } });
  await assert.rejects(exec("xdotool", ["getdisplaygeometry"]), (error) => {
    assert.match(error.message, /Install xdotool to use this command\./);
    assert.equal(error.message.includes("pw-secret"), false);
    return true;
  });

  const failing = fakeSpawn((child) => {
    child.stderr.write("PI_WEB_PASSWORD=pw-secret DISPLAY=:1");
    child.emit("close", 1, null);
  });
  const exec2 = createExec({ spawn: failing.spawn, env: { PI_WEB_PASSWORD: "pw-secret" } });
  await assert.rejects(exec2("ffmpeg", ["-version"]), (error) => {
    assert.match(error.message, /ffmpeg failed\. Check your desktop session and permissions\./);
    assert.equal(error.message.includes("pw-secret"), false);
    assert.equal(error.message.includes("DISPLAY"), false);
    assert.equal(error.message.includes("ffmpeg -version"), false);
    return true;
  });
  assert.deepEqual(mapExecError("x", { code: "ENOENT" }).message, "Install x to use this command.");
});

test("createExec waits for the helper to close after an abort, then reports Cancelled", async () => {
  let childRef;
  const spawn = () => {
    const child = fakeChild();
    child.kill = () => {
      child.killed = true;
      setTimeout(() => child.emit("close", null, "SIGTERM"), 5);
    };
    childRef = child;
    return child;
  };
  const exec = createExec({ spawn, env: {} });
  const controller = new AbortController();
  const pending = exec("xdotool", ["key", "Return"], undefined, controller.signal);
  setImmediate(() => controller.abort());
  await assert.rejects(pending, /Cancelled/);
  assert.equal(childRef.killed, true);

  // An already-aborted signal never spawns a helper.
  let spawned = 0;
  const exec2 = createExec({
    spawn: () => {
      spawned += 1;
      return fakeChild();
    },
    env: {},
  });
  await assert.rejects(exec2("xdotool", ["key", "Return"], undefined, AbortSignal.abort()), /Cancelled/);
  assert.equal(spawned, 0);
});

test("createExec rejects when output exceeds maxBuffer and kills the child", async () => {
  let childRef;
  const spawn = () => {
    const child = fakeChild();
    child.kill = () => {
      child.killed = true;
      child.emit("close", null, "SIGKILL");
    };
    queueMicrotask(() => child.stdout.write(Buffer.from("too much output")));
    childRef = child;
    return child;
  };
  const exec = createExec({ spawn, env: {}, maxBuffer: 4 });
  await assert.rejects(exec("ffmpeg", ["-"]), /ffmpeg failed\. Check your desktop session and permissions\./);
  assert.equal(childRef.killed, true);
});
