/** Actual official setup-node npm distribution bytes, independently re-read
 * from the same pinned runtime on the candidate runner. No package installs,
 * public installer, user npm config or downloaded code execution. */
import {createHash} from "node:crypto";
import {constants,createReadStream} from "node:fs";
import {chmod,copyFile,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile} from "node:fs/promises";
import {basename,dirname,join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {isDeepStrictEqual as equal} from "node:util";
import {pinnedNodeVersion} from "./independent-node-binary.mjs";
import {sameCandidateRun} from "./independent-evidence-run.mjs";
import {auditBundledRuntime} from "./independent-license-audit.mjs";
import {scanPayload} from "./packaged-payload.mjs";
const digest=b=>createHash("sha256").update(b).digest("hex"),sha=/^[a-f0-9]{64}$/;
const prefix="resources/node/node_modules/npm",maxFiles=20000,maxBytes=128*1024*1024,maxFile=16*1024*1024,maxManifest=8*1024*1024;
const compare=(a,b)=>a<b?-1:a>b?1:0;
const scope="actual-pinned-node-npm-runtime-bytes-not-installer";
const fail=code=>new Error("npm-runtime-"+code);
const safe=p=>typeof p==="string"&&p.length<=4096&&p.split("/").every(x=>x&&x!=="."&&x!==".."&&!/[\\\p{Cc}]/u.test(x)&&!/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i.test(x));
async function ordinary(path,file=true){
  const st=await lstat(path);
  if(await realpath(path)!==path||(st.mode&0o7022)!==0||(file?(!st.isFile()||st.nlink!==1||st.size>maxFile):!st.isDirectory()))throw fail("ordinary-path");
  return st;
}
async function fileProof(path){
  const before=await ordinary(path),hash=createHash("sha256");let bytes=0;
  for await(const part of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})){bytes+=part.length;if(bytes>maxFile)throw fail("file-bound");hash.update(part);}
  const after=await ordinary(path);
  if(bytes!==before.size||after.size!==before.size||after.ino!==before.ino||after.dev!==before.dev||after.mode!==before.mode)throw fail("file-changed");
  return {bytes,sha256:hash.digest("hex")};
}
async function walk(root,rel="",allowEmptyRootNpmrc=false){
  await ordinary(rel?join(root,rel):root,false);const paths=[];
  for(const entry of (await readdir(rel?join(root,rel):root,{withFileTypes:true})).sort((a,b)=>compare(a.name,b.name))){
    const path=rel?rel+"/"+entry.name:entry.name;
    // The official Node npm distribution may include one empty root .npmrc.
    // Omit only this exact zero-byte file; never read or copy npm config.
    if(path===".npmrc"&&allowEmptyRootNpmrc){
      const st=await ordinary(join(root,path));
      if(st.size!==0)throw fail("nonempty-distribution-npmrc");
      continue;
    }
    if(!safe(path)||entry.isSymbolicLink())throw fail("unsafe-path");
    if(entry.isDirectory())paths.push(...await walk(root,path,allowEmptyRootNpmrc));
    else if(entry.isFile())paths.push(path);
    else throw fail("ordinary-path");
    if(paths.length>maxFiles)throw fail("file-count");
  }
  return paths.sort(compare);
}
async function inventory(root,allowEmptyRootNpmrc=false){
  const paths=await walk(root,"",allowEmptyRootNpmrc),rows=[];let bytes=0;
  if(paths.length<3||!["package.json","bin/npm-cli.js","bin/npx-cli.js"].every(path=>paths.includes(path)))throw fail("incomplete-tree");
  for(let i=0;i<paths.length;i+=16)for(const row of await Promise.all(paths.slice(i,i+16).map(async path=>({path,...await fileProof(join(root,path))})))){bytes+=row.bytes;if(bytes>maxBytes)throw fail("total-bound");rows.push(row);}
  return {rows,bytes};
}
async function trustedDistribution({runtime,source,run,expectedVersion}){
  if(process.platform!=="linux"||process.arch!=="x64"||process.versions.node!==expectedVersion||runtime?.runtime?.node?.version!==expectedVersion||
    !equal(runtime.source,source)||source?.status!=="clean"||!sameCandidateRun(runtime.candidateRun,run)||runtime.releaseStatus!=="blocked"||runtime.licenseStatus!=="unverified")throw fail("source");
  const executable=await realpath(process.execPath);
  const root=resolve(dirname(executable),"../lib/node_modules/npm");
  await ordinary(root,false);
  const audit=auditBundledRuntime({executable});
  if(audit.npm.layout!=="runtime-prefix/lib/node_modules/npm"||!equal(audit,runtime.runtime)||!audit.npm.packages.length||audit.npm.omitted.length)throw fail("license-source");
  const metaPath=join(root,"package.json");await ordinary(metaPath);
  const meta=JSON.parse(await readFile(metaPath,"utf8"));
  const npmrc=await lstat(join(root,".npmrc")).then(()=>"empty-omitted",error=>{if(error.code==="ENOENT")return "absent";throw error;});
  if(meta.name!=="npm"||meta.version!==audit.npm.packages[0]?.version||!/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(meta.version))throw fail("package-identity");
  const data=await inventory(root,true);
  // Every inventoried package manifest and declared collected notice exists
  // among actual bytes. The separate attribution artifact still verifies its
  // original text source, not a claim of legal closure.
  const byPath=new Map(data.rows.map(r=>[r.path,r]));
  for(const pkg of audit.npm.packages){
    const pkgPath=pkg.packagePath==="."?"":pkg.packagePath+"/";
    if(!byPath.has(pkgPath+"package.json"))throw fail("package-manifest");
    for(const notice of pkg.notices){if(notice.sha256){const row=byPath.get(pkgPath+notice.path);if(!row||row.sha256!==notice.sha256||row.bytes!==notice.bytes)throw fail("notice-binding");}}
  }
  return {root,data,version:meta.version,packages:audit.npm.packages.length,npmrc,auditSha256:digest(JSON.stringify(audit.npm))};
}
function manifest(trusted,{source,runtime,expectedVersion}){
  return {schemaVersion:1,scope,source,candidateRun:runtime.candidateRun,platform:"linux",architecture:"x64",nodeVersion:expectedVersion,npmVersion:trusted.version,
    packageCount:trusted.packages,npmAuditSha256:trusted.auditSha256,files:trusted.data.rows.length,bytes:trusted.data.bytes,inventory:trusted.data.rows,
    distributionRootNpmrc:trusted.npmrc,releaseStatus:"blocked",licenseStatus:"unverified"};
}
async function copyInventory(from,to,rows){
  for(let i=0;i<rows.length;i+=16)await Promise.all(rows.slice(i,i+16).map(async row=>{
    const source=join(from,row.path),target=join(to,row.path);
    await mkdir(dirname(target),{recursive:true,mode:0o700});
    if(!equal(await fileProof(source),{bytes:row.bytes,sha256:row.sha256}))throw fail("source-row");
    await copyFile(source,target,constants.COPYFILE_EXCL);
    await chmod(target,0o600);
  }));
}
export async function stageIndependentNpmRuntime({destination,runtime,source,run,expectedVersion=pinnedNodeVersion}){
  const trusted=await trustedDistribution({runtime,source,run,expectedVersion});
  await mkdir(destination,{mode:0o700});const tree=join(destination,prefix);
  await copyInventory(trusted.root,tree,trusted.data.rows);
  if(!equal(await inventory(tree),trusted.data)||!equal(await inventory(trusted.root,true),trusted.data))throw fail("stage-byte-readback");
  const scan=await scanPayload(destination);
  if(scan.findings.length||scan.files!==trusted.data.rows.length)throw fail("prohibited-content");
  const value=manifest(trusted,{source,runtime,expectedVersion}),bytes=Buffer.from(JSON.stringify(value)+"\n");
  if(bytes.length>maxManifest)throw fail("manifest-bound");
  await writeFile(join(destination,"manifest.json"),bytes,{flag:"wx",mode:0o600});
  return {manifestSha256:digest(bytes),npmVersion:trusted.version,files:value.files,bytes:value.bytes,inventorySha256:digest(JSON.stringify(value.inventory))};
}
const denyNetwork=`const net=require("node:net"),dns=require("node:dns"),dgram=require("node:dgram");const refuse=()=>{throw Error("offline npm probe denies network")};net.Socket.prototype.connect=refuse;dns.lookup=refuse;dns.resolve=refuse;dgram.createSocket=refuse;`;
const liveNpmSources=new WeakMap();
export function admitNpmRuntimeSource(handle){
  const issued=liveNpmSources.get(handle);
  if(!issued)throw fail("source-custody");
  return {rows:issued.actual.rows.map(row=>({...row})),directory:issued.tree,binding:issued.binding,verifyArtifact:issued.verifyArtifact};
}
async function verifyNodeBytes(path,verifiedNode,privateCopy=true){
  const st=await lstat(path),h=createHash("sha256");
  if(await realpath(path)!==path||!st.isFile()||st.nlink!==1||(privateCopy&&(st.mode&0o777)!==0o700)||st.size!==verifiedNode.binary.bytes||st.size>512*1024*1024)throw fail("node-byte-proof");
  for await(const chunk of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW}))h.update(chunk);
  const end=await lstat(path);
  if(h.digest("hex")!==verifiedNode.binary.sha256||end.ino!==st.ino||end.dev!==st.dev||end.mode!==st.mode||end.size!==st.size)throw fail("node-byte-proof");
}
async function offlineVersions({tree,node,version}){
  const scratch=await mkdtemp(join(await realpath(tmpdir()),"independent-npm-byte-probe-"));
  try{
    const home=join(scratch,"home"),cwd=join(scratch,"cwd"),guard=join(scratch,"deny-network.cjs");
    await mkdir(home,{mode:0o700});await mkdir(cwd,{mode:0o700});await writeFile(guard,denyNetwork,{mode:0o600,flag:"wx"});
    for(const cli of ["npm","npx"]){
      const result=spawnSync(node,["--require",guard,join(tree,"bin/"+cli+"-cli.js"),"--version"],{cwd,env:{HOME:home,TMPDIR:home,PATH:dirname(node),LANG:"C",TZ:"UTC",npm_config_offline:"true",npm_config_ignore_scripts:"true",npm_config_update_notifier:"false",npm_config_audit:"false",npm_config_fund:"false",npm_config_logs_max:"0",npm_config_userconfig:join(home,"absent-user-npmrc"),npm_config_globalconfig:join(home,"absent-global-npmrc"),npm_config_cache:join(home,"cache")},encoding:"utf8",timeout:15000,maxBuffer:4096,killSignal:"SIGKILL"});
      if(result.error||result.signal||result.status!==0||result.stderr!==""||result.stdout.trim()!==version)throw fail("offline-cli-version");
    }
  }finally{await rm(scratch,{recursive:true,force:false});}
}
export async function probeInstalledNpmRuntime({handle,packageDirectory,manifestSha256}){
  const issued=liveNpmSources.get(handle);
  if(!issued||issued.installedProof||!sha.test(manifestSha256))throw fail("installed-custody");
  const pkg=resolve(packageDirectory),base=dirname(pkg),temp=await realpath(tmpdir());
  if(pkg!==packageDirectory||await realpath(pkg)!==pkg||dirname(base)!==temp||!/^pi-independent-packaged-launch-[A-Za-z0-9]+$/.test(basename(base))||
    basename(pkg)!=="development-package")throw fail("installed-scope");
  const tree=join(pkg,prefix),node=join(pkg,"resources/node/node"),manifestPath=join(pkg,"manifest.json");
  const verifyInstalled=async()=>{
    const st=await lstat(manifestPath);
    if(!st.isFile()||st.nlink!==1||st.size<1||st.size>32*1024*1024||(st.mode&0o777)!==0o600||await realpath(manifestPath)!==manifestPath)throw fail("installed-manifest");
    const bytes=await readFile(manifestPath),value=JSON.parse(bytes);
    if(digest(bytes)!==manifestSha256||value.scope!=="independent-packaged-launch-rehearsal"||value.identifier!=="com.ojbkxc.pi-agent-independent-dev"||
      value.releaseStatus!=="blocked"||value.installerVerified!==false||value.signedVerified!==false||value.updateFeedConfigured!==false||!Array.isArray(value.inventory))throw fail("installed-manifest");
    const admitted=value.inventory.filter(row=>row.path.startsWith(prefix+"/")).sort((a,b)=>compare(a.path,b.path));
    if(!equal(admitted,issued.actual.rows.map(row=>({path:prefix+"/"+row.path,bytes:row.bytes,sha256:row.sha256,mode:0o600}))))throw fail("installed-manifest-rows");
    if(!equal(await inventory(tree),issued.actual))throw fail("installed-byte-mismatch");
    for(const row of issued.actual.rows)if(((await ordinary(join(tree,row.path))).mode&0o777)!==0o600)throw fail("installed-mode");
    await verifyNodeBytes(node,issued.verifiedNode);
    const nodeRow=value.inventory.find(row=>row.path==="resources/node/node");
    if(!equal(nodeRow,{path:"resources/node/node",...issued.verifiedNode.binary,mode:0o700}))throw fail("installed-node-row");
  };
  // The outer live source verifier rehashes transported and trusted bytes
  // after consumption, and PIXH stage has its own before/after artifact
  // checks. Do not repeat two complete source inventories at both installed
  // CLI boundaries: this probe rehashes the actual installed tree itself.
  await verifyInstalled();
  await offlineVersions({tree,node,version:issued.binding.npmVersion});
  await verifyInstalled();
  const receipt=Object.freeze({schemaVersion:1,scope:"actual-private-native-installed-npm-offline-cli",packageManifestSha256:manifestSha256,
    npmArtifactManifestSha256:issued.binding.manifestSha256,npmInventorySha256:issued.binding.inventorySha256,npmVersion:issued.binding.npmVersion,
    files:issued.binding.files,bytes:issued.binding.bytes,nodeSha256:issued.verifiedNode.binary.sha256,installedBytesVerified:true,
    npmVersionExecuted:true,npxVersionExecuted:true,installedFilesUnchanged:true,privateProbeConfigRemoved:true,packageInstallPerformed:false});
  issued.installedProof=receipt;
  return receipt;
}
export async function verifyIndependentNpmRuntime({directory,runtime,source,run,executable,verifiedNode,expectedVersion=pinnedNodeVersion,consumeRuntime}){
  let scratch;
  try{
    const trusted=await trustedDistribution({runtime,source,run,expectedVersion});
    if(verifiedNode?.actualNodeExecutableVerified!==true||verifiedNode?.trustedPinnedDistributionMatched!==true||verifiedNode.version!==expectedVersion||
      !equal(verifiedNode.source,source)||!sameCandidateRun(verifiedNode.candidateRun,run)||!sha.test(verifiedNode.binary?.sha256))throw fail("verified-node-required");
    const node=await realpath(executable),tmp=await realpath(tmpdir());
    if(node!==executable||dirname(dirname(node))!==tmp||!/^independent-node-byte-probe-[A-Za-z0-9]+$/.test(dirname(node).split("/").at(-1))||node.split("/").at(-1)!=="node")throw fail("verified-node-scope");
    await verifyNodeBytes(await realpath(process.execPath),verifiedNode,false);
    await verifyNodeBytes(node,verifiedNode);
    const root=resolve(directory),tree=join(root,prefix),manifestPath=join(root,"manifest.json");
    if(await realpath(root)!==root||!equal((await readdir(root)).sort(),["manifest.json","resources"])||
      !equal(await readdir(join(root,"resources")),["node"])||!equal(await readdir(join(root,"resources/node")),["node_modules"])||
      !equal(await readdir(join(root,"resources/node/node_modules")),["npm"]))throw fail("artifact-layout");
    const actual=await inventory(tree);
    const mp=await ordinary(manifestPath);if(mp.size<1||mp.size>maxManifest)throw fail("manifest-bound");
    const bytes=await readFile(manifestPath),value=JSON.parse(bytes),expected=manifest(trusted,{source,runtime,expectedVersion});
    const binding={manifestSha256:digest(bytes),npmVersion:trusted.version,files:expected.files,bytes:expected.bytes,inventorySha256:digest(JSON.stringify(expected.inventory))};
    if(!equal(value,expected)||!equal(binding,runtime.npmRuntimePayload)||!equal(actual,trusted.data))throw fail("artifact-source-or-byte-mismatch");
    const scan=await scanPayload(root);
    if(scan.findings.length||scan.files!==actual.rows.length+1)throw fail("prohibited-content");
    const verifyArtifact=async()=>{
      if(!equal(await inventory(tree),actual)||!equal(await inventory(trusted.root,true),actual)||digest(await readFile(manifestPath))!==binding.manifestSha256)throw fail("readback-mutation");
    };
    let installedProbe=null;
    if(consumeRuntime!==undefined){
      const handle=Object.freeze({scope:"issued-private-npm-source"});
      const issued={actual,tree,binding,verifyArtifact,verifiedNode,installedProof:null};
      liveNpmSources.set(handle,issued);
      try{await consumeRuntime(handle);installedProbe=issued.installedProof;if(!installedProbe)throw fail("installed-proof-missing");}
      finally{liveNpmSources.delete(handle);}
    }else{
      // Standalone local fixture only; the actual candidate uses the installed
      // package path and never repeats this npm copy/CLI probe.
      scratch=await mkdtemp(join(tmp,"independent-npm-byte-probe-"));
      const privateTree=join(scratch,prefix);
      await copyInventory(tree,privateTree,actual.rows);
      if(!equal(await inventory(privateTree),trusted.data))throw fail("private-copy");
      await offlineVersions({tree:privateTree,node,version:trusted.version});
      if(!equal(await inventory(privateTree),actual))throw fail("private-copy-mutation");
      await rm(scratch,{recursive:true,force:false});scratch=null;
    }
    await verifyNodeBytes(node,verifiedNode);await verifyArtifact();
    return {schemaVersion:1,status:"verified-actual-pinned-npm-runtime-offline-cli",scope,source,candidateRun:runtime.candidateRun,...binding,
      inventory:actual.rows,nodeVersion:expectedVersion,packageCount:trusted.packages,npmAuditSha256:trusted.auditSha256,
      actualBytesVerified:true,trustedPinnedDistributionMatched:true,npmVersionExecuted:true,npxVersionExecuted:true,privateCopyRemoved:true,packageInstallPerformed:false,
      materializedInNativePackage:installedProbe!==null,installedProbe,releaseStatus:"blocked",licenseStatus:"unverified"};
  }catch(error){return {schemaVersion:1,status:"invalid-npm-runtime-evidence",code:/^npm-runtime-[a-z-]+$/.test(error?.message)?error.message:"npm-runtime-unreadable",releaseStatus:"blocked",licenseStatus:"unverified"};}
  finally{if(scratch)await rm(scratch,{recursive:true,force:true});}
}
