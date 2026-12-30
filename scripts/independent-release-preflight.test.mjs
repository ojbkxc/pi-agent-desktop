import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { inspectIndependentRelease } from "./independent-release-preflight.mjs";

// Artificial packet-shaped public bytes, not a real keypair or a real brand.
function key({ id = 1, material = 2, comment = "fixture", algorithm = "Ed" } = {}) {
  const packet = Buffer.concat([Buffer.from(algorithm), Buffer.alloc(8, id), Buffer.alloc(32, material)]);
  return Buffer.from(`untrusted comment: ${comment}\n${packet.toString("base64")}\n`).toString("base64");
}

const valid = {
  productName: "Fixture Independent",
  appIdentifier: "com.example.fixture-independent",
  packageName: "fixture-independent-package",
  binaryName: "fixture-independent-bin",
  repository: "example/fixture-independent",
  updateFeed: "https://github.com/example/fixture-independent/releases/latest/download/latest.json",
  version: "0.1.0",
  tagPrefix: "independent-v",
  updaterPublicKey: key(),
  stableUpdaterPublicKey: key({ id: 3, material: 4 }),
};

const invalid = (patch, field) => {
  const result = inspectIndependentRelease({ ...valid, ...patch });
  assert.equal(result.configurationStatus, "invalid");
  assert.equal(result.releaseStatus, "blocked");
  assert.ok(result.issues.some((issue) => issue.field === field && issue.status === "invalid"), JSON.stringify(result));
};

test("empty public identity example cannot release", () => {
  const empty = JSON.parse(readFileSync(new URL("./fixtures/independent-release-public-plan.example.json", import.meta.url), "utf8"));
  const report = inspectIndependentRelease(empty);
  assert.equal(report.configurationStatus, "missing");
  assert.equal(report.releaseStatus, "blocked");
  assert.equal(report.issues.length, Object.keys(empty).length);
  assert.ok(report.issues.every(({ status }) => status === "missing"));
  assert.equal(inspectIndependentRelease({ ...valid, repository: "" }).configurationStatus, "missing", "a structurally valid feed can wait for the repo decision");
});

test("chosen PIXH product has a draft dedicated identity, not an active feed or signed release", () => {
  const draft=JSON.parse(readFileSync(new URL("./fixtures/pixh-release-public-plan.draft.json",import.meta.url),"utf8"));
  assert.equal(draft.productName,"PIXH");
  assert.equal(draft.appIdentifier,"com.ojbkxc.pixh");
  assert.equal(draft.repository,"ojbkxc/PIXH");
  assert.equal(draft.tagPrefix,"pixh-v");
  const report=inspectIndependentRelease(draft);
  assert.equal(report.configurationStatus,"missing");
  assert.equal(report.releaseStatus,"blocked");
  assert.deepEqual(report.issues.map(i=>[i.field,i.status]),[["version","missing"],["updaterPublicKey","missing"],["stableUpdaterPublicKey","missing"]]);
  for(const variant of ["dev","nonprobe","packaged-rehearsal"]){
    const cfg=JSON.parse(readFileSync(new URL("../src-tauri/tauri.independent."+variant+".conf.json",import.meta.url),"utf8"));
    assert.equal(cfg.productName,"PIXH (Development)");
    assert.equal(cfg.identifier,"com.ojbkxc.pi-agent-independent-dev");
    assert.equal(cfg.bundle.active,false);
    assert.deepEqual(cfg.plugins.updater.endpoints,[]);
  }
});

test("distinct public candidate configuration can be ready, but never unlocks release", () => {
  const report = inspectIndependentRelease(valid);
  assert.equal(report.configurationStatus, "ready");
  assert.deepEqual(report.issues, []);
  assert.equal(report.releaseStatus, "blocked");
  assert.ok(report.requiredBeforeRelease.includes("explicit-authorization-to-remove-packaging-block"));
  assert.ok(!JSON.stringify(report).includes(valid.updaterPublicKey));
});

