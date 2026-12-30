import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {launcherManifest} from "./independent-packaged-workbench.mjs";
import {verifyPackagedCargoGraph} from "./independent-packaged-native.mjs";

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
test("packaged native observer reads actual production UI and uses no new debug IPC or fake HTML",async()=>{
  const observer=await readFile(new URL("../src-tauri/src/packaged_workbench_observer.js",import.meta.url),"utf8");
  const native=await readFile(new URL("../src-tauri/src/combined_workbench_probe.rs",import.meta.url),"utf8");
  for(const required of ["get_desktop_api_token","/api/sessions","/api/updates?refresh=1",".sidebar-project-tree",".chat-input-textarea","combined-assistant","INDEPENDENT_PACKAGED_WORKBENCH_VERIFIED_V1"])assert.ok(observer.includes(required),required);
  assert.doesNotMatch(observer,/report_independent_|innerHTML|createElement|submit\(/);
  assert.match(native,/window\.url\(\)\.is_ok_and\(\|url\| exact_url\(&url, true\)\)/);
  assert.match(native,/crate::shell::quit_application\(window\.app_handle\(\)\)/);
});
