import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {parsePeHeader,windowsPortablePath,verifyWindowsPortableRows} from "./independent-windows-native-preassembly.mjs";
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
  const y=readFileSync(new URL("../.github/workflows/independent-checks.yml",import.meta.url),"utf8");
  const job=y.slice(y.indexOf("  windows-native-preassembly:"),y.indexOf("  source-inputs:"));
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
