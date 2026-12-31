import {createHash} from "node:crypto";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import test from "node:test";
import { createLicenseAudit, auditBundledRuntime } from "./independent-license-audit.mjs";

import { stageIndependentAttribution } from "./independent-attribution-stage.mjs";
import { verifyIndependentAttribution } from "./independent-attribution-verify.mjs";

const overlayNoticePath="scripts/fixtures/pinned-owned-queue-sdk-overlay.NOTICE";
const overlayNoticeSha="a361a2476dde862bed61987b1939027b5fe293a196a0d60619f843653b755c04";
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
  for (const name of ["shell", "domain", "store", "session-history", "session-runtime", "independent-launcher", "plugin-contract", "plugin-package"]) {
    const dir = name === "shell" ? "src-tauri" : (name.startsWith("session-") || name === "independent-launcher" || name.startsWith("plugin-")) ? `src-tauri/crates/${name}` : `src-tauri/crates/team-${name}`;
    put(`${dir}/Cargo.toml`, `[package]\nname = "${name}"\nversion = "1.0.0"\nlicense = "MIT"\n`);
    put(`${dir}/Cargo.lock`, `version = 4\n\n[[package]]\nname = "${name}"\nversion = "1.0.0"\ndependencies = [\n "crate-x 1.0.0",\n]\n\n[[package]]\nname = "crate-x"\nversion = "1.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = "crate-x"\nversion = "2.0.0"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`);
  }
  put("src-tauri/crates/language-service/Cargo.toml", '[package]\nname = "language-service"\nversion = "0.1.0"\npublish = false\n');
  put("src-tauri/crates/language-service/Cargo.lock", 'version = 4\n\n[[package]]\nname = "language-service"\nversion = "0.1.0"\n');
  put("cargo/registry/src/index.crates.io-a123/crate-x-1.0.0/Cargo.toml", '[package]\nname = "crate-x"\nversion = "1.0.0"\nlicense = "MIT OR Apache-2.0"\nlicense-file = "docs/terms.txt"\n');
  put("cargo/registry/src/index.crates.io-a123/crate-x-1.0.0/docs/terms.txt", "original example terms");
  put("LICENSE", "project license");
  put(overlayNoticePath,readFileSync(new URL("../"+overlayNoticePath,import.meta.url),"utf8"));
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
  const overlay=report.attribution.find(row=>row.component==="PIXH private owned SDK queue overlay");
  assert.match(overlay.gap,/not verified exact Pi 1.10.0 source revision/);
  assert.deepEqual(overlay.evidence,[{path:overlayNoticePath,bytes:1523,sha256:overlayNoticeSha}]);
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
  const language=audit().cargo.find(row=>row.path==="src-tauri/crates/language-service/Cargo.lock");
  assert.equal(language.packages.length,1);
  assert.equal(language.packages[0].relationship,"root");
  assert.equal(language.packages[0].license,null);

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

test("candidate stages byte-exact original texts including runtime npm tree, with no package/signing action", t => {
  const { root, put } = fixture(t);
  put("runtime/bin/node", "fake executable never invoked");
  put("runtime/LICENSE", "original distribution terms");
  put("runtime/lib/node_modules/npm/package.json", { name: "npm", version: "10.0.0", license: "Artistic-2.0" });
  put("runtime/lib/node_modules/npm/bin/npx-cli.js", "not executed");
  put("runtime/lib/node_modules/npm/LICENSE", "original npm license");
  put("runtime/lib/node_modules/npm/node_modules/@scope/lib/package.json", { name: "@scope/lib", version: "1.0.0", license: "MIT" });
  put("runtime/lib/node_modules/npm/node_modules/@scope/lib/NOTICE", "runtime dependency notice");
  put("runtime/lib/node_modules/npm/node_modules/@scope/lib/.npmrc", "secret canary not read");
  const auditOptions = { root, cargoHome: resolve(root, "cargo"), source: { status: "clean" } };
  const runtimeOptions = { executable: resolve(root, "runtime/bin/node"), nodeVersion: "22.19.0" };
  const destination = resolve(root, "stage-a");
  const first = stageIndependentAttribution({ destination, auditOptions, runtimeOptions });
  const second = stageIndependentAttribution({ destination: resolve(root, "stage-b"), auditOptions, runtimeOptions });
  assert.deepEqual(first, second);
  assert.equal(first.releaseStatus, "blocked");
  assert.equal(first.runtime.node.status, "local-runtime-license-observed");
  assert.deepEqual(first.runtime.npm.packages.map(p => p.name), ["npm", "@scope/lib"]);
  const texts = first.files.map(file => readFileSync(resolve(destination, file.path), "utf8"));
  assert.ok(texts.includes("original distribution terms"));
  assert.ok(texts.includes("original npm license"));
  assert.ok(texts.includes("runtime dependency notice"));
  assert.ok(texts.includes("unchanged example license"));
  assert.ok(texts.includes("project license"));
  assert.equal(first.files.find(f=>f.sha256===overlayNoticeSha).bytes,1523);
  assert.deepEqual(readFileSync(resolve(destination,"texts/"+overlayNoticeSha+".txt")),readFileSync(new URL("../"+overlayNoticePath,import.meta.url)));
  assert.equal(texts.filter(text => text === "project license").length, 1, "content-addressed deduplication");
  assert.ok(!texts.some(text => text.includes("secret canary")));
  assert.throws(() => stageIndependentAttribution({ destination, auditOptions, runtimeOptions }), { code: "EEXIST" });
  assert.equal(readFileSync(resolve(destination, "manifest.json"), "utf8"), readFileSync(resolve(root, "stage-b/manifest.json"), "utf8"));
});

