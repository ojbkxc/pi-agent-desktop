import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {chmod,copyFile,lstat,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {auditBundledRuntime} from "./independent-license-audit.mjs";
import {stageIndependentNpmRuntime,verifyIndependentNpmRuntime} from "./independent-npm-runtime.mjs";
test("actual local Node distribution npm tree transported, exact bytes independently read back, npm/npx version only offline", {skip:process.platform!=="linux"||process.arch!=="x64"},async t=>{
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
  const actual=await verifyIndependentNpmRuntime(args);
  assert.equal(actual.status,"verified-actual-pinned-npm-runtime-offline-cli",actual.code);
  assert.equal(actual.npmVersionExecuted,true);assert.equal(actual.npxVersionExecuted,true);
  assert.equal(actual.materializedInNativePackage,false);assert.equal(actual.packageInstallPerformed,false);
  const cli=join(directory,"resources/node/node_modules/npm/bin/npm-cli.js"),original=await readFile(cli);
  await writeFile(cli,"throw new Error('refuse');");
  assert.equal((await verifyIndependentNpmRuntime(args)).code,"npm-runtime-artifact-source-or-byte-mismatch");
  await writeFile(cli,original);
  assert.equal((await verifyIndependentNpmRuntime({...args,run:{runId:"124",attempt:"1"}})).code,"npm-runtime-source");
});
