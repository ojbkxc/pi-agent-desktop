import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { checkNonprobeConfig,checkCargoGraph,parseNativeLinkage,createNonprobeFixture,deniedProbeCommands,nonprobePageScript } from "./independent-native-nonprobe.mjs";

test("nonprobe overlay has only non-debug capability groups and zero build features",()=>{
  const config=JSON.parse(readFileSync(new URL("../src-tauri/tauri.independent.nonprobe.conf.json",import.meta.url),"utf8"));
  assert.equal(checkNonprobeConfig(config),true);
  config.app.security.capabilities.push("independent-team-probe");
  assert.throws(()=>checkNonprobeConfig(config),/config/);
  const graph={resolve:{root:"root",nodes:[{id:"root",features:[]},{id:"domain",features:["wire"]}]},packages:[{id:"root",name:"pi-agent-desktop",version:"0.9.4"},{id:"domain",name:"team-domain",version:"0.1.0"}]};
  assert.equal(checkCargoGraph(graph).teamStoreResolved,false);
  graph.resolve.nodes.push({id:"store",features:[]});graph.packages.push({id:"store",name:"team-store",version:"0.1.0"});
  assert.throws(()=>checkCargoGraph(graph),/cargo-features/);
});
test("direct ELF linkage parser rejects path injection and RPATH/RUNPATH, not a transitive library audit",()=>{
  const dynamic=["libgtk-3.so.0","libwebkit2gtk-4.1.so.0","libc.so.6"].map(name=>"0x0001 (NEEDED) Shared library: ["+name+"]").join("\n");
  const programs="[Requesting program interpreter: /lib64/ld-linux-x86-64.so.2]";
  assert.equal(parseNativeLinkage(dynamic,programs).transitiveLibrariesVerified,false);
  assert.throws(()=>parseNativeLinkage(dynamic+"\n(RUNPATH) Library runpath: [/tmp]",programs),/rpath/);
  assert.throws(()=>parseNativeLinkage(dynamic.replace("libgtk-3.so.0","/tmp/libgtk-3.so.0"),programs),/linkage/);
  assert.throws(()=>parseNativeLinkage(dynamic,"[Requesting program interpreter: /tmp/loader]"),/linkage/);
});
test("actual HTTP negative fixture binds exact debug denial list and instance, rejects partial/fake receipt",async t=>{
  const token=randomBytes(32).toString("hex"),instance=randomBytes(32).toString("hex");
  let verified=0;
  const {server,state}=createNonprobeFixture({token,instance,verifyLock:async()=>{verified++;}});
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.closeAllConnections();return new Promise(resolve=>server.close(resolve));});
  const url="http://127.0.0.1:"+server.address().port;
  assert.equal((await fetch(url+"/api/desktop/identity")).headers.get("x-pi-desktop-instance"),instance);
  await fetch(url+"/");
  const submit=(denied,secret=token)=>fetch(url+"/nonprobe-result",{method:"POST",headers:{"x-pi-desktop-token":secret},body:JSON.stringify({denied})});
  assert.equal((await submit(deniedProbeCommands,"wrong")).status,403);
  assert.equal(verified,0);
  assert.equal((await submit(deniedProbeCommands)).status,204);
  assert.equal(verified,1);assert.equal(state.receipt,true);
  assert.equal((await submit(deniedProbeCommands)).status,403);
  assert.match(nonprobePageScript,/not allowed\|denied by acl/);
  assert.doesNotMatch(nonprobePageScript,/console\.log/);
});
