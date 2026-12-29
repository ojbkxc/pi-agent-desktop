import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
export const independentIdentifier = "com.ojbkxc.pi-agent-independent-dev";
export const independentPort = 30142;
const marker = "PI_AGENT_INDEPENDENT_DEV";
const rootKey = "PI_INDEPENDENT_DATA_ROOT";
const signerKeys = [
  "PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY", "TAURI_UPDATER_PUBLIC_KEY",
  "TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
];

export function independentDataRoot(home) {
  if (!isAbsolute(home)) throw new Error("Independent development requires a resolved OS home");
  return join(home, ".pi-agent-independent-development");
}

export function independentEnvironment(env, root, { server = false } = {}) {
  if (!isAbsolute(root)) throw new Error("Independent storage root must be absolute");
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  const child = {
    ...env,
    [marker]: "1",
    [rootKey]: root,
    PI_AGENT_HOME: home,
    PI_CODING_AGENT_DIR: agent,
    PI_TEAM_DIR: join(agent, "teams"),
    CARGO_TARGET_DIR: join(root, "cargo-target"),
  };
  for (const key of signerKeys) delete child[key];
  delete child.PI_WEB_DESKTOP_BUILD;
  if (server) {
    // Runtime-only process: do not move Cargo/npm's own toolchain home.
    Object.assign(child, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_STATE_HOME: join(home, ".local", "state"),
      XDG_CACHE_HOME: join(home, ".cache"),
      XDG_RUNTIME_DIR: join(home, ".runtime"),
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      HOSTNAME: "127.0.0.1",
      PORT: String(independentPort),
    });
  }
  return child;
}

async function ensureDirectory(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Independent storage path is not an ordinary directory");
}

async function run(mode) {
  if (mode === "package") throw new Error("Independent packaging is blocked: platform storage, identity, updater/feed and signing gates are not accepted yet.");
  if (mode !== "desktop" && mode !== "server") throw new Error("Use desktop or server");
  const root = mode === "desktop" ? independentDataRoot(homedir()) : process.env[rootKey];
  if (!root || (mode === "server" && process.env[marker] !== "1")) {
    throw new Error("Independent server must be launched by the independent development runner");
  }
  // Explicit marker is not a substitute for the dedicated root. A direct server
  // invocation with arbitrary inherited Pi settings must fail before launch.
  if (root !== independentDataRoot(homedir())) throw new Error("Unexpected independent storage root");
  const env = independentEnvironment(process.env, root, { server: mode === "server" });
  for (const path of [root, env.PI_AGENT_HOME, join(env.PI_AGENT_HOME, ".pi"), env.PI_CODING_AGENT_DIR, env.PI_TEAM_DIR, join(env.PI_AGENT_HOME, ".runtime")]) {
    await ensureDirectory(path);
  }
  const args = mode === "desktop"
    ? [require.resolve("@tauri-apps/cli/tauri.js"), "dev", "--config", "src-tauri/tauri.independent.dev.conf.json"]
    : [require.resolve("next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", String(independentPort)];
  if (mode === "desktop") env.PI_DESKTOP_API_TOKEN = randomBytes(32).toString("hex");
  const child = spawn(process.execPath, args, { stdio: "inherit", env });
  child.once("error", (error) => { console.error(error); process.exitCode = 1; });
  child.once("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) {
    console.error("Independent development does not accept extra build/config overrides");
    process.exitCode = 1;
  } else {
    run(process.argv[2]).catch((error) => { console.error(error.message); process.exitCode = 1; });
  }
}
