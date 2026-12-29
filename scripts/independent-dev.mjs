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
const apiTokenKey = "PI_DESKTOP_API_TOKEN";
const instanceKey = "PI_DESKTOP_INSTANCE_ID";
// An allowlist avoids inheriting future provider-specific credentials, auth
// helper sockets, project/tool path overrides, Next preload flags or stable
// updater/tunnel/session settings. PATH is deliberately retained for tools.
// The desktop build may still use its ordinary compiler/toolchain home.
const osKeys = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE",
  "OS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "NUMBER_OF_PROCESSORS",
  "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "COLORTERM",
]);
const buildKeys = new Set([
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_TYPE",
  "TMP", "TEMP", "TMPDIR", "CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN",
  "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "CC", "CXX", "AR", "PKG_CONFIG_PATH",
  "SDKROOT", "MACOSX_DEPLOYMENT_TARGET", "INCLUDE", "LIB", "LIBPATH",
  "VSINSTALLDIR", "VCINSTALLDIR", "VCTOOLSINSTALLDIR", "WINDOWSSDKDIR",
  "WINDOWSSDKVERSION", "VCTOOLSVERSION", "WINDOWSSDKBINPATH",
]);
const isLaunchIdentity = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

function selectEnvironment(env, server) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (osKeys.has(upper) || /^LC_[A-Z_]+$/.test(upper) || (!server && buildKeys.has(upper))) {
      // Node's Windows environment is case-insensitive. Write canonical keys
      // once so alternate casing cannot reintroduce stable overrides.
      out[upper] = value;
    }
  }
  return out;
}

export function independentDataRoot(home) {
  if (!isAbsolute(home)) throw new Error("Independent development requires a resolved OS home");
  return join(home, ".pi-agent-independent-development");
}

export function independentEnvironment(env, root, { server = false, launch } = {}) {
  if (!isAbsolute(root)) throw new Error("Independent storage root must be absolute");
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  const child = {
    ...selectEnvironment(env, server),
    [marker]: "1",
    [rootKey]: root,
    PI_AGENT_HOME: home,
    PI_CODING_AGENT_DIR: agent,
    PI_TEAM_DIR: join(agent, "teams"),
    CARGO_TARGET_DIR: join(root, "cargo-target"),
  };
  // Explicit opt-in only within this independent development builder. It
  // is never added to ordinary compatible or packaged launch environments.
  if (env.PI_INDEPENDENT_RUST_SESSION_HISTORY === "1") child.PI_INDEPENDENT_RUST_SESSION_HISTORY = "1";
  // These settings are non-production by design and must not silently inherit
  // the stable edition's telemetry or network-exposure defaults.
  Object.assign(child, {
    PI_WEB_TELEMETRY: "0",
    PI_WEB_DISABLE_TELEMETRY_UPLOAD: "1",
    PI_WEB_DISABLE_TUNNEL: "1",
  });
  if (launch) {
    if (!isLaunchIdentity(launch.token) || !isLaunchIdentity(launch.instance) || launch.token === launch.instance) {
      throw new Error("Invalid independent launcher identity");
    }
    child[apiTokenKey] = launch.token;
    child[instanceKey] = launch.instance;
  }
  if (server) {
    // Runtime-only process: do not move Cargo/npm's own toolchain home.
    Object.assign(child, {
      HOME: home,
      TMP: join(home, "tmp"),
      TEMP: join(home, "tmp"),
      TMPDIR: join(home, "tmp"),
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

async function assertOrdinaryDirectoryIfPresent(path) {
  const info = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info && (!info.isDirectory() || info.isSymbolicLink())) {
    throw new Error("Independent storage path is not an ordinary directory");
  }
}

async function rejectLinkedFile(path) {
  const info = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) {
    throw new Error("Independent settings or credential file is not a private ordinary file");
  }
}

/** Check only metadata, not credentials. Parent directories are admitted in
 * order before creating descendants, so an existing link cannot redirect startup. */
export async function prepareIndependentStorage(root, env) {
  const home = env.PI_AGENT_HOME;
  const agent = env.PI_CODING_AGENT_DIR;
  for (const path of [root, home, join(home, ".pi"), agent, env.PI_TEAM_DIR,
    join(agent, "sessions"), join(agent, "skills"), join(agent, "extensions"),
    join(agent, "pi-web"), join(home, ".agents"), join(home, ".claude"),
    join(home, ".config"), join(home, ".local"), join(home, ".local", "share"),
    join(home, ".local", "state"), join(home, ".cache"), join(home, ".runtime"),
    join(home, "tmp"), join(home, "AppData"), join(home, "AppData", "Roaming"),
    join(home, "AppData", "Local"), env.CARGO_TARGET_DIR]) {
    await ensureDirectory(path);
  }
  for (const name of ["auth.json", "models.json", "settings.json", "mcp-auth.json"]) {
    await rejectLinkedFile(join(agent, name));
  }
  await rejectLinkedFile(join(agent, "pi-web", "settings.json"));
  // Provider SDKs and CLI helpers may discover credentials via HOME (not only
  // Pi's auth file). If these known roots already exist, reject redirects
  // without opening credentials. This is isolation of app state, not a sandbox
  // for explicitly installed packages or project tools.
  for (const path of [join(home, ".aws"), join(home, ".azure"), join(home, ".ssh"),
    join(home, ".config", "gcloud"), join(home, ".config", "gh")]) {
    await assertOrdinaryDirectoryIfPresent(path);
  }
  for (const path of [join(home, ".aws", "credentials"), join(home, ".aws", "config"),
    join(home, ".config", "gcloud", "application_default_credentials.json"),
    join(home, ".config", "gh", "hosts.yml"), join(home, ".ssh", "config"),
    join(home, ".gitconfig"), join(home, ".netrc"), join(home, ".npmrc")]) {
    await rejectLinkedFile(path);
  }
}

/** Next dev automatically loads these dotenv files after spawn; reject the
 * files rather than letting a clean environment be silently repopulated. */
export async function assertNoSharedDotenv(cwd) {
  for (const name of [".env", ".env.local", ".env.development", ".env.development.local"]) {
    try {
      await lstat(join(cwd, name));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    throw new Error(`Independent development refuses shared ${name}; configure providers inside the independent edition.`);
  }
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
  const launch = mode === "desktop"
    ? { token: randomBytes(32).toString("hex"), instance: randomBytes(32).toString("hex") }
    : { token: process.env[apiTokenKey], instance: process.env[instanceKey] };
  const env = independentEnvironment(process.env, root, { server: mode === "server", launch });
  await assertNoSharedDotenv(process.cwd());
  await assertOrdinaryDirectoryIfPresent(join(process.cwd(), ".next-independent-dev"));
  await prepareIndependentStorage(root, env);
  const args = mode === "desktop"
    ? [require.resolve("@tauri-apps/cli/tauri.js"), "dev", "--config", "src-tauri/tauri.independent.dev.conf.json"]
    : [require.resolve("next/dist/bin/next"), "dev", "-H", "127.0.0.1", "-p", String(independentPort)];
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
