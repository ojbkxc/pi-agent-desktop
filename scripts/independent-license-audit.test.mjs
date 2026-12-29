import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import test from "node:test";
import { createLicenseAudit } from "./independent-license-audit.mjs";

function fixture(t) {
  const root = mkdtempSync(resolve(tmpdir(), "independent-license-audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, content) => {
    const target = resolve(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
  };
  put("package-lock.json", { packages: {
    "": { dependencies: { direct: "1" }, devDependencies: { development: "1" } },
    "node_modules/direct": { version: "1.0.0", license: "MIT" },
    "node_modules/direct/node_modules/other": { version: "2.0.0", license: "Apache-2.0" },
    "node_modules/development": { version: "1.0.0", dev: true },
    "node_modules/optional": { version: "1.0.0", optional: true },
    "node_modules/wrong": { version: "1.0.0" },
  } });
  put("node_modules/direct/package.json", { name: "direct", version: "1.0.0", license: "MIT" });
  put("node_modules/direct/LICENSE", "unchanged example license");
  put("node_modules/direct/NOTICE", "unchanged example notice");
  put("node_modules/direct/node_modules/other/package.json", { name: "other", version: "2.0.0", license: "Apache-2.0" });
  put("node_modules/wrong/package.json", { name: "wrong", version: "2.0.0" });
  for (const name of ["shell", "domain", "store"]) {
    const dir = name === "shell" ? "src-tauri" : `src-tauri/crates/team-${name}`;
    put(`${dir}/Cargo.toml`, `[package]\nname = "${name}"\nversion = "1.0.0"\nlicense = "MIT"\n`);
    put(`${dir}/Cargo.lock`, `version = 4\n\n[[package]]\nname = "${name}"\nversion = "1.0.0"\ndependencies = [\n "crate-x 1.0.0",\n]\n\n[[package]]\nname = "crate-x"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = "crate-x"\nversion = "2.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`);
  }
  put("cargo/registry/src/index.crates.io-a123/crate-x-1.0.0/Cargo.toml", '[package]\nname = "crate-x"\nversion = "1.0.0"\nlicense = "MIT OR Apache-2.0"\nlicense-file = "docs/terms.txt"\n');
  put("cargo/registry/src/index.crates.io-a123/crate-x-1.0.0/docs/terms.txt", "original example terms");
  put("LICENSE", "project license");
  return { root, put, audit: () => createLicenseAudit({ root, cargoHome: resolve(root, "cargo"), source: { status: "clean" } }) };
}

test("separates direct/transitive/optional/dev dependencies and records exact installed source license and notice hashes", t => {
  const { audit } = fixture(t);
  const report = audit();
  const get = name => report.npm.find(row => row.name === name);
  assert.equal(get("direct").relationship, "direct-runtime");
  assert.equal(get("other").relationship, "transitive");
  assert.equal(get("development").relationship, "direct-development");
  assert.equal(get("development").devOnly, true);
  assert.equal(get("optional").optional, true);
  assert.equal(get("optional").installed, "not-observed");
  assert.equal(get("wrong").installed, "identity-mismatch");
  assert.equal(get("direct").installedLicense, "MIT");
  assert.deepEqual(get("direct").notices.map(x => x.path), ["LICENSE", "NOTICE"]);
  assert.ok(get("direct").notices.every(x => /^[a-f0-9]{64}$/.test(x.sha256)));
  assert.deepEqual(get("other").notices, []);
  assert.deepEqual(audit(), report, "deterministic on unchanged inputs");
  assert.equal(report.releaseStatus, "blocked");
  assert.equal(report.licenseStatus, "unverified");
  assert.ok(report.attribution.find(row => row.component.includes("Opensky")).staging.includes("not-explicitly-staged"));
});

test("Cargo lock source identity distinguishes versions and hashes manifest-declared license file", t => {
  const { audit } = fixture(t);
  const packages = audit().cargo[0].packages;
  assert.equal(packages[0].relationship, "root");
  assert.equal(packages[1].relationship, "direct");
  assert.equal(packages[1].license, "MIT OR Apache-2.0");
  assert.equal(packages[1].notices[0].path, "docs/terms.txt");
  assert.ok(packages[1].notices[0].sha256);
  assert.equal(packages[2].relationship, "transitive");
  assert.equal(packages[2].localSource, "not-observed");
});

test("no symlink traversal or unsafe manifest license-file paths; no content or absolute paths in report", t => {
  const { root, put, audit } = fixture(t);
  put("outside.txt", "secret-shaped test canary, never read or emitted");
  put("cargo/registry/src/index.crates.io-a123/crate-x-1.0.0/Cargo.toml", '[package]\nname = "crate-x"\nversion = "1.0.0"\nlicense-file = "../../../../outside.txt"\n');
  try { symlinkSync(resolve(root, "outside.txt"), resolve(root, "node_modules/direct/COPYING"), "file"); }
  catch (error) { if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error; }
  const report = audit();
  assert.equal(report.cargo[0].packages[1].notices.length, 0);
  const json = JSON.stringify(report);
  assert.ok(!json.includes(root));
  assert.ok(!json.includes("outside.txt"));
  assert.ok(!json.includes("secret-shaped"));
});
