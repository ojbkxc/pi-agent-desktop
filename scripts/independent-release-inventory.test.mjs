import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import test from "node:test";
import { createIndependentInventory, inputFiles, noticeFiles } from "./independent-release-inventory.mjs";

const source = { status: "clean", commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url));
const inspect = (override = {}, anchor = source) => createIndependentInventory({
  source: anchor,
  read: (path) => Object.hasOwn(override, path) ? override[path] : read(path),
});

test("source inventory is deterministic, hashes fixed inputs and retains ownership/notice evidence", () => {
  const report = inspect();
  assert.deepEqual(report, inspect());
  assert.equal(report.sourceStatus, "recorded");
  assert.equal(report.licenseStatus, "unverified");
  assert.equal(report.releaseStatus, "blocked");
  assert.deepEqual(report.source, source);
  assert.deepEqual(report.inputs.map(({ path }) => path), inputFiles);
  for (const input of report.inputs) {
    assert.equal(input.sha256, createHash("sha256").update(read(input.path)).digest("hex"));
  }
  assert.deepEqual(report.noticeFiles, noticeFiles.map((path) => ({ path, present: true })));
  const overlayNotice="scripts/fixtures/pinned-owned-queue-sdk-overlay.NOTICE";
  assert.ok(noticeFiles.includes(overlayNotice));assert.equal(inputFiles.filter(p=>p===overlayNotice).length,1);
  const row=report.inputs.find(r=>r.path===overlayNotice);assert.equal(row.sha256,"a361a2476dde862bed61987b1939027b5fe293a196a0d60619f843653b755c04");assert.equal(read(overlayNotice).length,1523);
  const language=report.declaredProjectLicenses.find(row=>row.path==="src-tauri/crates/language-service/Cargo.toml");
  assert.equal(language.declaration,null,"original private crate has no new license declaration pending project decision");
  assert.ok(report.declaredProjectLicenses.filter(row=>row!==language).every(({ declaration }) => declaration === "MIT"));
  assert.equal(report.dependencyEvidence.cargo.length, 9);
  const languageLock=report.dependencyEvidence.cargo.find(row=>row.path==="src-tauri/crates/language-service/Cargo.lock");
  assert.equal(languageLock.lockedEntries,12);assert.equal(languageLock.localEntries,1);assert.equal(languageLock.registryChecksums,11);
  const pluginContractLock=report.dependencyEvidence.cargo.find(row=>row.path==="src-tauri/crates/plugin-contract/Cargo.lock");
  assert.equal(pluginContractLock.lockedEntries,12);assert.equal(pluginContractLock.localEntries,1);assert.equal(pluginContractLock.registryChecksums,11);
  const pluginPackageLock=report.dependencyEvidence.cargo.find(row=>row.path==="src-tauri/crates/plugin-package/Cargo.lock");
  assert.equal(pluginPackageLock.lockedEntries,40);assert.equal(pluginPackageLock.localEntries,2);assert.equal(pluginPackageLock.registryChecksums,38);
  assert.ok(report.dependencyEvidence.cargo.every(({ licenseMetadata }) => licenseMetadata === "not-in-lockfile"));
  assert.ok(report.dependencyEvidence.npm.lockedEntries > 0);
  assert.ok(report.dependencyEvidence.npm.entriesWithLicenseMetadata <= report.dependencyEvidence.npm.lockedEntries);
  assert.deepEqual(report.issues, []);
});

test("dirty source, missing notice, malformed lock or mismatched component baseline cannot be recorded", () => {
  assert.equal(inspect({}, { ...source, status: "dirty" }).sourceStatus, "unverified");
  assert.equal(inspect({ LICENSE: Buffer.alloc(0) }).sourceStatus, "invalid");
  assert.equal(inspect({"scripts/fixtures/pinned-owned-queue-sdk-overlay.NOTICE":Buffer.alloc(0)}).sourceStatus,"invalid");
  assert.equal(inspect({ "src-tauri/Cargo.lock": Buffer.from("bad-lock") }).sourceStatus, "invalid");
  const manifest = JSON.parse(read("src-tauri/resources/component-versions.json"));
  manifest.appVersion = "999.999.999";
  const bad = inspect({ "src-tauri/resources/component-versions.json": Buffer.from(JSON.stringify(manifest)) });
  assert.equal(bad.sourceStatus, "invalid");
  assert.equal(bad.compatibilityBaseline, null);
  assert.ok(bad.issues.some(({ code }) => code === "invalid-or-mismatched-baseline"));
});

test("unaddressed dependency sources are visible; source URLs never enter outputs", () => {
  const lock = JSON.parse(read("package-lock.json"));
  lock.packages["node_modules/fixture-no-license"] = {
    version: "1.0.0", resolved: "https://INPUT_SECRET_SENTINEL@example.invalid/code",
  };
  const report = inspect({ "package-lock.json": Buffer.from(JSON.stringify(lock)) });
  assert.equal(report.sourceStatus, "unverified");
  assert.ok(report.dependencyEvidence.npm.missingLicense.some(({ packagePath }) => packagePath === "node_modules/fixture-no-license"));
  assert.ok(report.dependencyEvidence.npm.unpinnedSources.some(({ packagePath }) => packagePath === "node_modules/fixture-no-license"));
  assert.doesNotMatch(JSON.stringify(report), /INPUT_SECRET_SENTINEL|example\.invalid/);
  assert.equal(report.releaseStatus, "blocked");
});


test("normal Windows CRLF checkout is clean when its normalization is retained; actual edit remains dirty", t=>{
  const root=mkdtempSync(join(tmpdir(),"pi-source-checkout-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const original=join(root,"original"),checkout=join(root,"checkout");mkdirSync(original);
  const git=(cwd,...args)=>{const result=spawnSync("git",args,{cwd,encoding:"utf8"});
    assert.equal(result.status,0,"fixture Git operation");return result.stdout.trim();};
  git(original,"init","-q");writeFileSync(join(original,"plain.txt"),"source line\n");
  git(original,"-c","core.autocrlf=false","add","--","plain.txt");
  git(original,"-c","user.name=fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
  git(root,"-c","core.autocrlf=true","clone","-q","--no-hardlinks",original,checkout);
  assert.equal(readFileSync(join(checkout,"plain.txt"),"utf8"),"source line\r\n");
  assert.equal(git(checkout,"-c","core.autocrlf=true","status","--porcelain"),"");
  // Changing autocrlf alone can leave status trusting the previously
  // refreshed index stat cache. Hash the filtered bytes directly instead:
  // prove normalization actually matches the committed blob, not stat timing.
  const blob=git(checkout,"rev-parse","HEAD:plain.txt");
  assert.notEqual(git(checkout,"-c","core.autocrlf=false","hash-object","--path=plain.txt","plain.txt"),blob);
  assert.equal(git(checkout,"-c","core.autocrlf=true","hash-object","--path=plain.txt","plain.txt"),blob);
  assert.equal(git(checkout,"-c","core.autocrlf=true","status","--porcelain"),"");
  writeFileSync(join(checkout,"plain.txt"),"changed line\r\n");
  assert.match(git(checkout,"-c","core.autocrlf=true","status","--porcelain"),/M plain\.txt/);
});
