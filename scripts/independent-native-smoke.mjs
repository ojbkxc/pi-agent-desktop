/**
 * Linux native-development acceptance, deliberately not packaging.
 * CI compiles the actual independent overlay, then launches the real Tauri
 * WebView under Xvfb + D-Bus against a local fixture. No Next app, external
 * provider, real account, signing material or persistent user data is used.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readFile, readdir, rm, access } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  independentDataRoot, independentEnvironment, independentIdentifier,
  independentPort, prepareIndependentStorage,
} from "./independent-dev.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const projection = JSON.stringify({
  schemaVersion: 1, teamId: "native-smoke-fixture", incarnationId: null, revision: null, workers: [],
});
const queryFrame = {
  schemaVersion: 1, kind: "projection", requestId: "native-query",
  teamId: "native-probe-team", incarnationId: "native-probe-incarnation", minimumRevision: 2,
};
const expectedQuery = {
  schemaVersion: 1, requestId: "native-query", status: "ok",
  projection: {
    schemaVersion: 1, teamId: "native-probe-team", incarnationId: "native-probe-incarnation", revision: 2,
    workers: [{
      workerId: "native-probe-worker", taskId: "native-probe-task", assignmentId: "native-probe-assignment",
      attemptId: "native-probe-attempt", delivery: "pending", host: "unknown", activity: "unknown",
      resultId: null, acceptance: "unknown", reviewerId: null,
    }],
  },
};
// This independent fixture is also checked byte-for-semantic-byte against
// the real standalone Rust actor probe. It does not modify the old v1 wire.
const commandFixture = JSON.parse(readFileSync(new URL("../src-tauri/crates/team-store/tests/fixtures/native-command-probe-v1.json", import.meta.url), "utf8"));
const commandFrame = commandFixture.request;
export const expectedCommandReceipt = commandFixture.expected;
const pageScript = `
(async () => {
  // This is the same native invoke bridge used by @tauri-apps/api/core.
  const invoke = (command, args = {}) => window.__TAURI_INTERNALS__.invoke(command, args);
  const token = await invoke("get_desktop_api_token");
  const valid = await invoke("validate_independent_team_projection", { serialized: ${JSON.stringify(projection)} });
  const invalid = await invoke("validate_independent_team_projection", { serialized: "{}" });
  // The native smoke-only command executes the actual bounded reader over a
  // freshly committed synthetic Rust store. Preserve full correlated results.
  const frame = ${JSON.stringify(queryFrame)};
  const query = async (value) => invoke("query_independent_team_probe", { serialized: JSON.stringify(value) });
  const unwrap = (receipt) => ({ status: receipt.status, frame: JSON.parse(receipt.serialized) });
  const queryValid = unwrap(await query(frame));
  const queryFuture = unwrap(await query({ ...frame, requestId: "future-query", minimumRevision: 3 }));
  const queryPath = await query({ ...frame, path: "/arbitrary-not-allowed" });
  const queryScope = await query({ ...frame, incarnationId: "wrong-scope" });
  const queryOversize = await invoke("query_independent_team_probe", { serialized: "x".repeat(4097) });
  let autostartDenied = false;
  try { await invoke("plugin:autostart|is_enabled"); } catch { autostartDenied = true; }
  const commandFrame = ${JSON.stringify(commandFrame)};
  const command = (value) => invoke("command_independent_team_probe", { serialized: JSON.stringify(value) });
  const result = unwrap(await command(commandFrame));
  const pathDenied = await command({ ...commandFrame, path: "/not-a-fixture" });
  const scopeDenied = await command({ ...commandFrame, commands: [{ ...commandFrame.commands[0], incarnationId: "wrong" }, commandFrame.commands[1]] });
  const oversizeDenied = await invoke("command_independent_team_probe", { serialized: "x".repeat(4097) });
  // Keep the existing per-receipt 1024-byte transport cap. Exact command and
  // query evidence are separate, independently token-verified receipts.
  const commandResponse = await fetch("/smoke-command-result", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-desktop-token": token },
    body: JSON.stringify({ result, path: pathDenied, scope: scopeDenied, oversize: oversizeDenied }),
  });
  if (!commandResponse.ok) throw new Error("Native command receipt rejected");
  await invoke("app_ready", { reason: "independent-native-smoke" });
  const response = await fetch("/smoke-result", {
    method: "POST",
    headers: { "content-type": "application/json", "x-pi-desktop-token": token },
    body: JSON.stringify({ valid, invalid, autostartDenied, queryValid, queryFuture, queryPath, queryScope, queryOversize }),
  });
  if (!response.ok) throw new Error("Native receipt rejected");
  await invoke("quit_app");
})().catch(() => {
  // A bounded timeout will fail the parent test. No raw IPC errors or tokens
  // are sent to the fixture or printed.
  document.body.textContent = "Native smoke failed";
});
`;

const page = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Native smoke fixture</title><body>Native smoke fixture<script src="/smoke.js"></script></body></html>';
export const expectedReceipt = {
  valid: { status: "valid" },
  invalid: { status: "invalid", code: "invalid-projection" },
  autostartDenied: true,
  queryValid: { status: "reply", frame: expectedQuery },
  queryFuture: { status: "reply", frame: { schemaVersion: 1, requestId: "future-query", status: "error", error: "minimum_revision_not_reached" } },
  queryPath: { status: "rejected", code: "invalid_frame" },
  queryScope: { status: "rejected", code: "scope_mismatch" },
  queryOversize: { status: "rejected", code: "frame_too_large" },
};

/** Test server uses the real native identity contract. The first two answers
 * are deliberately not valid identities; a WebView navigation before a
 * verified answer is a failure, even if a later request would succeed. */
