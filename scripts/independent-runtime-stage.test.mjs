import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { stageIndependentRuntime } from "./independent-runtime-stage.mjs";
import { stageRuntimePackagePayload,verifyRuntimePackagePayload } from "./independent-runtime-package-payload.mjs";
import { SDK_BUNDLE_KEEP } from "./sdk-bundle.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "independent-runtime-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lock = { packages: {} };
  const put = async (path, data) => {
    const full = join(root, path); await mkdir(dirname(full), { recursive: true });
    await writeFile(full, typeof data === "string" ? data : JSON.stringify(data));
  };
  const pkg = async (key, name, extra = {}) => {
    const version = "1.0.0";
    lock.packages[`node_modules/${key}`] = { version };
    await put(`node_modules/${key}/package.json`, { name, version, ...extra });
    await put(`node_modules/${key}/LICENSE`, "original fixture terms");
    await put(`node_modules/${key}/index.js`, "export {};");
  };
  const sdk = "@earendil-works/pi-coding-agent", ai = "@earendil-works/pi-ai";
  await pkg(sdk, sdk, { exports: { ".": { types: "./index.d.ts", import: "./dist/index.js" } } });
  for (const dir of SDK_BUNDLE_KEEP) await put(`node_modules/${sdk}/dist/${dir}/index.js`, "export {};");
  await put(`node_modules/${sdk}/dist/extensions/llama/provider.js`, "export {};");
  await put(`node_modules/${sdk}/dist/modes/interactive/theme/system-theme.js`, "export {};");
  await put(`node_modules/${sdk}/dist/index.js`, "independent raw SDK retained");
  await pkg(ai, ai);
  const required = ["@aws-sdk/client-bedrock-runtime", "@smithy/node-http-handler", "http-proxy-agent", "https-proxy-agent"];
  await put(`node_modules/${ai}/dist/api/bedrock-converse-stream.js`, required.map(name => `import '${name}';`).join("\n"));
  for (const name of [...required, "jiti", "quickjs-wasi", "koffi"]) await pkg(name, name);
  const nested = `${ai}/node_modules/https-proxy-agent`;
  await pkg(nested, "https-proxy-agent");
  await put(`node_modules/${nested}/index.js`, "nested resolution must remain nested");
  await put("node_modules/quickjs-wasi/quickjs.wasm", "original wasm bytes");
  await put("package.json", { dependencies: { [sdk]: "1.0.0", [ai]: "1.0.0" } });
  await put("package-lock.json", lock);
  await put("runtime/bin/node", "fake executable never invoked");
  const options = { root, executable: join(root, "runtime/bin/node"), source: { status: "clean" } };
  return { root, put, options };
}

test("real recipe helpers produce deterministic partial staging with exact source hashes and dormant raw SDK rewrite", async t => {
  const { root, options } = await fixture(t);
  const destination = join(root, "a");
  const first = await stageIndependentRuntime({ ...options, destination });
  const second = await stageIndependentRuntime({ ...options, destination: join(root, "b") });
  assert.deepEqual(first, second);
  assert.equal(first.releaseStatus, "blocked");
  assert.equal(first.licenseStatus, "unverified");
  assert.equal(first.scan.prohibited, 0);
  assert.equal(first.scan.files, first.files.length);
  assert.ok(first.files.find(row => row.path.endsWith("quickjs.wasm")));
  assert.ok(first.files.find(row => row.path.includes("pi-ai/node_modules/https-proxy-agent/index.js")));
  const sdk = first.files.find(row => row.transform === "sdk-bundle-entry-rewrite");
  assert.notEqual(sdk.original.sha256, sdk.staged.sha256);
  assert.match(await readFile(join(destination, sdk.path), "utf8"), /dist\/bundle\/index.js/);
  const raw=first.files.find(row=>row.path.endsWith("pi-coding-agent/dist/index.js"));assert.equal(raw.transform,null);assert.deepEqual(raw.original,raw.staged);assert.equal(await readFile(join(destination,raw.path),"utf8"),"independent raw SDK retained");
  assert.equal(first.runtime.node.status, "runtime-license-not-observed");
  await assert.rejects(stageIndependentRuntime({ ...options, destination }), { code: "EEXIST" });
});

