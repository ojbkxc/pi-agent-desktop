import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {launcherManifest,materializerReceipt} from "./independent-packaged-workbench.mjs";
import {verifyPackagedCargoGraph,checkPackagedConfig,packagedCapabilities} from "./independent-packaged-native.mjs";

const makeRow=(mode=0o600)=>({bytes:64,sha256:"a".repeat(64),mode});
const rows=()=>new Map([["resources/server/server.js",makeRow()],["resources/node/node",makeRow(0o700)],["bin/pi-agent-independent-dev",makeRow(0o700)],["resources/server/independent-standalone-network.cjs",makeRow()]]);
test("exact Rust launcher manifest is deterministic, requires both executable modes and guard, never installer",()=>{
  const map=rows(),m=JSON.parse(launcherManifest(map));
  assert.equal(m.scope,"independent-packaged-launch-rehearsal");
  assert.equal(m.releaseStatus,"blocked");
  assert.equal(m.installerVerified,false);assert.equal(m.signedVerified,false);assert.equal(m.updateFeedConfigured,false);
  assert.deepEqual(m.inventory.map(x=>x.path),[...map.keys()].sort());
  assert.deepEqual(launcherManifest(new Map([...map].reverse())),launcherManifest(map));
  for(const key of map.keys()){const broken=rows();broken.delete(key);assert.throws(()=>launcherManifest(broken),/manifest-bound/);}
  assert.throws(()=>launcherManifest(rows().set("resources/server/server.js",makeRow(0o666))),/manifest-bound/);
  assert.throws(()=>launcherManifest(rows().set("resources/node/node",makeRow(0o600))),/manifest-bound/);
});
test("actual compiler metadata must resolve only the exact dedicated root feature, not team-store",()=>{
  const meta={packages:[{id:"desktop",name:"pi-agent-desktop",version:"0.9.4"},{id:"launcher",name:"independent-launcher",version:"0.1.0"},{id:"store",name:"team-store",version:"0.1.0"}],
    resolve:{root:"desktop",nodes:[{id:"desktop",features:["independent-packaged-launch-rehearsal"]},{id:"launcher",features:[]}]}};
  assert.equal(verifyPackagedCargoGraph(meta).packages,2);
  const mixed=structuredClone(meta);mixed.resolve.nodes[0].features.push("independent-query-probe");
  assert.throws(()=>verifyPackagedCargoGraph(mixed),/features/);
  const store=structuredClone(meta);store.resolve.nodes.push({id:"store",features:[]});
  assert.throws(()=>verifyPackagedCargoGraph(store),/features/);
  const missing=structuredClone(meta);missing.resolve.nodes.pop();assert.throws(()=>verifyPackagedCargoGraph(missing),/features/);
});
test("packaged receipt observer reads actual production UI, never rewrites document title or uses debug authority",async()=>{
  const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
  const native=await readFile(new URL("../src-tauri/src/combined_workbench_probe.rs",import.meta.url),"utf8");
  for(const required of ["get_desktop_api_token","/api/sessions","/api/updates?refresh=1",".sidebar-project-tree",".chat-input-textarea","combined-assistant","report_independent_packaged_workbench_receipt","report_independent_packaged_workbench_phase","real-independent-packaged-workbench","quit_app"])assert.ok(observer.includes(required),required);
  assert.doesNotMatch(observer,/document\.title\s*=|report_independent_combined_|innerHTML|createElement|submit\(/);
  assert.match(native,/packaged_window_admitted\(&webview, true\)/);
  assert.match(native,/serialized\.len\(\) > 1024/);
  assert.match(native,/phase\.len\(\) > 64/);
  assert.match(native,/read_lock_pid/);
});
test("only the exact dedicated launcher capability grants the two fixed receipt IPC commands",async()=>{
  const json=async path=>JSON.parse(await readFile(new URL("../src-tauri/"+path,import.meta.url),"utf8"));
  const overlay=await json("tauri.independent.packaged-rehearsal.conf.json");
  assert.equal(checkPackagedConfig(overlay),true);
  assert.deepEqual(overlay.app.security.capabilities,packagedCapabilities);
  for(const file of ["tauri.conf.json","tauri.independent.dev.conf.json","tauri.independent.nonprobe.conf.json"]){
    const config=await json(file);
    assert.ok(!config.app.security.capabilities.includes("independent-packaged-workbench-receipt"));
    assert.throws(()=>checkPackagedConfig(config),/receipt-capability/);
  }
  const cap=await json("capabilities/independent-packaged-workbench-receipt.json");
  assert.deepEqual(cap.windows,["main"]);assert.deepEqual(cap.remote.urls,["http://127.0.0.1:30142/*"]);
  assert.deepEqual(cap.permissions,["allow-report-independent-packaged-workbench-receipt","allow-report-independent-packaged-workbench-phase"]);
  const permission=await readFile(new URL("../src-tauri/permissions/independent-packaged-workbench-receipt.toml",import.meta.url),"utf8");
  assert.deepEqual([...permission.matchAll(/commands\.allow\s*=\s*\["([^"]+)"\]/g)].map(match=>match[1]),["report_independent_packaged_workbench_receipt","report_independent_packaged_workbench_phase"]);
  const build=await readFile(new URL("../src-tauri/build.rs",import.meta.url),"utf8");
  assert.match(build,/packaged_feature != packaged_capability/);
  const title=await readFile(new URL("../lib/document-title.ts",import.meta.url),"utf8");
  assert.match(title,/new MutationObserver\(sync\)/);
  assert.match(title,/doc\.title = title/);

});

test("native private materializer receipts bind operation, byte inventory and manifest, not an installer",()=>{
  const manifestSha256="c".repeat(64);
  assert.deepEqual(materializerReceipt({operation:"install",manifestSha256,files:5,bytes:128}),{
    schemaVersion:1,scope:"private-independent-development-materializer",status:"installed",manifestSha256,files:5,bytes:128});
  assert.deepEqual(materializerReceipt({operation:"remove",manifestSha256}),{
    schemaVersion:1,scope:"private-independent-development-materializer",status:"removed",manifestSha256});
  for(const op of ["upgrade","uninstall-anywhere",""])assert.throws(()=>materializerReceipt({operation:op,manifestSha256}),/receipt-arguments/);
  assert.throws(()=>materializerReceipt({operation:"install",manifestSha256,files:0,bytes:128}),/receipt-arguments/);
});
test("native CLI is feature-only, fixed paired source path, and cannot take a destination argument",async()=>{
  const native=await readFile(new URL("../src-tauri/src/lib.rs",import.meta.url),"utf8");
  const install=await readFile(new URL("../src-tauri/crates/independent-launcher/src/install.rs",import.meta.url),"utf8");
  const candidate=await readFile(new URL("./independent-packaged-workbench.mjs",import.meta.url),"utf8");
  assert.match(native,/cfg\(feature = "independent-packaged-launch-rehearsal"\)/);
  assert.match(native,/independent_launcher::install::run_materializer_current_process\(\)/);
  assert.match(install,/args.len\(\) != 2/);
  assert.match(install,/strip_prefix\(SOURCE_PREFIX\)/);
  assert.match(install,/format!\("\{TARGET_PREFIX\}\{suffix\}"\)/);
  assert.match(candidate,/await invoke\("remove",\{refusal:"unadmitted-file-set"\}\)/);
  assert.match(candidate,/runtimeOutputDeletedToPass:false/);
});