export function createSmokeFixture({ token, instance, verifyNativeLock = async () => {} }) {
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.match(instance, /^[a-f0-9]{64}$/);
  assert.notEqual(token, instance);
  const state = { probes: 0, confirmed: false, pageLoaded: false, receipt: false, commandReceipt: false, badNavigation: false };
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" && req.url === "/api/desktop/identity") {
      state.probes++;
      if (state.probes === 1) {
        res.writeHead(204, { "x-pi-desktop-instance": "wrong-instance" });
        return res.end();
      }
      if (state.probes === 2) {
        // The right token text in a body with HTTP 200 is not a handshake.
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end(`x-pi-desktop-instance: ${instance}`);
      }
      state.confirmed = true;
      res.writeHead(204, { "x-pi-desktop-instance": instance });
      return res.end();
    }
    if (req.method === "GET" && (req.url === "/" || req.url === "/smoke.js")) {
      if (!state.confirmed) {
        state.badNavigation = true;
        res.writeHead(503);
        return res.end();
      }
      res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; connect-src 'self' ipc: http://ipc.localhost; base-uri 'none'; form-action 'none'");
      if (req.url === "/smoke.js") {
        res.setHeader("content-type", "application/javascript");
        return res.end(pageScript);
      }
      state.pageLoaded = true;
      res.setHeader("content-type", "text/html; charset=utf-8");
      return res.end(page);
    }
    if (req.method === "POST" && (req.url === "/smoke-result" || req.url === "/smoke-command-result")) {
      const command = req.url === "/smoke-command-result";
      if (!state.confirmed || !state.pageLoaded || (command ? state.commandReceipt : state.receipt || !state.commandReceipt) || req.headers["x-pi-desktop-token"] !== token) {
        res.writeHead(403);
        return res.end();
      }
      let body = "";
      try {
        for await (const chunk of req) {
          body += chunk.toString("utf8");
          if (body.length > 1024) throw new Error("oversize");
        }
        assert.deepEqual(JSON.parse(body), command ? expectedCommandReceipt : expectedReceipt);
        await verifyNativeLock();
      } catch {
        res.writeHead(400);
        return res.end();
      }
      if (command) state.commandReceipt = true;
      else state.receipt = true;
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    res.end();
  });
  return { server, state };
}

function waitForExit(child) {
  return new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
}

async function cargo(args, env) {
  const child = spawn("cargo", args, { cwd: checkout, env, stdio: "inherit" });
  const { code, signal } = await waitForExit(child);
  if (code !== 0) throw new Error(`Native Cargo preparation failed: ${signal || code}`);
}