test("runtime absent license is explicit; dependency manifest must not turn hidden config into NOTICE", t => {
  const { root, put } = fixture(t);
  put("runtime/bin/node", "fake");
  put("runtime/lib/node_modules/npm/package.json", { name: "npm", version: "10.0.0", license: "SEE LICENSE IN .npmrc" });
  put("runtime/lib/node_modules/npm/bin/npx-cli.js", "fake");
  put("runtime/lib/node_modules/npm/.npmrc", "do not record");
  const result = auditBundledRuntime({ executable: resolve(root, "runtime/bin/node") });
  assert.equal(result.node.status, "runtime-license-not-observed");
  assert.deepEqual(result.npm.packages[0].notices, []);
});


test("readback verifies staged bytes, exact lock identities and committed notices; rejects artifact tampering", t => {
  const { root, put } = fixture(t);
  const source = { status: "clean", commitSha: "a".repeat(40), treeSha: "b".repeat(40) };
  const auditOptions = { root, cargoHome: resolve(root, "cargo"), source };
  put("runtime/bin/node", "not executed");
  const runtimeOptions = { executable: resolve(root, "runtime/bin/node"), nodeVersion: "22.19.0" };
  const directory = resolve(root, "artifact");
  const stage = stageIndependentAttribution({ destination: directory, auditOptions, runtimeOptions });
  const expectedAudit = createLicenseAudit(auditOptions);
  const verify = () => verifyIndependentAttribution({ directory, expectedAudit });
  const result = verify();
  assert.equal(result.artifactStatus, "verified-source-candidate");
  assert.equal(result.releaseStatus, "blocked");
  assert.equal(result.nodeLicenseObserved, false);
  assert.equal(result.textFiles, stage.files.length);
  const target = resolve(directory, stage.files[0].path);
  const original = readFileSync(target);
  writeFileSync(target, Buffer.from("tampered"));
  assert.equal(verify().code, "text-integrity-mismatch");
  writeFileSync(target, original);
  writeFileSync(resolve(directory, "texts", "unexpected.txt"), "not an original document");
  assert.equal(verify().code, "unexpected-text-entries");
  rmSync(resolve(directory, "texts", "unexpected.txt"));
  const originalManifest = readFileSync(resolve(directory, "manifest.json"));
  const mutate = change => {
    const data = JSON.parse(originalManifest);
    change(data);
    writeFileSync(resolve(directory, "manifest.json"), JSON.stringify(data));
    return verify().code;
  };
  assert.equal(mutate(m => { m.sourceAudit.source.commitSha = "c".repeat(40); }), "source-anchor-mismatch");
  assert.equal(mutate(m => { m.sourceAudit.npm[0].version = "9.0.0"; }), "source-inventory-mismatch");
  assert.equal(mutate(m => { m.sourceAudit.attribution[0].evidence[0].sha256 = "a".repeat(64); }), "source-notice-mismatch");
  assert.equal(mutate(m=>{m.sourceAudit.attribution.find(row=>row.component==="PIXH private owned SDK queue overlay").evidence[0].sha256="0".repeat(64);}),"source-notice-mismatch");
  assert.equal(mutate(m => { m.files[0].path = "../../outside.txt"; }), "missing-duplicate-or-extra-file-record");
  assert.equal(mutate(m => { m.files.push(m.files[0]); }), "missing-duplicate-or-extra-file-record");
  writeFileSync(resolve(directory, "manifest.json"), originalManifest);
  assert.equal(verify().artifactStatus, "verified-source-candidate");
});

