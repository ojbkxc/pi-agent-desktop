import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import test from "node:test";
import { independentDataRoot, independentEnvironment, independentIdentifier, independentPort } from "./independent-dev.mjs";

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
  }
  assert.notEqual(server.XDG_DATA_HOME, stable.XDG_DATA_HOME);
  assert.equal(server.PORT, "30142");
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