// Detached WebKit/Mesa helpers may finish flushing after the application
// exits and releases its lock. Only inspect or terminate the process group
// owned by this launch, then allow Node's bounded recursive-rm retries.
function groupExists(pid) {
  try {
    process.kill(-pid, 0);
    // A detached WebView helper may already be a zombie waiting to be
    // reaped by init. It cannot write files, so do not count it as a live
    // helper. Inspect only this launch's own session, not process arguments.
    const members = spawnSync("ps", ["--sid", String(pid), "-o", "stat="], { encoding: "utf8" });
    if (!members.error && (members.status === 0 || (members.status === 1 && !members.stderr.trim()))) {
      return members.stdout.trim().split(/\s+/).some((state) => state && !state.startsWith("Z"));
    }
    // If process state cannot be confirmed, fail closed after the timeout.
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

async function waitForGroupExit(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (groupExists(pid)) {
    if (Date.now() >= deadline) throw new Error("Native smoke helper process group did not exit");
    await delay(100);
  }
}

export async function removeSmokeRoot(root, remove = rm) {
  // Never recursively clean a caller's arbitrary home or workspace.
  if (!basename(root).startsWith("pi-independent-native-smoke-") || dirname(resolve(root)) !== resolve(tmpdir())) {
    throw new Error("Refusing to remove a non-smoke directory");
  }
  await remove(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}

async function smoke() {
  if (process.platform !== "linux" || !process.env.DISPLAY || !process.env.DBUS_SESSION_BUS_ADDRESS) {
    throw new Error("Run the Linux native smoke inside Xvfb and a D-Bus session");
  }
  const base = await mkdtemp(join(tmpdir(), "pi-independent-native-smoke-"));
  const root = independentDataRoot(base);
  const token = randomBytes(32).toString("hex");
  const instance = randomBytes(32).toString("hex");
  const launch = { token, instance };
  let server, app, appExit, timeout;
  let groupActive = false;
  let failure;
  try {
    const env = independentEnvironment(process.env, root, { launch });
    await prepareIndependentStorage(root, env);
    // Build the current checkout's dev shell; never trust an arbitrary binary
    // path, stable build artifact, or inherited configuration.
    const overlay = JSON.parse(await readFile(join(checkout, "src-tauri/tauri.independent.dev.conf.json"), "utf8"));
    assert.equal(overlay.identifier, independentIdentifier);
    assert.equal(overlay.bundle.active, false);
    assert.deepEqual(overlay.plugins.updater.endpoints, []);
    const buildEnv = {
      ...env,
      TAURI_CONFIG: JSON.stringify(overlay),
      HOME: env.PI_AGENT_HOME,
      CARGO_HOME: join(root, "cargo-home"),
      CARGO_PROFILE_DEV_DEBUG: "0",
      CARGO_PROFILE_DEV_INCREMENTAL: "false",
      CARGO_BUILD_JOBS: "2",
      // Keep access to the installed compiler, not the caller's Cargo config
      // or credential file. Cargo's fetch is locked; the build is offline.
      RUSTUP_HOME: process.env.RUSTUP_HOME || join(homedir(), ".rustup"),
    };
    const manifest = "src-tauri/Cargo.toml";
    await cargo(["fetch", "--manifest-path", manifest, "--locked"], buildEnv);
    await cargo(["build", "--manifest-path", manifest, "--no-default-features", "--features", "independent-query-probe", "--offline", "--locked"], buildEnv);
    const binary = join(env.CARGO_TARGET_DIR, "debug", "pi-agent-desktop");
    await access(binary);

    // The root is ours and the lock is expected to contain this app's PID
    // while its WebView sends the successful native receipt.
    const lock = join(env.PI_AGENT_HOME, ".runtime", independentIdentifier, "pi-agent.lock");
    const fixture = createSmokeFixture({ ...launch, verifyNativeLock: async () => {
      assert.equal((await readFile(lock, "utf8")).trim(), String(app?.pid));
      const entries = await readdir(join(env.PI_AGENT_HOME, "tmp"));
      assert.equal(entries.some((name) => name.startsWith("pi-native-query-probe-")), false, "synthetic query stores must be cleaned before receipt");
    } });
    server = fixture.server;
    await new Promise((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(independentPort, "127.0.0.1", resolveListen);
    });
    // Native process uses independent runtime paths and display/session bus;
    // no inherited HOME, API keys, proxy variables, or model configuration.
    const runtime = independentEnvironment(process.env, root, { server: true, launch });
    // Never inherited by the generic independent launcher or stable app.
    runtime.PI_INDEPENDENT_QUERY_PROBE = "1";
    for (const key of ["DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS"]) {
      if (process.env[key]) runtime[key] = process.env[key];
    }
    app = spawn(binary, [], {
      cwd: root, env: runtime, stdio: ["ignore", "inherit", "inherit"], detached: true,
    });
    groupActive = !!app.pid;
    appExit = waitForExit(app);
    const result = await Promise.race([
      appExit,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Native smoke timed out; no verified clean exit")), 120_000);
      }),
    ]);
    assert.deepEqual(result, { code: 0, signal: null });
    assert.ok(fixture.state.probes >= 3, "native handshake must retry mismatches");
    assert.equal(fixture.state.badNavigation, false, "WebView must not connect before valid handshake");
    assert.equal(fixture.state.pageLoaded, true);
    assert.equal(fixture.state.commandReceipt, true, "actual native actor receipt required");
    assert.equal(fixture.state.receipt, true, "actual native IPC receipt required");
    await assert.rejects(access(lock), { code: "ENOENT" }, "native exit must release its independent instance lock");
    await waitForGroupExit(app.pid);
    groupActive = false;
  } catch (error) {
    failure = error;
  } finally {
    clearTimeout(timeout);
    const cleanupErrors = [];
    try {
      if (app?.pid && groupActive) {
        // The smoke owns this detached process group, including WebKit helpers.
        try { process.kill(-app.pid, "SIGKILL"); } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
        await appExit.catch(() => {});
        await waitForGroupExit(app.pid);
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      if (server?.listening) {
        server.closeAllConnections();
        await new Promise((done, reject) => server.close((error) => error ? reject(error) : done()));
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      await removeSmokeRoot(base);
    } catch (error) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length) {
      failure = new AggregateError([...(failure ? [failure] : []), ...cleanupErrors], "Native smoke or cleanup failed");
    }
  }
  if (failure) throw failure;
  console.log("Independent native smoke: verified identity retry, WebView IPC validation, denied autostart, clean exit and cleaned temporary state");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) throw new Error("Native smoke takes no binary or configuration arguments");
  await smoke();
}
