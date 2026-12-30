import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,writeFile } from "node:fs/promises";
import { dirname,join } from "node:path";
import { tmpdir } from "node:os";
import { developmentLayout,stageDevelopmentExecutables,verifyDevelopmentAssembly,cloneDevelopmentAssembly,auditExecutionClone,applyRuntimePackageOverlay,stageDevelopmentPackage,restoreDevelopmentPackage,developmentPackageLayout } from "./independent-development-assembly.mjs";
import { deniedProbeCommands,nonprobeCapabilities } from "./independent-native-nonprobe.mjs";
import { runtimeProbe } from "./independent-standalone-probe.mjs";
const linux=process.platform==="linux"&&process.arch==="x64";
const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"};
const proof=b=>({bytes:b.length,sha256:createHash("sha256").update(b).digest("hex")});
async function fileProof(path){const h=createHash("sha256");let bytes=0;for await(const b of createReadStream(path)){bytes+=b.length;h.update(b);}return{bytes,sha256:h.digest("hex")};}
test("fixed combined byte boundary runs actual local Node from relative resource layout against small real HTTP fixture (not actual Next/native launch)",{skip:!linux},async t=>{
  const scratch=await mkdtemp(join(tmpdir(),"independent-standalone-byte-readback-test-"));t.after(()=>rm(scratch,{recursive:true,force:true}));
  const directory=join(scratch,"candidate"),nativeDirectory=join(scratch,"native"),assetsDirectory=join(scratch,"assets");
  const serverDir=join(directory,developmentLayout.server);
  await mkdir(serverDir,{recursive:true});await mkdir(nativeDirectory);await mkdir(assetsDirectory);
  const put=async(base,path,b)=>{const file=join(base,path);await mkdir(dirname(file),{recursive:true});await writeFile(file,b);};
  const nativeBytes=Buffer.alloc(96);nativeBytes.set([0x7f,0x45,0x4c,0x46,2,1,1]);nativeBytes.writeUInt16LE(2,16);nativeBytes.writeUInt16LE(62,18);nativeBytes.write("test-only synthetic ELF",64);
  await put(nativeDirectory,"native-dev-shell",nativeBytes);
  const executable=await realpath(process.execPath),node=await fileProof(executable);
  const verifiedNode={source,candidateRun:run,binary:node,actualNodeExecutableVerified:true,offlineBuiltinProbeVerified:true,trustedPinnedDistributionMatched:true,payloadVerified:false,releaseStatus:"blocked"};
  const verifiedNative={source,candidateRun:run,binary:proof(nativeBytes),identifier:"com.ojbkxc.pi-agent-independent-dev",nativeProbeBytesVerified:true,previousRealWebViewProbeVerified:true,nativeExecutionInAssembly:false,packagedPayloadVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const server=Buffer.from(`
    const http=require("node:http"),fs=require("node:fs");
    http.createServer((req,res)=>{
      if(req.url==="/api/desktop/identity"){res.writeHead(204,{"x-pi-desktop-instance":process.env.PI_DESKTOP_INSTANCE_ID});res.end();}
      else if(req.url==="/api/updates?refresh=1"){fs.mkdirSync(".next-desktop/cache",{recursive:true});fs.writeFileSync(".next-desktop/cache/runtime-fixture","generated output");res.writeHead(403,{"content-type":"application/json"});res.end(JSON.stringify({error:"Independent development has no configured release feed"}));}
      else if(req.url==="/_next/static/chunks/app.js")res.end(fs.readFileSync(".next-desktop/static/chunks/app.js"));
      else if(req.url==="/provider-icons.svg")res.end(fs.readFileSync("public/provider-icons.svg"));
      else {res.writeHead(404);res.end();}
    }).listen(Number(process.env.PORT),"127.0.0.1");
  `);
  const staticBytes=Buffer.from("actual small JS fixture"),publicBytes=Buffer.from("<svg>fixture</svg>");
  await put(serverDir,"server.js",server);
  const sdkPath="node_modules/@earendil-works/pi-coding-agent/package.json",samePath="node_modules/jiti/index.js";
  const originalSdk=Buffer.from('{"name":"fixture-sdk","main":"./dist/index.js"}'),sameFile=Buffer.from("identical locked bytes");
  await put(serverDir,sdkPath,originalSdk);await put(serverDir,samePath,sameFile);
  await put(serverDir,".next-desktop/static/chunks/app.js",staticBytes);
  await put(serverDir,"public/provider-icons.svg",publicBytes);
  const files=[{destination:"resources/server/.next-desktop/static/chunks/app.js",...proof(staticBytes)},{destination:"resources/server/public/provider-icons.svg",...proof(publicBytes)}];
  const manifest=Buffer.from(JSON.stringify({files}));await put(assetsDirectory,"manifest.json",manifest);
  const trace={source,candidateRun:run,files:[{path:"server.js",...proof(server)},{path:sdkPath,...proof(originalSdk)},{path:samePath,...proof(sameFile)}],standalonePayload:{manifestSha256:"c".repeat(64)},webAssets:{manifestSha256:proof(manifest).sha256,files:2}};
  const verifiedAssets={source,partialAssetPayloadVerified:true,manifestSha256:trace.webAssets.manifestSha256};
  const input={directory,assetsDirectory,trace,source,run,verifiedAssets,verifiedNative,verifiedNode};
  const {nodePath,nativePath}=await stageDevelopmentExecutables({directory,nativeDirectory,executable,source,run,verifiedNative,verifiedNode});
  assert.equal((await lstat(nativePath)).mode&0o777,0o600);assert.equal((await lstat(nodePath)).mode&0o777,0o700);
  const before=await verifyDevelopmentAssembly(input);
  assert.equal(before.files,7);assert.equal(before.nativeProbeNonExecutable,true);assert.equal(before.payloadVerified,false);
  const executionDirectory=join(scratch,"execution"),execution=await cloneDevelopmentAssembly({assemblyInput:input,destination:executionDirectory,before});
  const result=await runtimeProbe(execution.runtime,join(scratch,"isolated"),{executable:execution.nodePath,assetChecks:[{kind:"static",url:"/_next/static/chunks/app.js",...proof(staticBytes)},{kind:"public",url:"/provider-icons.svg",...proof(publicBytes)}]});
  assert.equal(result.identity,"verified-own-child");assert.equal(result.servedAssets.length,2);
  assert.deepEqual(await verifyDevelopmentAssembly(input),before);
  await assert.rejects(verifyDevelopmentAssembly({...input,directory:executionDirectory}),/file-set/);
  const generated=await auditExecutionClone({assemblyInput:input,directory:executionDirectory,before});
  assert.equal(generated.generatedFiles,1);
  assert.equal(generated.categories["next-cache"],1);
  assert.equal(generated.generatedOutputAdmittedAsPayload,false);
  assert.equal(generated.preLaunchLayoutSha256,before.layoutInventorySha256);
  // Mutating an admitted byte still refuses; the cache is never excused.
  await put(execution.runtime,"server.js","tampered");
  await assert.rejects(auditExecutionClone({assemblyInput:input,directory:executionDirectory,before}),/execution-clone-mutation/);
  await put(execution.runtime,"server.js",server);
  // An arbitrary new file outside the server or in public/static is rejected.
  await put(executionDirectory,"resources/node/unexpected","extra");
  await assert.rejects(auditExecutionClone({assemblyInput:input,directory:executionDirectory,before}),/execution-clone-mutation/);
  await rm(join(executionDirectory,"resources/node/unexpected"));
  await put(execution.runtime,"public/new.txt","extra");
  await assert.rejects(auditExecutionClone({assemblyInput:input,directory:executionDirectory,before}),/execution-clone-unexpected-output/);
  await rm(join(execution.runtime,"public/new.txt"));
  // Prohibited content is checked even in disposable newly generated output.
  await put(execution.runtime,".next-desktop/cache/runtime-fixture","Bearer ak_"+ "synthetic-canary");
  await assert.rejects(auditExecutionClone({assemblyInput:input,directory:executionDirectory,before}),/execution-clone-prohibited-output/);
  await assert.rejects(cloneDevelopmentAssembly({assemblyInput:input,destination:directory,before}),/execution-clone-scope/);
  assert.deepEqual(await verifyDevelopmentAssembly(input),before);
  const overlayDir=join(scratch,"overlay-execution"),sdkDirectory=join(scratch,"sdk-artifact");
  await cloneDevelopmentAssembly({assemblyInput:input,destination:overlayDir,before});
  const rewrittenSdk=Buffer.from('{"name":"fixture-sdk","main":"./dist/bundle/index.js"}'),addedBytes=Buffer.from("new locked module");
  const rows=[
    {path:"resources/server/"+sdkPath,sourcePath:sdkPath,transform:"sdk-bundle-entry-rewrite",original:proof(originalSdk),staged:proof(rewrittenSdk)},
    {path:"resources/server/"+samePath,sourcePath:samePath,transform:null,original:proof(sameFile),staged:proof(sameFile)},
    {path:"resources/server/node_modules/extra/index.js",sourcePath:"node_modules/extra/index.js",transform:null,original:proof(addedBytes),staged:proof(addedBytes)},
  ].sort((a,b)=>a.path.localeCompare(b.path,"en"));
  // The byte digest is the same canonical lexical receipt inventory, not a
  // claim that these small synthetic test files are production dependencies.
  rows.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  const artifactManifest=Buffer.from("{}"),inventorySha256=proof(Buffer.from(JSON.stringify(rows))).sha256;
  await put(sdkDirectory,"manifest.json",artifactManifest);
  for(const [path,b] of [[rows.find(x=>x.path.endsWith(sdkPath)).path,rewrittenSdk],["resources/server/"+samePath,sameFile],["resources/server/node_modules/extra/index.js",addedBytes]])await put(sdkDirectory,"payload/"+path,b);
  const runtimeReceipt={files:rows,candidateRun:run,sdkPackagePayload:{manifestSha256:proof(artifactManifest).sha256,inventorySha256}};
  const verifiedSdkPackages={status:"verified-actual-sdk-runtime-package-byte-readback",source,candidateRun:run,exactSdkRewriteVerified:true,originalSdkManifestVerified:true,mergedIntoExecutableAssembly:false,
    manifestSha256:proof(artifactManifest).sha256,inventorySha256,files:3,bytes:rows.reduce((n,x)=>n+x.staged.bytes,0)};
  const overlay=await applyRuntimePackageOverlay({assemblyInput:input,directory:overlayDir,before,runtimeReceipt,verifiedSdkPackages,sdkDirectory});
  assert.deepEqual([overlay.evidence.added,overlay.evidence.deduplicated,overlay.evidence.rewritten],[1,1,1]);
  // Actual private directory assembly moves the physical resource tree; the
  // synthetic no-probe ELF is never executed by this local boundary test.
  const packageDirectory=join(scratch,"development-package"),nonprobeDirectory=join(scratch,"nonprobe-artifact");
  const nonprobeBytes=Buffer.from(nativeBytes);nonprobeBytes[80]^=1;
  const nonprobeManifest=Buffer.from('{"fixture":"not native proof"}');
  await put(nonprobeDirectory,"native-nonprobe-dev-shell",nonprobeBytes);
  await put(nonprobeDirectory,"manifest.json",nonprobeManifest);
  const verifiedNonprobeNative={status:"verified-actual-independent-nonprobe-native-byte-readback",actualNonprobeBytesVerified:true,executedInCombinedLayout:false,
    identifier:before.identifier,source,candidateRun:run,capabilities:nonprobeCapabilities,graph:{buildFeatures:[],teamStoreResolved:false,teamStoreCompilerArtifact:false,actualBinaryCompilerArtifact:true},
    ipc:{deniedCommands:deniedProbeCommands,actualWebView:true,cleanExit:true},binary:proof(nonprobeBytes),manifestSha256:proof(nonprobeManifest).sha256,packagedPayloadVerified:false,signedVerified:false,releaseStatus:"blocked"};
  const packageArgs={assemblyInput:input,overlay,executionDirectory:overlayDir,packageDirectory,before,verifiedNonprobeNative,nonprobeDirectory};
  const nodeInode=(await lstat(join(overlayDir,developmentLayout.node))).ino;
  await assert.rejects(stageDevelopmentPackage({...packageArgs,verifiedNonprobeNative:{...verifiedNonprobeNative,binary:proof(nativeBytes)}}),/package-nonprobe-proof/);
  const packageHandle=await stageDevelopmentPackage(packageArgs);
  assert.equal(packageHandle.evidence.probeBinaryIncluded,false);
  assert.equal(packageHandle.evidence.resourcesTransferredWithoutCopy,true);
  assert.equal(packageHandle.evidence.installerVerified,false);
  assert.equal((await lstat(join(packageDirectory,developmentPackageLayout.node))).ino,nodeInode);
  assert.deepEqual(await readFile(join(packageDirectory,developmentPackageLayout.native)),nonprobeBytes);
  await assert.rejects(lstat(join(packageDirectory,developmentLayout.native)),{code:"ENOENT"});
  await assert.rejects(lstat(join(overlayDir,developmentLayout.node)),{code:"ENOENT"});
  const packageManifest=JSON.parse(await readFile(join(packageDirectory,developmentPackageLayout.manifest),"utf8"));
  assert.equal(packageManifest.inventory.length,packageHandle.evidence.files);
  assert.equal(packageManifest.inventory.some(row=>row.path.includes("native-probe")),false);
  const restored=await restoreDevelopmentPackage(packageHandle);
  assert.equal(restored.temporaryPackageRemoved,true);
  assert.equal((await lstat(join(overlayDir,developmentLayout.node))).ino,nodeInode);
  await assert.rejects(lstat(packageDirectory),{code:"ENOENT"});
  await assert.rejects(restoreDevelopmentPackage(packageHandle),/package-custody/);

  assert.equal((await lstat(join(overlayDir,"resources/server/node_modules/extra/index.js"))).mode&0o777,0o600);
  const overlayAudit=await auditExecutionClone({assemblyInput:input,directory:overlayDir,before,overlay});
  assert.equal(overlayAudit.preLaunchLayoutSha256,overlay.evidence.overlayLayoutSha256);
  // A distinct locked dependency with non-identical destination bytes must
  // fail before any mutation, including the earlier SDK rewrite.
  await rm(join(execution.runtime,".next-desktop/cache"),{recursive:true,force:true});
  assert.deepEqual(await verifyDevelopmentAssembly({...input,directory:executionDirectory}),before);
  const conflictRows=rows.map(row=>row.path.endsWith(samePath)?{...row,sourcePath:"node_modules/other/node_modules/jiti/index.js",original:proof(Buffer.from("other-version")),staged:proof(Buffer.from("other-version"))}:row);
  const conflictInventory=proof(Buffer.from(JSON.stringify(conflictRows))).sha256;
  const conflictReceipt={...runtimeReceipt,files:conflictRows,sdkPackagePayload:{...runtimeReceipt.sdkPackagePayload,inventorySha256:conflictInventory}};
  const conflictProof={...verifiedSdkPackages,inventorySha256:conflictInventory,bytes:conflictRows.reduce((n,x)=>n+x.staged.bytes,0)};
  await put(sdkDirectory,"payload/resources/server/"+samePath,"other-version");
  await assert.rejects(applyRuntimePackageOverlay({assemblyInput:input,directory:executionDirectory,before,runtimeReceipt:conflictReceipt,verifiedSdkPackages:conflictProof,sdkDirectory}),/runtime-overlay-conflict/);
  assert.deepEqual(await verifyDevelopmentAssembly({...input,directory:executionDirectory}),before);
  await put(overlayDir,"resources/server/node_modules/extra/index.js","changed");
  await assert.rejects(auditExecutionClone({assemblyInput:input,directory:overlayDir,before,overlay}),/execution-clone-mutation/);
  assert.deepEqual(await verifyDevelopmentAssembly(input),before);
  await chmod(nativePath,0o700);
  await assert.rejects(verifyDevelopmentAssembly(input),/byte-or-mode-mismatch/);
  await chmod(nativePath,0o600);
  await put(directory,"resources/server/unexpected.txt","extra");
  await assert.rejects(verifyDevelopmentAssembly(input),/file-set/);
  console.log(JSON.stringify({fixture:"actual-local-Node-small-synthetic-server-and-non-executable-synthetic-ELF",files:before.files,bytes:before.bytes,layoutInventorySha256:before.layoutInventorySha256}));
});
