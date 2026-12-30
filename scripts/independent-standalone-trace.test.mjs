import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { inventoryStandaloneTrace, rehearsalEnvironment, standaloneProducerPlatform } from "./independent-standalone-trace.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "independent-trace-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path, bytes) => {
    const file = join(root, path); await mkdir(dirname(file), { recursive: true }); await writeFile(file, bytes);
  };
  const pair = async (path, bytes) => { await put(path, bytes); await put(`.next-desktop/standalone/${path}`, bytes); };
  await put("package-lock.json", JSON.stringify({ packages: { "node_modules/dependency": { version: "1.0.0" } } }));
  await pair("package.json", "{}");
  await pair("node_modules/dependency/package.json", '{"name":"dependency","version":"1.0.0"}');
  await pair("node_modules/dependency/index.js", "export {};");
  await pair(".next-desktop/server/app.js", "generated source output");
  await pair("lib/source.json", "tracked data");
  await put(".next-desktop/standalone/server.js", "Next generated launcher");
  return { root, put, options: { root, source: { status: "clean" }, tracked: new Set(["package.json", "lib/source.json"]) } };
}

test("actual trace inventory distinguishes tracked, generated, locked copies and validates byte identity", async t => {
  const { options } = await fixture(t);
  const first = await inventoryStandaloneTrace(options), second = await inventoryStandaloneTrace(options);
  assert.deepEqual(first, second);
  assert.equal(first.scan.files, 6);
  assert.equal(first.releaseStatus, "blocked");
  assert.deepEqual(first.packages, [{ path: "node_modules/dependency", version: "1.0.0", name: "dependency" }]);
  assert.equal(first.files.find(x => x.path === "server.js").origin, "next-generated-standalone-entry");
  assert.equal(first.files.find(x => x.path === "lib/source.json").origin, "tracked-project-source-copy");
});

test("rejects changed output, untracked project file, unlocked package and linked entries", async t => {
  const { root, put, options } = await fixture(t);
  const staged = ".next-desktop/standalone/";
  await put(`${staged}node_modules/dependency/index.js`, "changed");
  await assert.rejects(inventoryStandaloneTrace(options), /differs from admitted original/);
  await put(`${staged}node_modules/dependency/index.js`, "export {};");
  await put(`${staged}local.txt`, "untracked canary");
  await assert.rejects(inventoryStandaloneTrace(options), /untracked project file/);
  await rm(join(root, `${staged}local.txt`));
  await put(`${staged}node_modules/unknown/package.json`, "{}");
  await assert.rejects(inventoryStandaloneTrace(options), /not locked/);
  await rm(join(root, `${staged}node_modules/unknown`), { recursive: true });
  try { await symlink(join(root, "package.json"), join(root, `${staged}link.json`), "file"); }
  catch (error) { if (process.platform === "win32" && ["EACCES", "EPERM"].includes(error.code)) return; throw error; }
  await assert.rejects(inventoryStandaloneTrace(options), /redirected trace entry/);
});

test("build and runtime env exclude inherited credentials/preload and runtime proves compiled edition", () => {
  const root = join(tmpdir(), "isolated-fixture");
  const hostile = { PATH: "/usr/bin", HOME: "/real-home", OPENAI_API_KEY: "SENTINEL", TAURI_SIGNING_PRIVATE_KEY: "SENTINEL", NODE_OPTIONS: "--require=/real/secret.js", NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV: "0" };
  const build = rehearsalEnvironment(hostile, root);
  assert.equal(build.PI_AGENT_INDEPENDENT_DEV, "1");
  assert.equal(build.PI_WEB_DESKTOP_BUILD, "1");
  assert.equal(build.PI_WEB_DISABLE_SCHEDULER, "1");
  assert.ok(!JSON.stringify(build).includes("SENTINEL"));
  assert.ok(!JSON.stringify(build).includes("/real-home"));
  assert.match(build.NODE_OPTIONS, /independent-standalone-network\.cjs/);
  const runtime = rehearsalEnvironment(hostile, root, { runtime: true, port: 12345, token: "synthetic", instance: "synthetic-instance" });
  assert.equal(runtime.PI_AGENT_INDEPENDENT_DEV, undefined);
  assert.equal(runtime.PORT, "12345");
  assert.equal(runtime.HOSTNAME, "127.0.0.1");
});

test("Node rehearsal preload blocks non-loopback socket before a request", () => {
  const preload = fileURLToPath(new URL("./independent-standalone-network.cjs", import.meta.url));
  const result = spawnSync(process.execPath, ["--require", preload, "-e", `const net=require('node:net'); try { net.connect({host:'192.0.2.1',port:9}); process.exitCode=1; } catch(e) { if(!e.message.includes('refuses non-loopback')) process.exitCode=2; }`], { encoding: "utf8" });
  assert.equal(result.status, 0);
});

test("portable Mac producer is actual hosted x64 only; default remains Linux",()=>{
  const args={portableMac:true,platform:"darwin",arch:"x64",nodeVersion:"22.19.0",githubActions:"true",runnerEnvironment:"github-hosted"};
  assert.equal(standaloneProducerPlatform(args),"darwin");
  assert.equal(standaloneProducerPlatform({...args,portableMac:false}),"linux");
  for(const change of [{platform:"linux"},{arch:"arm64"},{nodeVersion:"24.0.0"},{githubActions:"false"},{runnerEnvironment:"self-hosted"}])
    assert.throws(()=>standaloneProducerPlatform({...args,...change}),/portable-mac-scope/);
});

test("Windows private producer requires exact actual hosted x64 runtime and explicit marker",()=>{
  const args={portableMac:false,portableWindows:true,platform:"win32",arch:"x64",nodeVersion:"22.19.0",githubActions:"true",runnerEnvironment:"github-hosted"};
  assert.equal(standaloneProducerPlatform(args),"win32");
  for(const change of [{portableMac:true},{platform:"linux"},{arch:"arm64"},{nodeVersion:"24.0.0"},{runnerEnvironment:"self-hosted"}])
    assert.throws(()=>standaloneProducerPlatform({...args,...change}),/portable-windows-scope/);
});
