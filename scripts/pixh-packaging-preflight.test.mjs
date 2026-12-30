import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {inspectPixhPackaging,createBlockedPixhProjections,assertBlockedPixhProjection} from "./pixh-packaging-preflight.mjs";
import {pixhResourceLayoutSha256} from "./pixh-resource-layout.mjs";
const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");
const draft=JSON.parse(read("scripts/fixtures/pixh-release-public-plan.draft.json"));
function key(a,b){
  return Buffer.from("untrusted comment: synthetic fixture\n"+Buffer.concat([Buffer.from("Ed"),Buffer.alloc(8,a),Buffer.alloc(32,b)]).toString("base64")+"\n").toString("base64");
}
const valid={...draft,version:"1.2.3",updaterPublicKey:key(1,2),stableUpdaterPublicKey:key(3,4)};

test("actual locked Tauri schema verifies the four inactive PIXH platform projections, not an installer",()=>{
  const report=inspectPixhPackaging();
  assert.equal(report.configurationStatus,"missing");
  assert.equal(report.projectionStatus,"validated-locked-tauri-schema-inactive-preflight");
  assert.equal(report.releaseStatus,"blocked");
  assert.deepEqual(report.issues.map(i=>i.field),["version","updaterPublicKey","stableUpdaterPublicKey"]);
  assert.equal(report.versionStatus,"missing-placeholder-not-a-release-version");
  assert.equal(report.publicRepositoryVerified,false);assert.equal(report.installerProduced,false);assert.equal(report.buildInvoked,false);
  const lock=JSON.parse(read("package-lock.json"));
  assert.equal(report.schema.cliVersion,lock.packages["node_modules/@tauri-apps/cli"].version);
  assert.equal(report.matrix.length,4);
  assert.deepEqual(report.matrix.map(r=>r.target),["x86_64-pc-windows-msvc","x86_64-unknown-linux-gnu","aarch64-apple-darwin","x86_64-apple-darwin"]);
  for(const row of report.matrix){
    assert.equal(row.schemaValidated,true);assert.equal(row.bundleActive,false);assert.equal(row.updaterConfigured,false);
    assert.equal(row.resourceLayoutSha256,pixhResourceLayoutSha256(row.platform));
    assert.equal(row.packageName,"pixh");
    assert.ok(row.resourceDestinations.includes("resources/server/"));
    assert.ok(row.resourceDestinations.includes("resources/notices/"));
    assert.equal(row.nativeExecutable,row.platform==="windows"?"pixh.exe":"pixh");
    if(row.platform==="macos"){
      assert.equal(row.helper.identifier,"com.ojbkxc.pixh");
      assert.equal(row.nodePath,"resources/PIXH Server.app/Contents/MacOS/node");
    }
  }
  for(const row of createBlockedPixhProjections()){
    assert.equal(row.config.version,"0.0.0");
    assert.equal(row.versionIsPlaceholder,true);
    assert.equal(row.config.identifier,"com.ojbkxc.pixh");
    assert.equal(row.config.mainBinaryName,"pixh");
    assert.deepEqual(row.config.app.security.capabilities.map(c=>[c.identifier,c.local,c.permissions]),[["pixh-public-packaging-blocked",false,[]]]);
    assert.ok(Object.keys(row.config.bundle.resources).every(p=>p.startsWith("resources/pixh-candidate/")));
    assert.equal(row.config.build.beforeBuildCommand,"");
    assert.equal(row.config.build.beforeBundleCommand,"");
    assert.deepEqual(row.config.plugins.updater,{endpoints:[],pubkey:""});
  }
});
test("complete synthetic public input can validate only inactive configuration and never activate signing",()=>{
  const report=inspectPixhPackaging(valid);
  assert.equal(report.configurationStatus,"ready");
  assert.equal(report.projectionStatus,"validated-locked-tauri-schema-inactive-preflight");
  assert.equal(report.releaseStatus,"blocked");assert.equal(report.signingConfigured,false);
  assert.equal(report.signingNamespace.active,false);
  assert.doesNotMatch(JSON.stringify(report),new RegExp(valid.updaterPublicKey.replace(/[.*+?^$\{\}()|[\]\\]/g,"\\$&")));
  assert.ok(createBlockedPixhProjections(valid).every(r=>r.config.version==="1.2.3"&&!r.versionIsPlaceholder));
});
test("public identity must match the owner-selected PIXH draft exactly, no stable/name/feed substitution",()=>{
  for(const change of [
    {productName:"Pi Agent"},{productName:"PIXH (Development)"},{appIdentifier:"com.abcwyc.pi-agent"},{appIdentifier:"com.ojbkxc.pi-agent-independent-dev"},
    {binaryName:"pi-agent-desktop"},{packageName:"other"},{repository:"ojbkxc/pi-agent-desktop"},{repository:"example/other"},
    {updateFeed:"https://github.com/ojbkxc/pi-agent-desktop/releases/latest/download/latest.json"},{tagPrefix:"v"},{version:"0.0.0"},
    {updaterPublicKey:valid.stableUpdaterPublicKey},{privateKey:"NOT_PUBLIC"},
  ]){
    const report=inspectPixhPackaging({...valid,...change});
    assert.equal(report.configurationStatus,"invalid");assert.equal(report.releaseStatus,"blocked");
    assert.equal(report.matrix,undefined);
  }
});
test("rejects schema-valid mixed or active target config, including implicit all-capabilities list",()=>{
  const rows=createBlockedPixhProjections();
  const change=[
    r=>r.config.bundle.active=true,
    r=>r.config.bundle.createUpdaterArtifacts=true,
    r=>r.config.app.security.capabilities=[],
    r=>r.config.app.security.capabilities=["desktop-updater"],
    r=>r.config.app.security.capabilities[0].permissions=["core:default"],
    r=>r.config.plugins.updater.endpoints=[draft.updateFeed],
    r=>r.config.plugins.updater.pubkey=valid.updaterPublicKey,
    r=>r.config.plugins.updater.endpoints=["https://github.com/ojbkxc/pi-agent-desktop/releases/latest/download/latest.json"],
    r=>r.config.build.beforeBuildCommand="npm run desktop:prepare",
    r=>r.config.bundle.resources=["resources/server","resources/node"],
    r=>r.config.bundle.windows.nsis.installerHooks="installer-hooks.nsh",
    r=>r.config.bundle.windows.signCommand="signtool",
    r=>r.config.productName="Pi Agent",
    r=>r.config.mainBinaryName="pi-agent-desktop",
    r=>r.config.identifier="com.abcwyc.pi-agent",
    r=>r.config.extraUnknownProperty=true,
  ];
  for(const mutate of change){const row=structuredClone(rows[0]);mutate(row);assert.throws(()=>assertBlockedPixhProjection(row),/active-or-mixed-projection|tauri-schema-invalid/);}
  const mac=structuredClone(rows[2]);mac.config.bundle.macOS.signingIdentity="-";
  assert.throws(()=>assertBlockedPixhProjection(mac),/active-or-mixed-projection/);
  const helper=structuredClone(rows[2]);helper.helper.identifier="com.abcwyc.pi-agent";
  assert.throws(()=>assertBlockedPixhProjection(helper),/active-or-mixed-projection/);
});
test("build and runtime use the same reserved public identity guard before compatible fallback",()=>{
  const build=read("src-tauri/build.rs"),runtime=read("src-tauri/src/lib.rs"),guard=read("src-tauri/public-release-guard.rs");
  assert.match(build,/contains_reserved_public_identity\(include_str!\("tauri.conf.json"\)\)/);
  assert.match(build,/reserved_base \|\| reserved_overlay \|\| reserved_platform/);
  assert.match(build,/get\("product-name"\)/);assert.match(build,/get\("main-binary-name"\)/);
  assert.match(build,/public_release_guard::reserved_pixh_identity/);
  assert.match(runtime,/public_release_guard::reserved_pixh_identity\(/);
  assert.ok(runtime.indexOf("PIXH public runtime is unavailable")<runtime.indexOf("let packaged_admission"));
  for(const reserved of ["com.ojbkxc.pixh","PIXH","pixh","pixh.exe"])assert.ok(guard.includes('"'+reserved+'"'));
});
test("CLI accepts only explicit bounded public input and never prints signing secrets or complete overlays",()=>{
  const cli=resolve("scripts/pixh-packaging-preflight.mjs");
  const run=(args,input)=>spawnSync(process.execPath,[cli,...args],{encoding:"utf8",input,
    env:{...process.env,TAURI_SIGNING_PRIVATE_KEY:"STABLE_SECRET_SENTINEL",PIXH_RELEASE_SIGNING_PRIVATE_KEY:"PIXH_SECRET_SENTINEL"}});
  const missing=run([],"");
  assert.equal(missing.status,1);assert.equal(JSON.parse(missing.stdout).projectionStatus,"validated-locked-tauri-schema-inactive-preflight");
  const ready=run(["--stdin"],JSON.stringify(valid));
  assert.equal(ready.status,0);assert.equal(JSON.parse(ready.stdout).releaseStatus,"blocked");
  assert.doesNotMatch(ready.stdout+ready.stderr,/STABLE_SECRET_SENTINEL|PIXH_SECRET_SENTINEL|"config":/);
  const invalid=run(["--stdin"],JSON.stringify({...valid,privateKey:"INPUT_SECRET_SENTINEL"}));
  assert.equal(invalid.status,1);assert.equal(JSON.parse(invalid.stdout).configurationStatus,"invalid");
  assert.doesNotMatch(invalid.stdout+invalid.stderr,/INPUT_SECRET_SENTINEL/);
});