test("rejects unapproved config or unlocked closure before staging, without reading redirected source", async t => {
  const { root, options, put } = await fixture(t);
  const destination = join(root, "a");
  await put("node_modules/jiti/.env", "canary, not a runtime file");
  await assert.rejects(stageIndependentRuntime({ ...options, destination }), /non-admitted file/);
  await assert.rejects(stat(destination), { code: "ENOENT" });
  await rm(join(root, "node_modules/jiti/.env"));
  await put("node_modules/koffi/package.json", { name: "koffi", version: "1.0.0", dependencies: { unlocked: "1" } });
  await put("node_modules/unlocked/package.json", { name: "unlocked", version: "1.0.0" });
  await assert.rejects(stageIndependentRuntime({ ...options, destination }), /unlocked dynamic package/);
  await rm(join(root, "node_modules/unlocked"), { recursive: true });
  await put("node_modules/koffi/package.json", { name: "koffi", version: "1.0.0" });
  await put("outside.txt", "must not be read through a link");
  try { await symlink(join(root, "outside.txt"), join(root, "node_modules/jiti/linked.txt"), "file"); }
  catch (error) { if (process.platform === "win32" && ["EACCES", "EPERM"].includes(error.code)) return; throw error; }
  await assert.rejects(stageIndependentRuntime({ ...options, destination }), /symbolic link/);
});

test("actual SDK/closure artifact transports every admitted package byte and independently reconstructs SDK rewrite",async t=>{
  if(process.platform!=="linux"||process.arch!=="x64"){t.skip("Linux x64 candidate contract");return;}
  const {root,options}=await fixture(t),stagedRoot=join(root,"stage");
  const outer=await mkdtemp(join(tmpdir(),"runtime-package-readback-test-"));
  t.after(()=>rm(outer,{recursive:true,force:true}));
  const directory=join(outer,"artifact");
  const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"};
  const runtime={...await stageIndependentRuntime({...options,source,destination:stagedRoot}),candidateRun:run,reproductionStatus:"verified-two-source-stages"};
  const lock=JSON.parse(await readFile(join(root,"package-lock.json"),"utf8"));
  runtime.sdkPackagePayload=await stageRuntimePackagePayload({stagedRoot,originalRoot:root,destination:directory,runtime,source,run,lock});
  const verify=()=>verifyRuntimePackagePayload({directory,runtime,source,run:{runId:"123",attempt:"2"},lock});
  const result=await verify();
  assert.equal(result.status,"verified-actual-sdk-runtime-package-byte-readback",JSON.stringify(result));
  assert.equal(result.files,runtime.files.length-1);
  assert.equal(result.packages,runtime.packages.length);
  assert.equal(result.exactSdkRewriteVerified,true);
  const raw=runtime.files.find(row=>row.path.endsWith("pi-coding-agent/dist/index.js"));assert.equal(await readFile(join(directory,"payload",raw.path),"utf8"),"independent raw SDK retained");
  assert.equal(result.mergedIntoExecutableAssembly,false);
  assert.equal(result.payloadVerified,false);
  assert.equal(result.releaseStatus,"blocked");
  await assert.rejects(stat(join(directory,"payload/resources/node/node")),{code:"ENOENT"});
  assert.equal((await verifyRuntimePackagePayload({directory,runtime,source,run:{runId:"999",attempt:"2"},lock})).status,"invalid-runtime-package-payload");
  const sdkOriginal=join(directory,"sdk-original-package.json"),original=await readFile(sdkOriginal);
  await writeFile(sdkOriginal,"{}");
  assert.equal((await verify()).code,"runtime-packages-sdk-rewrite-mismatch");
  await writeFile(sdkOriginal,original);
  const row=runtime.files.find(row=>row.path.endsWith("quickjs.wasm")),wasm=join(directory,"payload",row.path),bytes=await readFile(wasm);
  await writeFile(wasm,"tampered");
  assert.equal((await verify()).code,"runtime-packages-byte-mismatch");
  await writeFile(wasm,bytes);
  const extra=join(directory,"payload/resources/server/node_modules/quickjs-wasi/extra");
  await writeFile(extra,"extra");
  assert.equal((await verify()).code,"runtime-packages-file-set");
  await rm(extra);
  await rm(wasm);
  await symlink(join(root,"outside-not-admitted"),wasm);
  assert.equal((await verify()).code,"runtime-packages-unsafe-path");
});
