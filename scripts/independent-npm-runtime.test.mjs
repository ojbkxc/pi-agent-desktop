import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {chmod,copyFile,lstat,mkdir,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {launcherManifest} from "./independent-packaged-workbench.mjs";
import {auditBundledRuntime} from "./independent-license-audit.mjs";
import {stageIndependentNpmRuntime,verifyIndependentNpmRuntime,admitNpmRuntimeSource,probeInstalledNpmRuntime} from "./independent-npm-runtime.mjs";
test("actual local distribution npm bytes consumed by private installed-layout fixture; npm/npx version only offline (native materializer separately tested)", {skip:process.platform!=="linux"||process.arch!=="x64"},async t=>{
  const audit=auditBundledRuntime();
  // Some developer Node installations omit bundled npm. This test exercises
  // actual npm when present; actual pinned CI always requires it.
  if(audit.npm.layout!=="runtime-prefix/lib/node_modules/npm"){t.skip("local node distribution has no fixed npm layout");return;}
  const root=await mkdtemp(join(tmpdir(),"independent-npm-test-")),nodeRoot=await mkdtemp(join(tmpdir(),"independent-node-byte-probe-"));
  t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(nodeRoot,{recursive:true,force:true});});
  const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"},expectedVersion=process.versions.node;
  const runtime={source,candidateRun:run,releaseStatus:"blocked",licenseStatus:"unverified",runtime:audit};
  const directory=join(root,"transport"),executable=join(nodeRoot,"node");
  runtime.npmRuntimePayload=await stageIndependentNpmRuntime({destination:directory,runtime,source,run,expectedVersion});
  await copyFile(process.execPath,executable);await chmod(executable,0o700);
  const h=createHash("sha256");for await(const chunk of createReadStream(executable))h.update(chunk);
  const verifiedNode={actualNodeExecutableVerified:true,trustedPinnedDistributionMatched:true,version:expectedVersion,source,candidateRun:run,binary:{bytes:(await lstat(executable)).size,sha256:h.digest("hex")}};
  const args={directory,runtime,source,run,expectedVersion,executable,verifiedNode};
  const installRoot=await mkdtemp(join(tmpdir(),"pi-independent-packaged-launch-"));
  t.after(()=>rm(installRoot,{recursive:true,force:true}));
  const packageDirectory=join(installRoot,"development-package");
  let expired;
  const actual=await verifyIndependentNpmRuntime({...args,consumeRuntime:async handle=>{
    expired=handle;assert.throws(()=>admitNpmRuntimeSource({...handle}),/source-custody/);
    const admitted=admitNpmRuntimeSource(handle),rows=new Map();
    // This is an owned installed-layout fixture, not an invocation of the
    // native Rust installer. The production CI candidate performs real Rust
    // materialization before calling the exact same installed probe.
    for(let i=0;i<admitted.rows.length;i+=16)await Promise.all(admitted.rows.slice(i,i+16).map(async row=>{
      const rel="resources/node/node_modules/npm/"+row.path,target=join(packageDirectory,rel);
      await mkdir(dirname(target),{recursive:true,mode:0o700});await copyFile(join(admitted.directory,row.path),target);await chmod(target,0o600);
      rows.set(rel,{bytes:row.bytes,sha256:row.sha256,mode:0o600});
    }));
    const nodePath=join(packageDirectory,"resources/node/node");await copyFile(executable,nodePath);await chmod(nodePath,0o700);
    rows.set("resources/node/node",{...verifiedNode.binary,mode:0o700});
    for(const [rel,mode] of [["bin/pi-agent-independent-dev",0o700],["resources/server/server.js",0o600],["resources/server/independent-standalone-network.cjs",0o600],["resources/notices/source-attribution-manifest.json",0o600],["resources/notices/texts/"+createHash("sha256").update("fixture").digest("hex")+".txt",0o600]]){
      const target=join(packageDirectory,rel),bytes=Buffer.from("fixture");await mkdir(dirname(target),{recursive:true,mode:0o700});await writeFile(target,bytes,{mode,flag:"wx"});await chmod(target,mode);
      rows.set(rel,{bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),mode});
    }
    const manifest=launcherManifest(rows),manifestSha256=createHash("sha256").update(manifest).digest("hex");
    await writeFile(join(packageDirectory,"manifest.json"),manifest,{mode:0o600,flag:"wx"});
    const proof=await probeInstalledNpmRuntime({handle,packageDirectory,manifestSha256});
    assert.equal(proof.packageManifestSha256,manifestSha256);
    assert.equal(proof.npmVersionExecuted,true);assert.equal(proof.npxVersionExecuted,true);
  }});
  assert.equal(actual.status,"verified-actual-pinned-npm-runtime-offline-cli",actual.code);
  assert.equal(actual.npmVersionExecuted,true);assert.equal(actual.npxVersionExecuted,true);
  assert.equal(actual.materializedInNativePackage,true);assert.equal(actual.packageInstallPerformed,false);
  assert.equal(actual.installedProbe.installedFilesUnchanged,true);
  assert.throws(()=>admitNpmRuntimeSource(expired),/source-custody/);
  const cli=join(directory,"resources/node/node_modules/npm/bin/npm-cli.js"),original=await readFile(cli);
  await writeFile(cli,"throw new Error('refuse');");
  assert.equal((await verifyIndependentNpmRuntime(args)).code,"npm-runtime-artifact-source-or-byte-mismatch");
  await writeFile(cli,original);
  assert.equal((await verifyIndependentNpmRuntime({...args,run:{runId:"124",attempt:"1"}})).code,"npm-runtime-source");
});