test("pinned upstream nested SDK notices enter attribution only when exact original bytes match",t=>{
 const {root,put,audit}=fixture(t),lock=JSON.parse(readFileSync(resolve(root,"package-lock.json")));
 const cases=[
  ["@earendil-works/pi-mcp","THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt",1071,"5e13dbbc1d120fc2a03cecde7c91424ae2d7de11b63d58ded2f4431e261ee50d"],
  ["@earendil-works/pi-schema","THIRD_PARTY_NOTICES/typebox-LICENSE",1094,"e8a7cc256941a26ba8234f04390165243a4d42f74fd6491934140605bf7eae2d"],
 ];
 for(const [name,path] of cases){
  lock.packages[""].dependencies[name]="1.10.0";lock.packages["node_modules/"+name]={version:"1.10.0",license:"MIT"};
  put("node_modules/"+name+"/package.json",{name,version:"1.10.0",license:"MIT"});
  const original=readFileSync(new URL("../node_modules/"+name+"/"+path,import.meta.url));
  const file=resolve(root,"node_modules",name,path);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,original);
 }
 put("package-lock.json",lock);
 const observed=audit();assert.equal(observed.licenseStatus,"unverified");
 for(const [name,path,bytes,sha256] of cases){
  const row=observed.npm.find(r=>r.name===name);assert.equal(row.installed,"matched-identity");assert.deepEqual(row.notices,[{path,bytes,sha256}]);
 }
 const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)};
 const auditOptions={root,cargoHome:resolve(root,"cargo"),source};
 put("runtime/bin/node","fake executable never invoked");put("runtime/LICENSE","fixture runtime terms");
 const directory=resolve(root,"pinned-notice-artifact");
 stageIndependentAttribution({destination:directory,auditOptions,runtimeOptions:{executable:resolve(root,"runtime/bin/node"),nodeVersion:"22.19.0"}});
 const expectedAudit=createLicenseAudit(auditOptions);
 expectedAudit.npm=expectedAudit.npm.map(r=>({...r,installed:"not-observed",installedLicense:null,notices:[]}));
 const verify=()=>verifyIndependentAttribution({directory,expectedAudit});
 assert.equal(verify().artifactStatus,"verified-source-candidate");
 const manifestPath=resolve(directory,"manifest.json"),before=readFileSync(manifestPath),[name,path,,sha256]=cases[0];
 const originalTextPath=resolve(directory,"texts",sha256+".txt"),originalText=readFileSync(originalTextPath);
 const getRow=m=>m.sourceAudit.npm.find(row=>row.name===name);
 const restore=()=>{writeFileSync(manifestPath,before);writeFileSync(originalTextPath,originalText);};
 const alter=fn=>{const m=JSON.parse(before);fn(m,getRow(m));writeFileSync(manifestPath,JSON.stringify(m));return verify().code;};
 assert.equal(alter((_m,row)=>{row.notices[0].path="THIRD_PARTY_NOTICES/other.txt";}),"pinned-sdk-notice-reference");restore();
 assert.equal(alter((m,row)=>{row.notices=[];m.files=m.files.filter(f=>f.sha256!==sha256);rmSync(originalTextPath);}),"pinned-sdk-notice-reference");restore();
 const forged=Buffer.from("altered notice fixture"),forgedSha=createHash("sha256").update(forged).digest("hex"),forgedText=resolve(directory,"texts",forgedSha+".txt");
 assert.equal(alter((m,row)=>{row.notices=[{path,bytes:forged.length,sha256:forgedSha}];m.files=m.files.filter(f=>f.sha256!==sha256).concat([{path:"texts/"+forgedSha+".txt",sha256:forgedSha,bytes:forged.length}]).sort((a,b)=>a.sha256<b.sha256?-1:a.sha256>b.sha256?1:0);rmSync(originalTextPath);writeFileSync(forgedText,forged);}),"pinned-sdk-notice-reference");
 rmSync(forgedText);restore();
 assert.equal(alter((_m,row)=>{row.notices.push({...row.notices[0]});}),"pinned-sdk-notice-reference");restore();
 assert.equal(verify().artifactStatus,"verified-source-candidate");
 put("node_modules/"+cases[0][0]+"/"+cases[0][1],"wrong notice");
 const changed=audit().npm.find(r=>r.name===cases[0][0]);assert.equal(changed.installed,"not-observed");assert.deepEqual(changed.notices,[]);
});
