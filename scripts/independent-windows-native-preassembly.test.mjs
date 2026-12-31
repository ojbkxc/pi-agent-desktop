import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {parsePeHeader,windowsPortablePath,verifyWindowsPortableRows,expectedWindowsArchiveRows,planWindowsCandidateRows,planWindowsDormantOwnedCandidate} from "./independent-windows-native-preassembly.mjs";
import {PINNED_AGENT_SESSION_SHA256} from "./fixtures/pinned-owned-queue-sdk-overlay.mjs";
import {OVERLAY_NATIVE_AGENT_SESSION_SHA256} from "./fixtures/pinned-owned-native-queue-sdk-overlay.mjs";
import {PINNED_CORE_SHA256,OVERLAY_CORE_SHA256} from "./fixtures/pinned-owned-native-queue-core-overlay.mjs";
import {independentIdentifier} from "./independent-dev.mjs";
const digest=b=>createHash("sha256").update(b).digest("hex");
function pe(){
  const b=Buffer.alloc(512),o=128;b.writeUInt16LE(0x5a4d,0);b.writeUInt32LE(o,0x3c);
  b.writeUInt32LE(0x4550,o);b.writeUInt16LE(0x8664,o+4);b.writeUInt16LE(4,o+6);b.writeUInt16LE(240,o+20);b.writeUInt16LE(2,o+22);
  b.writeUInt16LE(0x20b,o+24);b.writeUInt16LE(3,o+24+68);b.writeUInt32LE(16,o+24+108);return b;
}
test("exact PE32+ amd64 executable parser distinguishes console debug and certificate metadata, never signature verification",()=>{
  assert.deepEqual(parsePeHeader(pe()),{machine:"amd64",format:"PE32+",subsystem:"windows-console",certificateTablePresent:false,authenticodeVerified:false});
  const signed=pe();signed.writeUInt32LE(4096,128+24+112+4*8);signed.writeUInt32LE(512,128+24+112+4*8+4);
  assert.equal(parsePeHeader(signed).certificateTablePresent,true);assert.equal(parsePeHeader(signed).authenticodeVerified,false);
  for(const mutate of [b=>b.writeUInt16LE(0x14c,132),b=>b.writeUInt16LE(0,150),b=>b.writeUInt16LE(1,128+24+68),b=>b.writeUInt32LE(0xfffffff0,0x3c),b=>b.writeUInt32LE(123,128+24+112+4*8)]){const b=pe();mutate(b);assert.throws(()=>parsePeHeader(b),/windows-native-preassembly-pe/);}
});
test("portable byte rows reject all path/device/case aliases and ancestor collisions",()=>{
  const row=path=>({path,bytes:3,sha256:digest("abc")});
  for(const path of ["../a","C:/x","a\\b","resources/AUX.txt","COM1","LPT².foo","a. ","x/.npmrc","x/.pi/foo","a/auth.json","a/x:alt"])assert.equal(windowsPortablePath(path),false,path);
  assert.equal(windowsPortablePath("resources/node/node_modules/npm/a b.js"),true);
  assert.equal(verifyWindowsPortableRows([row("a"),row("b/c")]).files,2);
  for(const rows of [[row("x/A"),row("X/b")],[row("a"),row("a/b")],[row("a"),row("a")],[row("resources/NUL.json")]])assert.throws(()=>verifyWindowsPortableRows(rows),/windows-native-preassembly-/);
});
test("private Windows CI compiles actual host and archives only isolated probe; no installer/signing/public claims",()=>{
  const y=readFileSync(new URL("../.github/workflows/independent-windows.yml",import.meta.url),"utf8");
  const job=y.slice(y.indexOf("  windows-native-preassembly:"));
  assert.match(job,/runs-on: windows-latest/);assert.match(job,/targets: x86_64-pc-windows-msvc/);
  assert.match(job,/cargo fetch --manifest-path src-tauri\/Cargo.toml --locked --target x86_64-pc-windows-msvc/);
  assert.match(job,/node scripts\/independent-windows-native-preassembly\.mjs/);
  assert.ok(job.indexOf("node scripts/independent-windows-native-preassembly.mjs")<job.indexOf("npm ci"));
  assert.match(job,/node scripts\/independent-standalone-trace\.mjs --windows-x64-private/);
  assert.match(job,/GIT_CONFIG_KEY_0: core.autocrlf/);
  assert.doesNotMatch(job,/tauri build|signing_private_key|publish-release|msiexec/i);
  const script=readFileSync(new URL("./independent-windows-native-preassembly.mjs",import.meta.url),"utf8");
  assert.match(script,/--no-default-features/);assert.match(script,/--message-format=json/);
  assert.match(script,/ZipArchiveMode\]::Create/);assert.match(script,/FileMode\]::CreateNew/);
  assert.match(script,/actualNativeWindowsWebViewLaunched:false/);assert.match(script,/execution\.actualNativeWindowsWebViewLaunched=execution\.nativeCustody\.webViewVerified/);assert.match(script,/windowsNative:\{nativePath:join\(extracted,binaryRel\),nativeProof:native\}/);assert.match(script,/appOwnedWindowsServerLaunched:false/);
  assert.match(script,/PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL:"1"/);
});

