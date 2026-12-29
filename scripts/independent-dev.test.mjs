import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, writeFile, readFile, symlink, link, rm, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";
import { independentDataRoot, independentEnvironment, independentIdentifier, independentPort, prepareIndependentStorage, assertNoSharedDotenv } from "./independent-dev.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const json = (path) => JSON.parse(read(path));

test("independent development has a different app identity, data and origin, stable defaults unchanged", () => {
  const stable = json("src-tauri/tauri.conf.json");
  const independent = json("src-tauri/tauri.independent.dev.conf.json");
  assert.equal(stable.identifier, "com.abcwyc.pi-agent");
  assert.equal(stable.productName, "Pi Agent");
  assert.equal(stable.build.devUrl, "http://127.0.0.1:30141");
  assert.equal(stable.bundle.createUpdaterArtifacts, true);
  assert.deepEqual(stable.plugins.updater.endpoints, ["https://github.com/ojbkxc/pi-agent-desktop/releases/latest/download/latest.json"]);
  assert.equal(independent.identifier, independentIdentifier);
  assert.notEqual(independent.identifier, stable.identifier);
  assert.equal(independent.build.devUrl, `http://127.0.0.1:${independentPort}`);
  assert.equal(independent.bundle.active, false);
  assert.equal(independent.bundle.createUpdaterArtifacts, false);
  assert.deepEqual(independent.plugins.updater.endpoints, []);
  assert.equal(independent.plugins.updater.pubkey, "");
  assert.ok(!independent.app.security.capabilities.includes("desktop-updater"));
  assert.ok(!json("src-tauri/capabilities/independent-desktop-dialog.json").permissions.some((p) => /^(?:autostart|updater):/.test(p)));
});

test("launcher overrides inherited stable storage and credentials, runtime home is isolated not toolchain home", () => {
  const fakeHome = resolve("fixture-home");
  const stable = {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    PI_AGENT_HOME: fakeHome,
    PI_CODING_AGENT_DIR: join(fakeHome, ".pi", "agent"),
    PI_TEAM_DIR: join(fakeHome, ".pi", "agent", "teams"),
    XDG_DATA_HOME: join(fakeHome, ".local", "share"),
    TAURI_SIGNING_PRIVATE_KEY: "fixture-signing-key",
    PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY: "fixture-key",
    PI_WEB_DESKTOP_BUILD: "1",
    OPENAI_API_KEY: "fake-stable-key",
    anthropic_auth_token: "fake-key-casing",
    GOOGLE_APPLICATION_CREDENTIALS: "fake-credential-path",
    AWS_PROFILE: "fake-stable-profile",
    SSH_AUTH_SOCK: "fake-shared-socket",
    GIT_CONFIG_GLOBAL: "fake-shared-config",
    PI_WEB_PASSWORD: "fake-stable-password",
    PI_DESKTOP_API_TOKEN: "fake-desktop-token",
    PI_DESKTOP_INSTANCE_ID: "fake-instance",
    PI_TEAM_PLAN_APPROVAL: "auto",
    NODE_OPTIONS: "--require fake-hook",
    __NEXT_PRIVATE_STANDALONE_CONFIG: "fake-stable-config",
    TAURI_CONFIG: "fake-overlay",
    HOMEDRIVE: "old-drive",
    HOMEPATH: "old-path",
    PATH: "fixture-path",
    RUSTUP_HOME: "fixture-toolchain",
    HTTP_PROXY: "fake-credential-bearing-proxy",
    PI_WEB_DISABLE_TUNNEL: "0",
    PI_WEB_TELEMETRY: "1",
  };
  const root = independentDataRoot(fakeHome);
  const desktop = independentEnvironment(stable, root);
  const server = independentEnvironment(stable, root, { server: true });
  assert.equal(desktop.HOME, stable.HOME, "Cargo/SDK toolchain still uses the OS home");
  assert.equal(server.HOME, join(root, "home"));
  for (const env of [desktop, server]) {
    assert.equal(env.PI_AGENT_INDEPENDENT_DEV, "1");
    assert.equal(env.PI_CODING_AGENT_DIR, join(root, "home", ".pi", "agent"));
    assert.equal(env.PI_TEAM_DIR, join(env.PI_CODING_AGENT_DIR, "teams"));
    assert.equal(env.CARGO_TARGET_DIR, join(root, "cargo-target"));
    assert.equal(env.TAURI_SIGNING_PRIVATE_KEY, undefined);
    assert.equal(env.PI_AGENT_DESKTOP_UPDATER_PUBLIC_KEY, undefined);
    assert.equal(env.PI_WEB_DESKTOP_BUILD, undefined);
    for (const name of ["OPENAI_API_KEY", "anthropic_auth_token", "ANTHROPIC_AUTH_TOKEN",
      "GOOGLE_APPLICATION_CREDENTIALS", "AWS_PROFILE", "SSH_AUTH_SOCK", "GIT_CONFIG_GLOBAL",
      "PI_WEB_PASSWORD", "PI_DESKTOP_API_TOKEN", "PI_DESKTOP_INSTANCE_ID", "PI_TEAM_PLAN_APPROVAL",
      "NODE_OPTIONS", "__NEXT_PRIVATE_STANDALONE_CONFIG", "TAURI_CONFIG", "HTTP_PROXY"]) {
      assert.equal(env[name], undefined, name);
    }
    assert.equal(env.PI_WEB_DISABLE_TUNNEL, "1");
    assert.equal(env.PI_WEB_TELEMETRY, "0");
    assert.equal(env.PATH, "fixture-path");
  }
  assert.notEqual(server.XDG_DATA_HOME, stable.XDG_DATA_HOME);
  assert.equal(server.PORT, "30142");
  assert.equal(server.HOMEDRIVE, undefined);
  assert.equal(server.HOMEPATH, undefined);
  assert.equal(server.RUSTUP_HOME, undefined);
  assert.equal(desktop.RUSTUP_HOME, stable.RUSTUP_HOME);
  assert.equal(server.TMPDIR, join(root, "home", "tmp"));
  assert.equal(stable.TAURI_SIGNING_PRIVATE_KEY, "fixture-signing-key", "original environment unchanged");
  assert.throws(() => independentDataRoot("relative"), /absolute|resolved/);
});

