import assert from "node:assert/strict";
import test from "node:test";
import {readFile,readdir,lstat,realpath} from "node:fs/promises";
import {join,posix} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {proveOwnedSdkDependencyClosure} from "./owned-sdk-dependency-closure.mjs";
const root=fileURLToPath(new URL("../",import.meta.url));
const prefix="resources/server/",sha=b=>createHash("sha256").update(b).digest("hex");
test("actual pinned Linux installed SDK dependency tree yields lock-bound source proof without copying",{skip:process.platform!=="linux"||process.arch!=="x64"},async()=>{
 const lock=JSON.parse(await readFile(join(root,"package-lock.json")));
 const modulesRoot=await realpath(join(root,"node_modules")),sourcePath=key=>join(modulesRoot,key.slice("node_modules/".length));
 const seeds=Object.keys(lock.packages[""].dependencies).filter(n=>n.startsWith("@earendil-works/")).sort();
 const queue=seeds.map(name=>({from:"",name,required:true})),seen=new Map();
 async function nearest(from,name){
  for(let d=from;;d=posix.dirname(d)==="."?"":posix.dirname(d)){
   const key=(d?d+"/":"")+"node_modules/"+name,p=sourcePath(key);
   try{const s=await lstat(p);assert.ok(s.isDirectory()&&!s.isSymbolicLink());assert.equal(await realpath(p),p);return key;}catch(e){if(e.code!=="ENOENT")throw e;}
   if(!d)return null;
  }
 }
 for(let i=0;i<queue.length;i++){
  const {from,name,required}=queue[i],key=await nearest(from,name);
  if(!key){assert.equal(required,false);continue;}if(seen.has(key))continue;
  const meta=JSON.parse(await readFile(join(sourcePath(key),"package.json"))),tracked=lock.packages[key];
  assert.equal(meta.version,tracked.version);
  for(const field of ["dependencies","optionalDependencies","peerDependencies","peerDependenciesMeta"])assert.deepEqual(meta[field]??{},tracked[field]??{});
  seen.set(key,meta.version);
  const deps=meta.dependencies??{},opt=meta.optionalDependencies??{};
  for(const name of Object.keys(deps))if(!Object.hasOwn(opt,name))queue.push({from:key,name,required:true});
  for(const name of Object.keys(opt))queue.push({from:key,name,required:false});
  for(const name of Object.keys(meta.peerDependencies??{}))queue.push({from:key,name,required:!meta.peerDependenciesMeta?.[name]?.optional});
 }
 const packages=[...seen].map(([sourcePath,version])=>({path:sourcePath.slice("node_modules/".length),sourcePath,version})),rows=[];
 async function file(key,rel){const path=key+"/"+rel,full=join(sourcePath(key),rel),s=await lstat(full);assert.ok(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1);const b=await readFile(full),original={bytes:b.length,sha256:sha(b)};rows.push({path:prefix+path,sourcePath:path,original,staged:original,transform:null});}
 async function walk(key,rel){for(const e of await readdir(join(sourcePath(key),rel),{withFileTypes:true})){if(e.name==="node_modules")continue;const p=rel?rel+"/"+e.name:e.name;if(e.isDirectory())await walk(key,p);else if(e.isFile())await file(key,p);else assert.fail("unexpected nonordinary installed source");}}
 for(const key of seen.keys()){if(seeds.some(name=>key==="node_modules/"+name)){await file(key,"package.json");await walk(key,"dist");}else await walk(key,"");}
 const proof=proveOwnedSdkDependencyClosure(packages,rows,lock);
 assert.equal(proof.packages,seen.size);assert.ok(proof.packages>=200&&proof.packages<=1000);assert.equal(proof.missingRequired,0);assert.equal(proof.files,rows.length);assert.equal(proof.completeFutureDynamicClosure,false);assert.equal(proof.productionExecutionAuthorized,false);
 assert.ok(proof.bytes<=512*1024*1024);assert.ok(proof.files<=40000);
 assert.ok(packages.some(p=>p.sourcePath.includes("pi-ai/node_modules/https-proxy-agent")));
 assert.deepEqual(proveOwnedSdkDependencyClosure([...packages].reverse(),[...rows].reverse(),lock),proof);
 const nested=packages.find(p=>p.sourcePath.includes("pi-ai/node_modules/https-proxy-agent"));
 assert.throws(()=>proveOwnedSdkDependencyClosure(packages.filter(p=>p!==nested),rows,lock),/owned-dependency-identity/);
 console.log(JSON.stringify({scope:proof.scope,packages:proof.packages,files:proof.files,bytes:proof.bytes,absentOptional:proof.absentOptional.length,missingRequired:proof.missingRequired,packageInventorySha256:proof.packageInventorySha256,edgeInventorySha256:proof.edgeInventorySha256,sourceInventorySha256:proof.sourceInventorySha256}));
});