test("offline version tools have separate HOME and guarded native profile is checked after every phase",()=>{
  const script=readFileSync(new URL("./independent-windows-native-preassembly.mjs",import.meta.url),"utf8");
  assert.match(script,/runtimeRoot=independentDataRoot\(versionHome\)/);
  assert.match(script,/probeEnv=\{\.\.\.runtimeEnv/);
  assert.match(script,/profileSnapshot\("prepared"\)/);
  assert.match(script,/await unchanged\("node-version"\)/);
  assert.match(script,/await unchanged\(cli\+"-version"\)/);
  assert.match(script,/await unchanged\(c\.name\)/);
  assert.match(script,/entryClass:known\.has\(entry\.name\)\?entry\.name:"other"/);
  assert.match(script,/throw fail\("unexpected-profile-output"\)/);
});

test("downloaded portable receipt reconstructs exact original private manifest and rejects cross-run or mutated membership",()=>{
  const source={status:"clean",commit:"a".repeat(40),tree:"b".repeat(40)},run={runId:"123",attempt:"2"};
  const row=(path,body)=>({path,bytes:Buffer.byteLength(body),sha256:digest(body)});
  const payload=[row("bin/pi-agent-independent-dev.exe","native"),row("metadata/development-config.json","config"),row("resources/node/node.exe","node")];
  const manifest={schemaVersion:1,scope:"actual-windows-private-portable-preassembly-not-installer",source,run,platform:"win32",architecture:"x64",identifier:independentIdentifier,nodeVersion:"22.19.0",native:{bytes:payload[0].bytes,sha256:payload[0].sha256},node:{bytes:payload[2].bytes,sha256:payload[2].sha256},configSha256:payload[1].sha256,payload,layout:verifyWindowsPortableRows(payload),fullNextSdkWindowsPayload:false,appOwnedLauncherSupported:false,systemInstallerVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const expected=[...payload,row("manifest.json",JSON.stringify(manifest)+"\n")].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  const receipt={...manifest,archive:{bytes:1,sha256:digest("z")},archiveInventory:verifyWindowsPortableRows(expected),execution:{nativeCustody:{webViewVerified:true},actualNativeWindowsWebViewLaunched:true,appOwnedWindowsServerLaunched:false,packageInstallPerformed:false},actualNativePeCompiled:true,actualPrivateZipBuilt:true,actualZipExtracted:true,exactExtractedBytesVerified:true,ntfsOrdinaryTreeVerified:true,privateScratchRemoved:true,systemInstallationPerformed:false,signedVerified:false,nativeV2Supported:false};
  assert.deepEqual(expectedWindowsArchiveRows(JSON.parse(JSON.stringify(receipt)),source,run),expected);
  assert.throws(()=>expectedWindowsArchiveRows(receipt,source,{...run,attempt:"1"}),/readback-source-run/);
  assert.throws(()=>expectedWindowsArchiveRows(receipt,{...source,commit:"c".repeat(40)},run),/readback-source-run/);
  for(const mutate of [r=>{r.payload[0].bytes++;},r=>{r.payload.push(r.payload[0]);},r=>{r.payload[0].path="../native.exe";},r=>{r.archiveInventory.inventorySha256="a".repeat(64);},r=>{r.execution.appOwnedWindowsServerLaunched=true;},r=>{r.releaseStatus="ready";},r=>{r.nativeV2Supported=true;}]){const value=structuredClone(receipt);mutate(value);assert.throws(()=>expectedWindowsArchiveRows(value,source,run),/windows-native-preassembly-/);}
});
test("Windows exact archive transport is same-run and readback precedes application dependency install",()=>{
  const y=readFileSync(new URL("../.github/workflows/independent-windows.yml",import.meta.url),"utf8"),job=y.slice(y.indexOf("  windows-native-preassembly:"));
  const marker="name: independent-windows-native-payload-${{ github.run_attempt }}";
  const upload=job.indexOf(marker),download=job.lastIndexOf(marker),verify=job.indexOf("node scripts/independent-windows-native-preassembly.mjs --readback");
  assert.ok(upload>=0&&download>upload&&verify>download&&job.indexOf("npm ci")>verify);assert.doesNotMatch(job,/run-id:|github-token:|continue-on-error:/);
  const script=readFileSync(new URL("./independent-windows-native-preassembly.mjs",import.meta.url),"utf8");
  assert.ok(script.indexOf("await copyRow(archive,payloadDir")>script.indexOf('throw fail("post-probe-mutation")'));assert.match(script,/if\(-not \$ReadbackOnly\)\{/);assert.match(script,/entry-overflow/);
});

test("private physical Windows union uses exact names and hashes, rejects ambiguity",()=>{
  const row=(path,body="x")=>({path,bytes:Buffer.byteLength(body),sha256:digest(body)});
  const native=[row("bin/pi-agent-independent-dev.exe"),row("resources/node/node.exe"),row("manifest.json")];
  const trace=[row("server.js"),row("public/icon.svg")];
  const asset=(path,destination,body)=>({...row(path,body),destination});
  const assets=[asset("public/icon.svg","resources/server/public/icon.svg","x"),asset("next-static/chunks/file.js","resources/server/.next-desktop/static/chunks/file.js","static")];
  const plan=planWindowsCandidateRows(native,trace,assets);
  assert.equal(plan.identicalOverlap,1);assert.equal(plan.inventory.files,6);assert.deepEqual(plan.rows.map(r=>r.path),["bin/pi-agent-independent-dev.exe","manifest.json","resources/node/node.exe","resources/server/.next-desktop/static/chunks/file.js","resources/server/public/icon.svg","resources/server/server.js"]);
  for(const [n,t,a] of [[native,trace,[asset("public/icon.svg","resources/server/public/icon.svg","bad")]], [native,trace,[asset("public/Icon.svg","resources/server/public/Icon.svg","x")]], [native,trace,[asset("public/icon.svg","resources/server/../icon.svg","x")]], [[...native,row("resources/Server/x")],trace,assets], [native,[...trace,row("public")],assets], [native,trace,[...assets,assets[0]]], [native,trace,[asset("next-static/../escape","resources/server/.next-desktop/static/../escape","x")]]])assert.throws(()=>planWindowsCandidateRows(n,t,a),/windows-native-preassembly-/);
});
test("physical candidate consumes retained verified native tree only after fresh standalone readback",()=>{
  const native=readFileSync(new URL("./independent-windows-native-preassembly.mjs",import.meta.url),"utf8");
  assert.match(native,/await rename\(extracted,join\(retained,"tree"\)\)/);assert.match(native,/verifiedTreeRetained:true/);assert.match(native,/await inventory\(candidate\),plan\.rows/);assert.match(native,/nativeExecutionPerformed:false/);
  const trace=readFileSync(new URL("./independent-standalone-trace.mjs",import.meta.url),"utf8");
  assert.ok(trace.indexOf("await assembleWindowsPrivateCandidate(")>trace.indexOf("const afterReadback=await readback(execution)"));assert.match(trace,/if\(platform==="win32"\)\{/);
});

test("Windows Job custody remains feature-only; native workbench is compile-only",()=>{
  const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");
  const y=read(".github/workflows/independent-windows.yml"),job=y.slice(y.indexOf("  windows-native-preassembly:"));
  const cfg=read("src-tauri/crates/independent-launcher/Cargo.toml"),code=read("src-tauri/crates/independent-launcher/src/windows_job.rs"),test=read("src-tauri/crates/independent-launcher/tests/windows_job_custody.rs");
  const linux=read("src-tauri/crates/independent-launcher/src/lib.rs"),tauri=read("src-tauri/Cargo.toml"),inventory=read("scripts/independent-release-inventory.mjs");
  assert.match(cfg,/required-features = \["windows-custody-rehearsal"\]/);
  assert.match(test,/cfg\(all\(target_os = "windows", target_arch = "x86_64"\)\)/);
  assert.match(code,/CreateJobObjectW\(ptr::null\(\), ptr::null\(\)\)/);
  assert.match(code,/actual\.basic\.flags != KILL_ON_JOB_CLOSE/);
  assert.match(code,/fn query<T: JobInfo>/);
  assert.match(code,/fn exact_initial_member/);
  const spawnIndex=code.indexOf("pub(crate) mod spawned_fixture {");
  assert.ok(spawnIndex>0);assert.match(code.slice(0,spawnIndex),/#\[cfg\(any\(test,\s*feature\s*=\s*"windows-native-workbench-rehearsal"\)\)\]\s*#\[allow\(dead_code\)\]\s*$/);
  assert.doesNotMatch(code.slice(0,spawnIndex),/fn CreateProcessW|OpenProcess\(|Command::new/);
  const fixture=code.slice(spawnIndex);
  assert.doesNotMatch(fixture,/OpenProcess\(|Command::new|CREATE_BREAKAWAY_FROM_JOB/);
  assert.match(fixture,/--exact windows_job::spawned_fixture::fixed_custody_child --ignored --nocapture --test-threads=1/);
  assert.match(fixture,/CREATE_SUSPENDED\s*\|\s*DETACHED_PROCESS\s*\|\s*CREATE_UNICODE_ENVIRONMENT/);
  assert.match(fixture,/ptr::null\(\),\s*ptr::null\(\),\s*0,\s*CREATE_SUSPENDED/);
  assert.match(fixture,/explicit_environment\(temp\)/);
  assert.match(fixture,/job\s*\.admit_suspended\(child\)/);
  assert.match(fixture,/\.stop_and_confirm\(&owned\.child\)/);
  assert.match(fixture,/assert_eq!\(code,\s*127\)/);
  assert.doesNotMatch(tauri,/windows-custody-rehearsal/);assert.match(tauri,/independent-windows-workbench-rehearsal = \["dep:independent-launcher",\s*"independent-launcher\/windows-native-workbench-rehearsal"\]/);
  assert.match(linux,/#!\[cfg\(all\(target_os = "linux", target_arch = "x86_64"\)\)\]/);
  assert.match(job,/--target x86_64-pc-windows-msvc --no-default-features --features windows-custody-rehearsal --test windows_job_custody/);
  assert.match(job,/windows-private-job-v1: unnamed kill-on-close job and empty membership verified; no child launched/);
  assert.match(job,/PI_WINDOWS_JOB_CHILD_FIXTURE:\s*"1"/);
  assert.match(job,/windows-private-job-v2: fixed suspended child admitted before resume, exact live membership, explicit env, owned termination and clean root verified/);
  assert.ok(job.includes('test result: ok\\. 3 passed; 0 failed; 1 ignored'));
  assert.ok(job.indexOf("--test windows_job_custody")<job.indexOf("Compile nonprobe Windows PE"));
  for(const path of ["src-tauri/crates/independent-launcher/src/windows_job.rs","src-tauri/crates/independent-launcher/tests/windows_job_custody.rs"])assert.ok(inventory.includes(path),path);
});

test("Windows candidate Rust snapshot admission remains test-only and binds actual same-run bytes",()=>{
  const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");
  const cfg=read("src-tauri/crates/independent-launcher/Cargo.toml"),rust=read("src-tauri/crates/independent-launcher/src/windows_admission.rs"),wrapper=read("src-tauri/crates/independent-launcher/tests/windows_admission.rs"),tauri=read("src-tauri/Cargo.toml"),inventory=read("scripts/independent-release-inventory.mjs");
  assert.match(cfg,/required-features = \["windows-admission-rehearsal"\]/);assert.match(wrapper,/cfg\(all\(target_os = "windows", target_arch = "x86_64"\)\)/);
  assert.doesNotMatch(tauri,/windows-admission-rehearsal/);assert.doesNotMatch(rust,/CreateProcessW|Command::new|ResumeThread|OpenProcess\(/);
  for(const marker of ["CompareStringOrdinal","GetFileInformationByHandle","GetVolumeInformationByHandleW",".share_mode(1)","windows-admission-case-collision","windows-admission-file-link","windows-admission-proof-binding","actual_same_run_windows_candidate","pi-compatible-standalone-not-owned-sdk"])assert.ok(rust.includes(marker),marker);
  for(const path of ["src-tauri/crates/independent-launcher/src/windows_admission.rs","src-tauri/crates/independent-launcher/tests/windows_admission.rs"])assert.ok(inventory.includes(path),path);
  const source=read("scripts/independent-windows-native-preassembly.mjs");
  assert.ok(source.indexOf('manifestName="windows-launch-admission.json"')>source.indexOf('throw fail("candidate-byte-set")'));
  assert.match(source,/scripts\/independent-standalone-network\.cjs/);assert.match(source,/PI_WINDOWS_ADMISSION_MANIFEST_SHA:manifestSha/);assert.match(source,/PI_WINDOWS_ADMISSION_GUARD_SHA:guard\.sha256/);
  assert.match(source,/"--ignored","--exact","actual_same_run_candidate_lease_child"/);assert.match(source,/markerCount!==1/);
  assert.match(source,/immutableLaunchLeaseVerified:false,alternateStreamsVerified:true,heldOrdinaryStreamLeaseVerified:true,treeRecheckedAcrossSyntheticChild:true/);assert.match(source,/ownedServerEnabled:false/);
  const y=read(".github/workflows/independent-windows.yml"),job=y.slice(y.indexOf("  windows-native-preassembly:"));
  assert.match(job,/PI_WINDOWS_ADMISSION_FIXTURE:\s*"1"/);assert.match(job,/--features windows-admission-rehearsal --test windows_admission/);assert.ok(job.includes('test result: ok\\. 2 passed; 0 failed; 1 ignored'));assert.ok(job.indexOf("--test windows_admission")<job.indexOf("Compile nonprobe Windows PE"));
});

test("same-run held ordinary stream lease and ADS refusal stay private and bounded",()=>{
 const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");
 const rust=read("src-tauri/crates/independent-launcher/src/windows_admission.rs"),wrapper=read("src-tauri/crates/independent-launcher/tests/windows_lease_custody.rs"),cfg=read("src-tauri/crates/independent-launcher/Cargo.toml"),tauri=read("src-tauri/Cargo.toml"),source=read("scripts/independent-windows-native-preassembly.mjs"),inventory=read("scripts/independent-release-inventory.mjs"),workflow=read(".github/workflows/independent-windows.yml");
 for(const marker of ["GetFileInformationByHandleEx","FILE_FLAG_DELETE_ON_CLOSE","MAX_LEASE_HANDLES","hash_held_file","reject_named_streams","same_directory_identity","prove_critical_write_denial"])assert.ok(rust.includes(marker),marker);
 assert.match(cfg,/required-features = \["windows-lease-rehearsal"\]/);assert.doesNotMatch(tauri,/windows-lease-rehearsal/);
 assert.match(wrapper,/run_fixed_child_with_ready/);assert.match(wrapper,/admission\s*\.revalidate\(\)/);
 assert.match(source,/leaseMarkerCount!==1/);assert.match(source,/PI_WINDOWS_JOB_CHILD_FIXTURE:"1"/);assert.match(source,/candidateExecutableExecuted:true,candidateNodeExecuted:true,nativeTestParentOwnedCompatibleServerVerified:true,actualNativeAppOwnedServer:false,compatibleStandaloneOnly:true/);assert.match(source,/serverMarkerCount!==1/);assert.match(source,/PI_WINDOWS_CANDIDATE_SERVER:"1"/);
 assert.ok(inventory.includes("src-tauri/crates/independent-launcher/tests/windows_lease_custody.rs"));assert.match(workflow,/windows-private-admission-v2: held ordinary streams deny incompatible writes/);
});

test("native test parent executes only fixed compatible candidate Node with actual listener ownership",()=>{
 const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8"),job=read("src-tauri/crates/independent-launcher/src/windows_job.rs"),admission=read("src-tauri/crates/independent-launcher/src/windows_admission.rs"),wrapper=read("src-tauri/crates/independent-launcher/tests/windows_lease_custody.rs"),source=read("scripts/independent-windows-native-preassembly.mjs");
 assert.match(job,/GetExtendedTcpTable/);assert.match(job,/BCryptGenRandom/);assert.match(job,/run_compatible_candidate_server/);assert.match(job,/PI_INDEPENDENT_STRICT_LOOPBACK/);assert.match(job,/PI_OFFLINE/);assert.match(job,/windows-candidate-foreign-listener/);assert.match(job,/windows-candidate-identity-mismatch/);assert.match(admission,/prepare_compatible_runtime_clone/);assert.match(wrapper,/native_parent_protocol_self_check/);assert.match(wrapper,/runtime\.finish\(\)/);assert.match(source,/serverMarkerCount!==1/);assert.match(source,/actualNativeAppOwnedServer:false/);assert.match(source,/immutableLaunchLeaseVerified:false/);
});

test("dormant Windows owned union admits only exact three pinned transforms and identical ordinary overlaps",()=>{
  const prefix="resources/server/node_modules/",paths=["@earendil-works/pi-coding-agent/package.json","@earendil-works/pi-coding-agent/dist/core/agent-session.js","@earendil-works/pi-agent-core/dist/agent.js"].map(p=>prefix+p);
  const original=[{bytes:12,sha256:"ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f"},{bytes:14,sha256:PINNED_AGENT_SESSION_SHA256},{bytes:16,sha256:PINNED_CORE_SHA256}];
  const rewritten={bytes:11,sha256:"016810de9087074b501a5b843ba13920e1cf966633672095d136944a26b100f5"};
  const replacement=[original[0],{bytes:18,sha256:OVERLAY_NATIVE_AGENT_SESSION_SHA256},{bytes:20,sha256:OVERLAY_CORE_SHA256}];
  const row=(path,text)=>({path,bytes:Buffer.byteLength(text),sha256:digest(text)});
  const base=[row("resources/server/server.js","server"),{path:paths[0],...original[0]},{path:paths[1],...original[1]}];
  const stage=paths.map((path,i)=>({path,sourcePath:path.slice("resources/server/".length),original:original[i],staged:i===0?rewritten:original[i],transform:i===0?"sdk-bundle-entry-rewrite":null}));
  const added=row(prefix+"dependency/index.js","dependency");
  stage.push({path:added.path,sourcePath:added.path.slice("resources/server/".length),original:{bytes:added.bytes,sha256:added.sha256},staged:{bytes:added.bytes,sha256:added.sha256},transform:null});
  const plan=planWindowsDormantOwnedCandidate(base,stage,replacement);
  assert.equal(plan.inventory.files,5);assert.equal(plan.changes.length,3);
  for(let i=0;i<paths.length;i++)assert.deepEqual(plan.rows.find(r=>r.path===paths[i]),{path:paths[i],...replacement[i]});
  assert.equal(plan.copies.filter(r=>r.origin==="transform").length,3);assert.equal(plan.copies.find(r=>r.path===added.path).origin,"stage");
  for(const bad of [
    ()=>planWindowsDormantOwnedCandidate([...base,row(added.path,"foreign")],stage,replacement),
    ()=>planWindowsDormantOwnedCandidate([...base,row(prefix+"Dependency/other.js","case")],stage,replacement),
    ()=>planWindowsDormantOwnedCandidate([...base,row("windows-launch-admission.json","forbidden")],stage,replacement),
    ()=>planWindowsDormantOwnedCandidate(base,[...stage,stage[0]],replacement),
    ()=>planWindowsDormantOwnedCandidate(base,stage.slice(1),replacement),
    ()=>planWindowsDormantOwnedCandidate(base,stage,[replacement[0],replacement[1],{...replacement[2],sha256:digest("wrong")}]),
  ])assert.throws(bad,/windows-native-preassembly-/);
});