test("development-only packaging fails closed before starting tools", () => {
  // URL pathname is not portable on Windows; resolve relative to test cwd.
  const command = spawnSync(process.execPath, [resolve("scripts/independent-dev.mjs"), "package"], { encoding: "utf8" });
  assert.equal(command.status, 1);
  assert.match(command.stderr, /Independent packaging is blocked/);
  assert.throws(() => independentEnvironment({}, "relative"), /absolute/);
});

test("signed stable updater and release workflow cannot run from independent mode", () => {
  const shell = read("src-tauri/src/lib.rs");
  const build = read("src-tauri/build.rs");
  assert.match(shell, /independent_identifier != INDEPENDENT_DEV/);
  assert.match(shell, /filter\(\|key\| !INDEPENDENT_DEV && !key.is_empty\(\)\)/);
  assert.match(shell, /if INDEPENDENT_DEV[\s\S]*?INDEPENDENT_DEV_IDENTIFIER[\s\S]*?com\.abcwyc\.pi-agent/);
  assert.match(build, /CARGO_FEATURE_CUSTOM_PROTOCOL/);
  assert.match(build, /Independent release is blocked/);
  for (const file of ["release.yml", "release-add-intel-mac.yml", "component-updates.yml"]) {
    assert.match(read(`.github/workflows/${file}`), /if: github.ref == 'refs\/heads\/main'/);
  }
});

test("only fresh independent launch identities are forwarded, never inherited stable token/instance", () => {
  const root = independentDataRoot(resolve("fixture-home"));
  const env = { PI_DESKTOP_API_TOKEN: "a".repeat(64), PI_DESKTOP_INSTANCE_ID: "b".repeat(64) };
  const launch = { token: "c".repeat(64), instance: "d".repeat(64) };
  for (const server of [false, true]) {
    const out = independentEnvironment(env, root, { server, launch });
    assert.equal(out.PI_DESKTOP_API_TOKEN, launch.token);
    assert.equal(out.PI_DESKTOP_INSTANCE_ID, launch.instance);
  }
  assert.throws(() => independentEnvironment(env, root, { server: true, launch: {token: "stale", instance: launch.instance} }), /Invalid independent launcher identity/);
  assert.throws(() => independentEnvironment(env, root, { launch: {token: launch.token, instance: launch.token} }), /Invalid independent launcher identity/);
  const shell = read("src-tauri/src/lib.rs");
  assert.match(shell, /let instance_id = env::var\(DESKTOP_INSTANCE_ID_ENV\)\?/);
  assert.match(shell, /probe_server\([\s\S]{0,140}&instance_id/);
  assert.match(shell, /Independent development server identity could not be verified/);
});

test("shared dotenv files cannot repopulate a clean independent runtime environment", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-independent-dotenv-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await assertNoSharedDotenv(cwd);
  for (const name of [".env", ".env.local", ".env.development", ".env.development.local"]) {
    const path = join(cwd, name);
    await writeFile(path, "OPENAI_API_KEY=fixture-not-a-real-secret");
    await assert.rejects(assertNoSharedDotenv(cwd), /refuses shared/);
    await rm(path);
  }
});

test("isolated storage rejects linked credential files and directory redirects before startup", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pi-independent-storage-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = independentDataRoot(base);
  const env = independentEnvironment({}, root, {server: true});
  await prepareIndependentStorage(root, env);
  assert.ok((await lstat(env.XDG_CONFIG_HOME)).isDirectory());
  const sentinel = join(base, "stable-auth");
  await writeFile(sentinel, "fixture-no-real-secret");
  const auth = join(env.PI_CODING_AGENT_DIR, "auth.json");
  await link(sentinel, auth);
  await assert.rejects(prepareIndependentStorage(root, env), /private ordinary file/);
  assert.equal(await readFile(sentinel, "utf8"), "fixture-no-real-secret");
  await rm(auth);
  const gcloud = join(env.XDG_CONFIG_HOME, "gcloud");
  await mkdir(gcloud);
  const adc = join(gcloud, "application_default_credentials.json");
  await link(sentinel, adc);
  await assert.rejects(prepareIndependentStorage(root, env), /private ordinary file/);
  await rm(adc);
  const stable = join(base, "stable-config");
  await mkdir(stable);
  await rm(env.XDG_CONFIG_HOME, {recursive:true});
  await symlink(stable, env.XDG_CONFIG_HOME, "junction");
  await assert.rejects(prepareIndependentStorage(root, env), /ordinary directory/);
});

test("direct server wrapper without independent credentials fails before creating storage", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-independent-direct-"));
  t.after(() => rm(home, {recursive:true, force:true}));
  const root = independentDataRoot(home);
  // Explicit synthetic environment; never read or forward real credentials.
  const result = spawnSync(process.execPath, [resolve("scripts/independent-dev.mjs"), "server"], {
    encoding: "utf8",
    env: { HOME: home, USERPROFILE: home, PI_AGENT_INDEPENDENT_DEV: "1", PI_INDEPENDENT_DATA_ROOT: root },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Invalid independent launcher identity/);
  await assert.rejects(lstat(root), { code: "ENOENT" });
});
