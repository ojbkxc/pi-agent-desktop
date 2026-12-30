import {ownedSdkResourceExpectation,proveOwnedSdkResourcePrerequisites} from "./owned-sdk-resource-prerequisites.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFile,readdir} from "node:fs/promises";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {proveOwnedSdkSourcePrerequisites} from "./owned-sdk-source-prerequisites.mjs";
const project=fileURLToPath(new URL("../",import.meta.url)),code="@earendil-works/pi-coding-agent",core="@earendil-works/pi-agent-core",ai="@earendil-works/pi-ai",prefix="resources/server/node_modules/";
const hash=x=>({bytes:x.length,sha256:createHash("sha256").update(x).digest("hex")});
test("actual pinned installed SDK raw tree produces exact source prerequisites, no execution",async()=>{
 const rows=[];
 async function row(rel,transform=null){
  const bytes=await readFile(join(project,"node_modules",rel)),original=hash(bytes);let staged=original;
  if(transform){const p=JSON.parse(bytes),conditions={...p.exports["."]};delete conditions.types;p.exports["."]={...conditions,import:"./dist/bundle/index.js"};p.main="./dist/bundle/index.js";delete p.types;delete p.typings;staged=hash(Buffer.from(JSON.stringify(p,null,2)+"\n"));}
  rows.push({path:prefix+rel,sourcePath:"node_modules/"+rel,original,staged,transform});
 }
 async function walk(rel){for(const e of await readdir(join(project,"node_modules",rel),{withFileTypes:true})){const p=rel+"/"+e.name;if(e.isDirectory())await walk(p);else if(e.isFile())await row(p);else assert.fail("nonordinary pinned SDK source");}}
 await walk(code+"/dist");await row(code+"/package.json","sdk-bundle-entry-rewrite");
 for(const p of [core+"/package.json",core+"/dist/index.js",core+"/dist/agent.js",ai+"/package.json",ai+"/dist/index.js",ai+"/dist/compat.js"])await row(p);
 for(const file of ["README.md","CHANGELOG.md"])await row(code+"/"+file);
 for(const dir of ["docs","examples","schemas"])await walk(code+"/"+dir);
 await row("@earendil-works/pi-mcp/THIRD_PARTY_NOTICES/modelcontextprotocol-typescript-sdk.txt");
 await row("@earendil-works/pi-schema/THIRD_PARTY_NOTICES/typebox-LICENSE");
 const lock=JSON.parse(await readFile(join(project,"package-lock.json")));
 const proof=proveOwnedSdkSourcePrerequisites(rows,lock);
 assert.deepEqual(proof.resources,ownedSdkResourceExpectation);
 const doc=rows.find(r=>r.path.startsWith(prefix+code+"/docs/")),notice=rows.find(r=>r.path.includes("THIRD_PARTY_NOTICES/"));
 assert.throws(()=>proveOwnedSdkResourcePrerequisites(rows.filter(r=>r!==doc),lock),/resource-inventory/);
 assert.throws(()=>proveOwnedSdkResourcePrerequisites(rows.map(r=>r===notice?{...r,original:{...r.original,sha256:"0".repeat(64)},staged:{...r.staged,sha256:"0".repeat(64)}}:r),lock),/resource-inventory/);
 assert.throws(()=>proveOwnedSdkResourcePrerequisites(rows.map(r=>r===doc?{...r,sourcePath:"wrong"}:r),lock),/resource-provenance/);
 const invalidLock=structuredClone(lock);invalidLock.packages["node_modules/@earendil-works/pi-mcp"].version="wrong";
 assert.throws(()=>proveOwnedSdkResourcePrerequisites(rows,invalidLock),/resource-lock/);
 assert.equal(proof.rawFiles,1077);assert.equal(proof.rawBytes,10204552);assert.equal(proof.rawInventorySha256,"b96591e37b1cdeb1cb8d35acb992815a4e6eee619dbb9861c2066246375d87d7");
 assert.equal(proof.distFiles,1170);assert.equal(proof.distBytes,20474945);assert.equal(proof.distInventorySha256,"6493599d44ee4ebe24da2952c4ec834573e6410ebfc3794985e01b01f6e2c6b8");
 assert.equal(proof.defaultEntry,"compatible-bundle");assert.equal(proof.ownedSdkExecutionVerified,false);assert.equal(proof.productionExecutionAuthorized,false);assert.equal(proof.directPins.length,11);
 assert.deepEqual(proveOwnedSdkSourcePrerequisites([...rows].reverse(),lock),proof);
 const pin=prefix+code+"/dist/core/agent-session.js";
 assert.throws(()=>proveOwnedSdkSourcePrerequisites(rows.map(r=>r.path===pin?{...r,original:{...r.original,sha256:"0".repeat(64)},staged:{...r.staged,sha256:"0".repeat(64)}}:r),lock),/source-pin/);
 const unpinned=rows.find(r=>r.path.startsWith(prefix+code+"/dist/")&&!r.path.includes("/dist/bundle/")&&!proof.directPins.some(p=>prefix+p.path===r.path));assert.ok(unpinned);
 assert.throws(()=>proveOwnedSdkSourcePrerequisites(rows.filter(r=>r!==unpinned),lock),/source-raw-pin/);
 const bundle=rows.find(r=>r.path.includes("/dist/bundle/"));assert.throws(()=>proveOwnedSdkSourcePrerequisites(rows.filter(r=>r!==bundle),lock),/source-dist-pin/);
 assert.throws(()=>proveOwnedSdkSourcePrerequisites([...rows,rows[0]],lock),/source-duplicate/);
});
