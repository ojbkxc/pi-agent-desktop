import assert from "node:assert/strict";
import test from "node:test";
import {spawn} from "node:child_process";
import {lstat,mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {dirname,join} from "node:path";
import {fileURLToPath} from "node:url";
import {createHash} from "node:crypto";
import {buildOwnedSdkExecutionTransform,deriveOwnedInstalledLayout,deriveOwnedResourceStageInventory,verifyOwnedResourceStageInventory,developmentLayout} from "./independent-development-assembly.mjs";
import {mappedResourcePath} from "./pixh-resource-stage.mjs";
import {pixhPlatformResources} from "./pixh-resource-layout.mjs";
import {SDK_BUNDLE_ENTRY} from "./sdk-bundle.mjs";
import {parseOwnedClosureEvidence} from "./independent-owned-closure-evidence.mjs";
const preload=fileURLToPath(new URL("./independent-owned-closure.cjs",import.meta.url));
test("actual child observes canonical CJS/ESM files and denies caught foreign, data and bundle imports",async t=>{
 const parent=await mkdtemp(join(await realpath(tmpdir()),"pixh-owned-closure-"));t.after(()=>rm(parent,{recursive:true,force:true}));
 const root=join(parent,"runtime");await mkdir(root);
 await writeFile(join(root,"local.cjs"),"module.exports=7");
 await writeFile(join(root,"local.mjs"),"export default 8");
 await writeFile(join(parent,"foreign.cjs"),"module.exports=9");
 await mkdir(join(root,"node_modules/@earendil-works/pi-coding-agent/dist/bundle"),{recursive:true});
 await writeFile(join(root,"node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js"),"export default 10");
 await symlink(join(parent,"foreign.cjs"),join(root,"redirected.cjs"));
 const entry=join(root,"entry.cjs");
 await writeFile(entry,`async function main(){if(require('./local.cjs')!==7||(await import('./local.mjs')).default!==8)throw Error('fixture');switch(process.argv[2]){case 'foreign':try{require('../foreign.cjs')}catch{}break;case 'data':try{await import('data:text/javascript,export default 1')}catch{}break;case 'link':try{require('./redirected.cjs')}catch{}break;case 'bundle':try{await import('./node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js')}catch{}break;}}main().catch(()=>process.exitCode=1);`);
 async function run(kind){
  const child=spawn(process.execPath,["--require",preload,entry,kind],{cwd:root,env:{PATH:process.env.PATH,NODE_TEST_CONTEXT:"child-v8",PI_OWNED_CLOSURE_TEST:"fixed-synthetic-fixture"},stdio:["ignore","pipe","pipe","pipe"]});
  child.stdout.resume();child.stderr.resume();const chunks=[];child.stdio[3].on("data",b=>chunks.push(b));
  await new Promise((ok,fail)=>{child.once("error",fail);child.once("close",code=>code===0?ok():fail(Error("fixture child failed")));});
  return {pid:child.pid,bytes:Buffer.concat(chunks)};
 }
 const valid=await run("ok"),evidence=parseOwnedClosureEvidence(valid.bytes,valid.pid);
 assert.ok(evidence.loaded.includes("local.cjs"));assert.ok(evidence.loaded.includes("local.mjs"));assert.equal(evidence.rejected,0);
 for(const kind of ["foreign","data","link","bundle"]){const negative=await run(kind);assert.throws(()=>parseOwnedClosureEvidence(negative.bytes,negative.pid),/owned-closure-evidence/);}
 assert.throws(()=>parseOwnedClosureEvidence(valid.bytes,valid.pid+1),/owned-closure-evidence/);
 assert.throws(()=>parseOwnedClosureEvidence(valid.bytes.subarray(0,valid.bytes.length-1),valid.pid),/owned-closure-evidence/);
});

test("actual pinned installed inputs produce only exact owned source transformation bytes",async()=>{
 const base=fileURLToPath(new URL("../node_modules/@earendil-works/",import.meta.url)),sha=b=>createHash("sha256").update(b).digest("hex");
 const session=await readFile(join(base,"pi-coding-agent/dist/core/agent-session.js")),core=await readFile(join(base,"pi-agent-core/dist/agent.js")),manifest=await readFile(join(base,"pi-coding-agent/package.json"));
 const [restored,patchedSession,patchedCore]=buildOwnedSdkExecutionTransform(session,core,manifest);
 assert.deepEqual(restored,manifest);assert.equal(sha(patchedSession),"3012e5881365d858c7df32953b8cd2e39aa5557bf75fb296b411082c73bbde8a");assert.equal(sha(patchedCore),"8508f8537b61ac010abda5c136a01350f9d1c6e09715afb1f813007e78c65242");
 assert.throws(()=>buildOwnedSdkExecutionTransform(session,core,Buffer.from("{}")),/owned-sdk-manifest/);
 assert.throws(()=>buildOwnedSdkExecutionTransform(Buffer.from("wrong"),core,manifest),/source digest mismatch/);
 assert.throws(()=>buildOwnedSdkExecutionTransform(session,Buffer.from("wrong"),manifest),/source digest mismatch/);
});

// Real pinned package bytes, not an admitted package or a fabricated runtime
// receipt: this only exercises layout arithmetic and immutability.
test("private owned layout plan derives the exact three-file delta and rejects stale or swapped overlays",async()=>{
 const base=fileURLToPath(new URL("../node_modules/@earendil-works/",import.meta.url)),sha=b=>createHash("sha256").update(b).digest("hex");
 const session=await readFile(join(base,"pi-coding-agent/dist/core/agent-session.js")),core=await readFile(join(base,"pi-agent-core/dist/agent.js")),manifest=await readFile(join(base,"pi-coding-agent/package.json"));
 const compat=JSON.parse(manifest);const conditions={...compat.exports["."]};delete conditions.types;
 compat.exports["."]={...conditions,import:SDK_BUNDLE_ENTRY};compat.main=SDK_BUNDLE_ENTRY;delete compat.types;delete compat.typings;
 const originals=[Buffer.from(JSON.stringify(compat,null,2)+"\n"),session,core],replacement=buildOwnedSdkExecutionTransform(session,core,manifest);
 const prefix="resources/server/node_modules/@earendil-works/",paths=[prefix+"pi-coding-agent/package.json",prefix+"pi-coding-agent/dist/core/agent-session.js",prefix+"pi-agent-core/dist/agent.js"];
 const ordinary=bytes=>({bytes:bytes.length,sha256:sha(bytes),mode:0o600}),unchanged="resources/server/server.js",rows=new Map(paths.map((p,i)=>[p,ordinary(originals[i])]));
 rows.set(unchanged,ordinary(Buffer.from("fixture unchanged")));
 const evidence=map=>({overlayLayoutSha256:sha(Buffer.from(JSON.stringify([...map.keys()].sort().map(path=>({path,...map.get(path)}))))),files:map.size,bytes:[...map.values()].reduce((a,b)=>a+b.bytes,0)});
 const baseProof=evidence(rows),plan=deriveOwnedInstalledLayout(rows,baseProof,originals,replacement);
 assert.equal(plan.baseLayoutSha256,baseProof.overlayLayoutSha256);assert.equal(plan.files,rows.size);assert.equal(plan.productionExecutionAuthorized,false);
 assert.deepEqual(plan.changed.map(x=>x.path),paths);assert.deepEqual(plan.rows.find(x=>x.path===unchanged),{path:unchanged,...rows.get(unchanged)});
 assert.equal(plan.ownedLayoutSha256,sha(Buffer.from(JSON.stringify(plan.rows))));assert.equal(plan.ownedBytes,plan.rows.reduce((n,row)=>n+row.bytes,0));
 assert.equal(plan.ownedBytes-plan.baseBytes,replacement.reduce((n,b,i)=>n+b.length-originals[i].length,0));
 assert.notEqual(plan.ownedLayoutSha256,plan.baseLayoutSha256);assert.throws(()=>{plan.rows[0].mode=0o777;},TypeError);
 for(const bad of [new Map([...rows,["resources/server/extra.js",ordinary(Buffer.from("extra"))]]),new Map([...rows].filter(([p])=>p!==paths[1]))])assert.throws(()=>deriveOwnedInstalledLayout(bad,baseProof,originals,replacement),/owned-layout-plan/);
 const missing=new Map([...rows].filter(([p])=>p!==paths[1]));assert.throws(()=>deriveOwnedInstalledLayout(missing,evidence(missing),originals,replacement),/owned-layout-plan/);
 assert.throws(()=>deriveOwnedInstalledLayout(rows,{...baseProof,bytes:baseProof.bytes+1},originals,replacement),/owned-layout-plan/);
 assert.throws(()=>deriveOwnedInstalledLayout(rows,baseProof,[originals[1],originals[0],originals[2]],replacement),/owned-layout-plan/);
 assert.throws(()=>deriveOwnedInstalledLayout(rows,baseProof,originals,[replacement[0],replacement[2],replacement[1]]),/owned-layout-plan/);
 // Mutating the supplied Map/row/Buffer cannot mutate an already derived plan.
 const saved=JSON.stringify(plan);rows.get(unchanged).mode=0o644;replacement[0][0]^=1;
 assert.equal(JSON.stringify(plan),saved);assert.throws(()=>deriveOwnedInstalledLayout(rows,baseProof,originals,replacement),/owned-layout-plan/);
});

// Physical synthetic stage files are measured independently below. This does
// not execute a package, issue a live stage token, or claim an installed app.
test("owned stage inventory reconstructs exact full compatible overlay and actual three-file physical delta",async t=>{
 const base=fileURLToPath(new URL("../node_modules/@earendil-works/",import.meta.url)),sha=b=>createHash("sha256").update(b).digest("hex");
 const session=await readFile(join(base,"pi-coding-agent/dist/core/agent-session.js")),core=await readFile(join(base,"pi-agent-core/dist/agent.js")),manifest=await readFile(join(base,"pi-coding-agent/package.json"));
 const compat=JSON.parse(manifest),conditions={...compat.exports["."]};delete conditions.types;
 compat.exports["."]={...conditions,import:SDK_BUNDLE_ENTRY};compat.main=SDK_BUNDLE_ENTRY;delete compat.types;delete compat.typings;
 const originals=[Buffer.from(JSON.stringify(compat,null,2)+"\n"),session,core],replacement=buildOwnedSdkExecutionTransform(session,core,manifest);
 const prefix="resources/server/node_modules/@earendil-works/",paths=[prefix+"pi-coding-agent/package.json",prefix+"pi-coding-agent/dist/core/agent-session.js",prefix+"pi-agent-core/dist/agent.js"],nodePath=developmentLayout.node,nativePath=developmentLayout.native;
 const npm="resources/node/node_modules/npm/package.json",notice="resources/notices/source-attribution-manifest.json",staticPath="resources/server/.next-desktop/static/chunks/a.js";
 const payload=new Map([...paths.map((p,i)=>[p,originals[i]]),[nodePath,Buffer.from("fixture node")],[nativePath,Buffer.from("fixture native")],
  [developmentLayout.server+"/server.js",Buffer.from("fixture server")],[staticPath,Buffer.from("fixture asset")],[npm,Buffer.from("fixture npm")],[notice,Buffer.from("fixture notice")]]);
 const proof=(bytes,mode=0o600)=>({bytes:bytes.length,sha256:sha(bytes),mode}),rows=new Map([...payload].filter(([p])=>p!==npm&&p!==notice).map(([p,b])=>[p,proof(b,p===nodePath?0o700:0o600)]));
 const overlayEvidence={overlayLayoutSha256:sha(Buffer.from(JSON.stringify([...rows.keys()].sort().map(path=>({path,...rows.get(path)}))))),files:rows.size,bytes:[...rows.values()].reduce((n,r)=>n+r.bytes,0)};
 const plan=deriveOwnedInstalledLayout(rows,overlayEvidence,originals,replacement),source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},readbackRun={runId:"123",attempt:"1"};
 const verifiedNative={nativeProbeBytesVerified:true,source,candidateRun:readbackRun,binary:proof(payload.get(nativePath))};
 const resources=pixhPlatformResources("linux"),inventory=[...payload].filter(([p])=>p!==nativePath).map(([p,b])=>({category:p===npm?"verified-npm-runtime":p===notice?"verified-attribution":"verified-runtime",
  sourcePath:p===notice?"attribution/manifest.json":p,stagePath:mappedResourcePath(p,resources),destinationPath:p,bytes:b.length,sha256:sha(b),sourceMode:p===nodePath?0o700:0o600,stagedMode:0o600})).sort((a,b)=>a.stagePath<b.stagePath?-1:1);
 function measuredMetrics(inv){const bytes=Buffer.from(JSON.stringify(inv)+"\n"),runtime=inv.filter(r=>r.category==="verified-runtime");return {inventory:inv,resourceInventorySha256:sha(bytes),resourceInventoryBytes:bytes.length,resourceFiles:inv.length,resourceBytes:inv.reduce((n,r)=>n+r.bytes,0),runtimeFiles:runtime.length,runtimeBytes:runtime.reduce((n,r)=>n+r.bytes,0)};}
 const compatibleStage={schemaVersion:1,status:"verified-actual-pixh-private-resource-stage",scope:"linux-x64-resources-and-macos-plist-only-not-installer",source,readbackRun,
  overlayLayoutSha256:overlayEvidence.overlayLayoutSha256,actualNodeSha256:sha(payload.get(nodePath)),...measuredMetrics(inventory)};
 const args={compatibleStage,overlayEvidence,verifiedNative,plan},owned=deriveOwnedResourceStageInventory(args);
 assert.equal(owned.productionExecutionAuthorized,false);assert.equal(owned.scope,"private-owned-resource-stage-plan-not-authority");
 assert.equal(owned.resourceBytes-compatibleStage.resourceBytes,plan.ownedBytes-plan.baseBytes);assert.equal(owned.inventory.length,inventory.length);
 for(const key of [staticPath,npm,notice])assert.deepEqual(owned.inventory.find(r=>r.destinationPath===key),inventory.find(r=>r.destinationPath===key));
 const root=await mkdtemp(join(await realpath(tmpdir()),"pixh-owned-inventory-fixture-"));t.after(()=>rm(root,{recursive:true,force:true}));
 // Independently construct the actual temporary files using fixed pinned
 // replacement bytes, then read every row back; no expected SHA is trusted.
 for(const row of inventory){const index=paths.indexOf(row.destinationPath),bytes=index<0?payload.get(row.destinationPath):replacement[index],path=join(root,row.stagePath);await mkdir(dirname(path),{recursive:true});await writeFile(path,bytes,{flag:"wx",mode:0o600});}
 async function measure(){const actual=[];for(const row of inventory){const path=join(root,row.stagePath),stat=await lstat(path),bytes=await readFile(path);assert.ok(stat.isFile()&&stat.nlink===1);actual.push({...row,bytes:bytes.length,sha256:sha(bytes),stagedMode:stat.mode&0o777});}return {source,readbackRun,overlayLayoutSha256:plan.ownedLayoutSha256,...measuredMetrics(actual)};}
 const actual=await measure();assert.equal(verifyOwnedResourceStageInventory(args,actual),true);
 // Tamper even unchanged content and rehash the actual stage; exact proof fails.
 await writeFile(join(root,inventory.find(r=>r.destinationPath===notice).stagePath),"different notice");assert.equal(verifyOwnedResourceStageInventory(args,await measure()),false);
 for(const edit of [x=>{x.verifiedNative.binary.mode=0o700;x.verifiedNative.binary.sha256="0".repeat(64);},x=>{x.compatibleStage.source.commitSha="c".repeat(40);},
  x=>{x.plan.changed.reverse();},x=>{x.plan.rows[0].mode=0o700;},x=>{x.compatibleStage.inventory.reverse();Object.assign(x.compatibleStage,measuredMetrics(x.compatibleStage.inventory));},
  x=>{x.compatibleStage.inventory=x.compatibleStage.inventory.filter(r=>r.destinationPath!==staticPath);Object.assign(x.compatibleStage,measuredMetrics(x.compatibleStage.inventory));},
  x=>{x.compatibleStage.inventory[0].sha256="0".repeat(64);Object.assign(x.compatibleStage,measuredMetrics(x.compatibleStage.inventory));}]){
  const bad=structuredClone(args);edit(bad);assert.equal(verifyOwnedResourceStageInventory(bad,actual),false);
 }
 assert.equal(verifyOwnedResourceStageInventory(args,{...actual,readbackRun:{runId:"124",attempt:"1"}}),false);
 assert.equal(verifyOwnedResourceStageInventory(args,{...actual,overlayLayoutSha256:overlayEvidence.overlayLayoutSha256}),false);
});