test("rejects stable product/app/package/binary and dev-only identity collisions", () => {
  invalid({ productName: "Pi.Agent" }, "productName");
  invalid({ productName: "Pi Agent Independent (Development)" }, "productName");
  invalid({ productName: "PIXH (Development)" }, "productName");
  invalid({ appIdentifier: "com.abcwyc.pi-agent" }, "appIdentifier");
  invalid({ appIdentifier: "com.ojbkxc.pi-agent-independent-dev" }, "appIdentifier");
  invalid({ packageName: "pi-agent-desktop" }, "packageName");
  invalid({ binaryName: "pi-agent-desktop" }, "binaryName");
  invalid({ binaryName: "con" }, "binaryName");
  invalid({ productName: "bad/installer" }, "productName");
  invalid({ appIdentifier: "not-an-app-id" }, "appIdentifier");
});

test("rejects stable repo, feed aliases, non-HTTPS, credentials, query and noncanonical routes", () => {
  invalid({ repository: "OJBKXC/Pi-Agent-Desktop" }, "repository");
  for (const updateFeed of [
    "https://github.com/ojbkxc/pi-agent-desktop/releases/latest/download/latest.json",
    valid.updateFeed.replace("https://", "http://"),
    valid.updateFeed.replace("https://", "https://token@"),
    valid.updateFeed + "?token=fake-secret",
    valid.updateFeed + "#fragment",
    valid.updateFeed.replace("github.com", "github.com.example"),
    valid.updateFeed.replace("latest/download", "download/v1.0.0"),
  ]) invalid({ updateFeed }, "updateFeed");
});

test("tag namespace and version cannot overlap stable publication or contain unsafe versions", () => {
  for (const tagPrefix of ["v", "version-v", "../independent-v"]) invalid({ tagPrefix }, "tagPrefix");
  for (const version of ["01.0.0", "0.1.0-dev", "0.1.99999", "v0.1.0"]) invalid({ version }, "version");
});

test("rejects non-public/malformed data and same signing identity even with a different comment or key ID", () => {
  invalid({ updaterPublicKey: "PRIVATE_KEY_DO_NOT_USE" }, "updaterPublicKey");
  invalid({ updaterPublicKey: key({ algorithm: "Sc" }) }, "updaterPublicKey");
  invalid({ updaterPublicKey: key({ id: 3, material: 4, comment: "other comment" }) }, "updaterPublicKey");
  invalid({ updaterPublicKey: key({ id: 9, material: 4 }) }, "updaterPublicKey");
  invalid({ updaterPublicKey: key({ id: 3, material: 9 }) }, "updaterPublicKey");
  assert.equal(inspectIndependentRelease({ ...valid, stableUpdaterPublicKey: "" }).configurationStatus, "missing");
});

test("CLI accepts only explicit public JSON stdin, rejects unknown or malformed inputs without echo", () => {
  const script = resolve("scripts/independent-release-preflight.mjs");
  const run = (args, input) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8", input,
    env: { ...process.env, TAURI_SIGNING_PRIVATE_KEY: "ENV_SECRET_SENTINEL" },
  });
  const ready = run(["--stdin"], JSON.stringify(valid));
  assert.equal(ready.status, 0);
  assert.equal(JSON.parse(ready.stdout).releaseStatus, "blocked");
  assert.equal(run([], "").status, 1);
  assert.equal(JSON.parse(run([], "").stdout).configurationStatus, "missing");
  for (const result of [
    run(["secret-file.txt"], ""),
    run(["--stdin"], JSON.stringify({ ...valid, privateKey: "INPUT_SECRET_SENTINEL" })),
    run(["--stdin"], '{"privateKey":INPUT_SECRET_SENTINEL'),
  ]) {
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).configurationStatus, "invalid");
    assert.doesNotMatch(result.stdout + result.stderr, /ENV_SECRET_SENTINEL|INPUT_SECRET_SENTINEL|secret-file\.txt/);
  }
});
