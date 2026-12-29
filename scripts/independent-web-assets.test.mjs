import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { cp,mkdtemp,mkdir,readFile,writeFile,rm,symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { committedPublicProof,stageIndependentWebAssets,verifyIndependentWebAssets } from "./independent-web-assets.mjs";
const sha=b=>createHash("sha256").update(b).digest("hex");
const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"1"};
async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),"pi-web-assets-test-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const root=join(dir,"source"),destination=join(dir,"candidate");
  for(const name of [".next-desktop/static/chunks",".next-desktop/static/fixture","public/icons"])await mkdir(join(root,name),{recursive:true});
  const committed=Buffer.from("fixture public icon"),build=Buffer.from("fixture\n");
  await writeFile(join(root,".next-desktop/BUILD_ID"),build);
  await writeFile(join(root,".next-desktop/static/chunks/app.js"),"console.log('locked build asset');");
  await writeFile(join(root,".next-desktop/static/fixture/_buildManifest.js"),"self.__BUILD_MANIFEST={}");
  await writeFile(join(root,"public/icons/logo.svg"),committed);
  const trace={source,candidateRun:run,platform:"linux",architecture:"x64",runtimePreflight:{status:"verified"},files:[{path:".next-desktop/BUILD_ID",origin:"next-generated-build-copy",sha256:sha(build),bytes:build.length}]};
  const publicProof={paths:["icons/logo.svg"],readCommitted:path=>{assert.equal(path,"public/icons/logo.svg");return committed;}};
  const input={root,destination,source,trace,run,publicProof};
  const stage=async()=>{trace.webAssets=await stageIndependentWebAssets(input);};
  const verify=overrides=>verifyIndependentWebAssets({directory:destination,source,trace,run,publicProof,...overrides});
  return {root,destination,input,trace,stage,verify};
}
test("actual copied static and public bytes bind the standalone BUILD_ID and exact committed source; full app stays blocked",async t=>{
  const f=await fixture(t);await f.stage();
  const r=await f.verify();
  assert.equal(r.status,"verified-actual-static-public-byte-readback");
  assert.equal(r.static.files,2);assert.equal(r.public.files,1);assert.ok(r.static.bytes>0&&r.public.bytes>0);
  assert.equal(r.partialAssetPayloadVerified,true);assert.equal(r.payloadVerified,false);assert.equal(r.releaseStatus,"blocked");
  assert.equal(await readFile(join(f.destination,"next-static/chunks/app.js"),"utf8"),"console.log('locked build asset');");
  assert.equal(await readFile(join(f.destination,"public/icons/logo.svg"),"utf8"),"fixture public icon");
  await assert.rejects(f.stage,"existing directory never overwritten");
});
test("actual web asset readback rejects wrong run, modified bytes, added files and altered public source",async t=>{
  const f=await fixture(t);await f.stage();
  assert.notEqual((await f.verify({run:{runId:"124",attempt:"1"}})).status,"verified-actual-static-public-byte-readback");
  assert.equal((await f.verify({publicProof:{paths:["icons/logo.svg"],readCommitted:()=>Buffer.from("tampered")}})).code,"web-asset-public-blob-mismatch");
  const extra=join(f.destination,"public","injected.txt");
  await writeFile(extra,"extra source");assert.equal((await f.verify()).code,"web-asset-public-source-set");await rm(extra);
  await writeFile(join(f.destination,"next-static/chunks/app.js"),"mutated chunk");assert.equal((await f.verify()).code,"web-asset-byte-or-inventory-mismatch");
});
test("stage refuses untracked public file, source symlink, missing real chunk, and secret-pattern canary",{skip:process.platform!=="linux"},async t=>{
  const f=await fixture(t),extra=join(f.root,"public","untracked.txt");
  await writeFile(extra,"untracked");await assert.rejects(f.stage,/public source set mismatch/);await rm(extra);
  const link=join(f.root,".next-desktop/static/chunks/linked.js");
  await symlink(join(f.root,"public/icons/logo.svg"),link);await assert.rejects(f.stage,/unsafe asset layout/);await rm(link);
  await rm(f.destination,{recursive:true,force:true});
  const chunk=join(f.root,".next-desktop/static/chunks/app.js");
  await writeFile(chunk,"Bearer ak_FIXTURE");await assert.rejects(f.stage,/web asset scan rejected/);
  await rm(f.destination,{recursive:true,force:true});
  await writeFile(chunk,"");await assert.rejects(f.stage,/essential web assets missing/);
});
test("reader checks exact committed public set, not mutable checkout or arbitrary path",()=>{
  const git=args=>spawnSync("git",args,{cwd:new URL("../",import.meta.url),encoding:"utf8"}).stdout.trim();
  const proof=committedPublicProof({status:"clean",commitSha:git(["rev-parse","HEAD"]),treeSha:git(["rev-parse","HEAD^{tree}"])});
  assert.ok(proof.paths.includes("provider-icons.svg"));
  assert.ok(proof.paths.length>1);
  assert.throws(()=>proof.readCommitted("public/untracked-file"));
});

test("real repository public assets roundtrip with a synthetic generated-static fixture, no Next build or real app",{skip:process.platform!=="linux"},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"pi-real-public-assets-"));t.after(()=>rm(dir,{recursive:true,force:true}));
  const git=args=>spawnSync("git",args,{cwd:new URL("../",import.meta.url),encoding:"utf8"}).stdout.trim();
  const anchor={status:"clean",commitSha:git(["rev-parse","HEAD"]),treeSha:git(["rev-parse","HEAD^{tree}"])};
  const proof=committedPublicProof(anchor);
  const root=join(dir,"source"),destination=join(dir,"assets");
  for(const name of [".next-desktop/static/chunks",".next-desktop/static/localFixture"])await mkdir(join(root,name),{recursive:true});
  await cp(new URL("../public/",import.meta.url),join(root,"public"),{recursive:true});
  const build=Buffer.from("localFixture");
  await writeFile(join(root,".next-desktop/BUILD_ID"),build);
  await writeFile(join(root,".next-desktop/static/chunks/app.js"),"console.log('synthetic static fixture')");
  await writeFile(join(root,".next-desktop/static/localFixture/_buildManifest.js"),"self.__BUILD_MANIFEST={}");
  const trace={source:anchor,candidateRun:run,platform:"linux",architecture:"x64",runtimePreflight:{status:"verified"},files:[{path:".next-desktop/BUILD_ID",origin:"next-generated-build-copy",sha256:sha(build),bytes:build.length}]};
  trace.webAssets=await stageIndependentWebAssets({root,destination,source:anchor,trace,run,publicProof:proof});
  const result=await verifyIndependentWebAssets({directory:destination,trace,source:anchor,run,publicProof:committedPublicProof(anchor)});
  assert.equal(result.status,"verified-actual-static-public-byte-readback");
  assert.equal(result.public.files,proof.paths.length);assert.ok(result.public.bytes>100000);
  assert.equal(result.payloadVerified,false);
  console.log(JSON.stringify({fixture:"real-committed-public-plus-synthetic-static-not-Next-build",public:result.public}));
});
