/** Actual private Linux Debian archive rehearsal. The archive is never
 * installed with dpkg, registered, signed or published. Its exact extracted
 * development-package becomes the existing Rust private materializer source. */
import {createHash} from "node:crypto";
import {constants,createReadStream} from "node:fs";
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,statfs,writeFile} from "node:fs/promises";
import {basename,dirname,join} from "node:path";
import {spawnSync} from "node:child_process";
import {isDeepStrictEqual as equal} from "node:util";
const digest=b=>createHash("sha256").update(b).digest("hex"),sha=/^[a-f0-9]{64}$/;
const compare=(a,b)=>a<b?-1:a>b?1:0;
export const privateDebIdentity="pixh-development-rehearsal";
export const privateDebVersion="0.0.0~private.rehearsal";
export const privateDebDataPath="opt/"+privateDebIdentity+"/development-package";
const dpkg="/usr/bin/dpkg-deb",maxBytes=1536*1024*1024,maxManifest=32*1024*1024,maxRows=60000;
const fail=code=>new Error("development-assembly-private-deb-"+code);
const safe=path=>typeof path==="string"&&path.length<=4096&&path.split("/").every(p=>p&&p!=="."&&p!==".."&&!/[\\\p{Cc}]/u.test(p)&&!/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i.test(p));
export function privateDebControl(bytes){
  if(!Number.isSafeInteger(bytes)||bytes<1||bytes>maxBytes+maxManifest)throw fail("control-bound");
  return Buffer.from([
    "Package: "+privateDebIdentity,"Version: "+privateDebVersion,"Architecture: amd64",
    "Maintainer: Private CI Rehearsal <noreply@example.invalid>","Section: devel","Priority: optional",
    "Installed-Size: "+Math.ceil(bytes/1024),
    "Description: Private PIXH development rehearsal, not a public release",
    " ."," Extract only into its isolated private test root; no system integration.", "",
  ].join("\n"));
}
export function privateDebInventory(expected,manifest){
  if(!(expected instanceof Map)||!Buffer.isBuffer(manifest)||manifest.length<1||manifest.length>maxManifest||expected.has("manifest.json"))throw fail("inventory");
  const rows=new Map();
  const dir=(path,mode)=>{const old=rows.get(path);if(old&&(!equal(old,{path,type:"directory",mode,bytes:0})))throw fail("inventory-collision");rows.set(path,{path,type:"directory",mode,bytes:0});};
  dir("",0o755);dir("opt",0o755);dir("opt/"+privateDebIdentity,0o755);dir(privateDebDataPath,0o700);
  for(const [rel,row] of [...expected,["manifest.json",{bytes:manifest.length,sha256:digest(manifest),mode:0o600}]]){
    if(!safe(rel)||!sha.test(row.sha256)||!Number.isSafeInteger(row.bytes)||row.bytes<0||!Number.isSafeInteger(row.mode)||row.mode<0||row.mode>0o777||(row.mode&0o7022)!==0)throw fail("inventory");
    const path=privateDebDataPath+"/"+rel;
    if(rows.has(path))throw fail("inventory-collision");
    for(let parent=dirname(path);parent!==privateDebDataPath;parent=dirname(parent))dir(parent,0o700);
    rows.set(path,{path,type:"file",mode:row.mode,bytes:row.bytes});
  }
  const result=[...rows.values()].sort((a,b)=>compare(a.path,b.path));
  const bytes=result.reduce((n,r)=>n+r.bytes,0);
  if(result.length>maxRows||bytes>maxBytes+maxManifest)throw fail("inventory-bound");
  return result;
}
/** Recompute all payload-dependent facts from the independent manifest, not
 * the archive producer's summary. Only the observed tool version and digest
 * of the actual compressed archive are not predictable from these inputs. */
export function verifyPrivateDebReceipt(r,expected,manifest){
  try{
    const rows=privateDebInventory(expected,manifest),bytes=rows.reduce((sum,row)=>sum+row.bytes,0);
    if(!/^\d+(?:\.\d+)+$/.test(r?.toolVersion??"")||!sha.test(r.archive?.sha256??"")||
       !Number.isSafeInteger(r.archive?.bytes)||r.archive.bytes<1||r.archive.bytes>maxBytes+maxManifest+128*1024*1024)return false;
    return equal(r,{schemaVersion:1,status:"verified-actual-private-linux-deb-extraction",scope:"private-deb-format-not-system-installer",
      package:privateDebIdentity,version:privateDebVersion,architecture:"amd64",dataPath:privateDebDataPath,toolVersion:r.toolVersion,
      archive:{bytes:r.archive.bytes,sha256:r.archive.sha256},controlSha256:digest(privateDebControl(bytes)),dataInventorySha256:digest(JSON.stringify(rows)),
      files:expected.size+1,directories:rows.filter(row=>row.type==="directory").length,bytes,packageManifestSha256:digest(manifest),
      actualArchiveBuilt:true,rootOwnedArchiveEntriesVerified:true,noMaintainerScripts:true,exactExtractedBytesVerified:true,extractionConsumedByMaterializer:true,
      originalSourceMovedWithoutCopy:true,privateArchiveRemoved:true,systemInstallationPerformed:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked"});
  }catch{return false;}
}
function modeFromText(text){
  let mode=0;
  for(let n=0;n<9;n++){const c=text[n],expect="rwx"[n%3];if(c===expect)mode|=1<<(8-n);else if(c!=="-")throw fail("archive-mode");}
  return mode;
}
/** Actual dpkg-deb --contents output: only exact root-owned ordinary files
 * and directories, no symlink/hardlink/device or extraneous archive root. */
export function parsePrivateDebListing(stdout){
  if(typeof stdout!=="string"||Buffer.byteLength(stdout)>32*1024*1024)throw fail("archive-list-bound");
  const rows=[],seen=new Set();
  for(const line of stdout.trimEnd().split("\n")){
    const m=/^([d-])([rwx-]{9}) root\/root +([0-9]+) 1970-01-01 00:00 \.\/(.*)$/.exec(line);
    if(!m)throw fail("archive-member");
    const type=m[1]==="d"?"directory":"file",path=type==="directory"?m[4].replace(/\/$/,""):m[4],bytes=Number(m[3]),mode=modeFromText(m[2]);
    if((path!==""&&!safe(path))||(path===""&&type!=="directory")||seen.has(path)||!Number.isSafeInteger(bytes)||bytes<0||(type==="directory"&&bytes!==0))throw fail("archive-path");
    seen.add(path);rows.push({path,type,mode,bytes});
    if(rows.length>maxRows)throw fail("archive-list-bound");
  }
  return rows.sort((a,b)=>compare(a.path,b.path));
}
export async function privateDebArchiveProof(path){
  const before=await lstat(path);
  if(!before.isFile()||before.nlink!==1||before.uid!==process.getuid()||(before.mode&0o777)!==0o600||before.size<1||before.size>maxBytes+maxManifest+128*1024*1024||await realpath(path)!==path)throw fail("archive-bound");
  let bytes=0;const h=createHash("sha256");
  for await(const chunk of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})){bytes+=chunk.length;h.update(chunk);}
  const after=await lstat(path);
  if(bytes!==before.size||after.size!==before.size||after.ino!==before.ino||after.dev!==before.dev||after.mode!==before.mode||after.nlink!==1)throw fail("archive-changed");
  return {bytes,sha256:h.digest("hex")};
}
export function privateDebCommand(args,{timeout=180000,maxBuffer=32*1024*1024}={}){
  const result=spawnSync(dpkg,args,{env:{PATH:"/usr/bin:/bin",LANG:"C",LC_ALL:"C",TZ:"UTC",SOURCE_DATE_EPOCH:"0"},encoding:"utf8",timeout,maxBuffer,killSignal:"SIGKILL"});
  if(result.error||result.signal!==null||result.status!==0||result.stderr!=="")throw fail("dpkg-command");
  return result.stdout;
}
async function privateDirectory(path){
  const st=await lstat(path);
  if(await realpath(path)!==path||!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700)throw fail("private-directory");
  return st;
}
async function assertAbsent(path){try{await lstat(path);throw fail("occupied");}catch(error){if(error.code!=="ENOENT")throw error;}}
async function verifyExtractedRoot(root,inventory){
  const actual=[];
  async function walk(dir,rel=""){
    const st=await lstat(dir);
    if(await realpath(dir)!==dir||!st.isDirectory()||st.uid!==process.getuid())throw fail("extracted-directory");
    actual.push({path:rel,type:"directory",mode:st.mode&0o777,bytes:0});
    for(const entry of await readdir(dir,{withFileTypes:true})){
      const path=rel?rel+"/"+entry.name:entry.name,full=join(dir,entry.name);
      if(!safe(path)||entry.isSymbolicLink())throw fail("extracted-path");
      if(entry.isDirectory())await walk(full,path);
      else{
        const f=await lstat(full);
        if(!entry.isFile()||!f.isFile()||f.uid!==process.getuid()||f.nlink!==1||await realpath(full)!==full)throw fail("extracted-file");
        actual.push({path,type:"file",mode:f.mode&0o777,bytes:f.size});
      }
      if(actual.length>maxRows)throw fail("archive-list-bound");
    }
  }
  await walk(root);
  if(!equal(actual.sort((a,b)=>compare(a.path,b.path)),inventory))throw fail("extracted-layout");
}
export async function rehearsePrivateDeb({sourceParent,expected,manifest,verifyFiles}){
  if(process.platform!=="linux"||process.arch!=="x64"||typeof process.getuid!=="function"||process.getuid()===0||
    dirname(sourceParent)!==await realpath("/tmp")||!/^pi-independent-packaged-install-source-[A-Za-z0-9]+$/.test(basename(sourceParent)))throw fail("scope");
  await privateDirectory(sourceParent);
  const source=join(sourceParent,"development-package");
  const original=await privateDirectory(source),inventory=privateDebInventory(expected,manifest);
  const payloadBytes=inventory.reduce((n,r)=>n+r.bytes,0),control=privateDebControl(payloadBytes);
  const fs=await statfs(sourceParent);
  // One archive plus independent extraction, with original source moved
  // rather than copied. Existing materializer target is built afterwards.
  if(Number(fs.bavail)*Number(fs.bsize)<2*payloadBytes+256*1024*1024)throw fail("disk-bound");
  const tool=await lstat(dpkg);
  // The cloud development environment maps immutable host root files to
  // nobody (65534); GitHub's real Linux runner uses uid 0. Never accept a
  // current-user-owned or writable executable, symlink or ancestor.
  if(await realpath(dpkg)!==dpkg||!tool.isFile()||![0,65534].includes(tool.uid)||tool.uid===process.getuid()||(tool.mode&0o022)!==0)throw fail("tool");
  for(const dir of ["/usr","/usr/bin"]){const meta=await lstat(dir);if(await realpath(dir)!==dir||!meta.isDirectory()||meta.uid!==tool.uid||(meta.mode&0o022)!==0)throw fail("tool");}
  const toolVersion=/^Debian 'dpkg-deb' package archive backend version ([0-9.]+) \(amd64\)\./.exec(privateDebCommand(["--version"],{maxBuffer:65536}))?.[1];
  if(!toolVersion)throw fail("tool-version");
  const scratch=await mkdtemp(join(dirname(sourceParent),"pixh-private-deb-")),owned=await privateDirectory(scratch);
  const tree=join(scratch,"archive-root"),archive=join(scratch,"private.deb"),staged=join(tree,privateDebDataPath),extracted=join(scratch,"extracted"),controlRoot=join(scratch,"control");
  let moved=false,restored=false,success=false;
  try{
    await verifyFiles(source,expected,manifest);
    await mkdir(tree,{mode:0o755});await mkdir(join(tree,"DEBIAN"),{mode:0o755});await mkdir(dirname(staged),{recursive:true,mode:0o755});
    for(const dir of [tree,join(tree,"DEBIAN"),join(tree,"opt"),dirname(staged)])await chmod(dir,0o755);
    // Exact private source inode is moved, not an extra large copy.
    await rename(source,staged);moved=true;
    const movedInfo=await privateDirectory(staged);
    if(movedInfo.dev!==original.dev||movedInfo.ino!==original.ino)throw fail("source-custody");
    await writeFile(join(tree,"DEBIAN/control"),control,{flag:"wx",mode:0o644});await chmod(join(tree,"DEBIAN/control"),0o644);
    if(!equal(await readdir(join(tree,"DEBIAN")),["control"]))throw fail("control-files");
    await verifyFiles(staged,expected,manifest);
    privateDebCommand(["--root-owner-group","-Zgzip","-z1","--build",tree,archive]);
    await chmod(archive,0o600);const proof=await privateDebArchiveProof(archive);
    if(!equal(parsePrivateDebListing(privateDebCommand(["--contents",archive])),inventory))throw fail("archive-list-mismatch");
    // Control extraction never executes script hooks. It must contain only
    // the exact original control bytes and NO maintainer scripts.
    privateDebCommand(["--control",archive,controlRoot]);
    if(!equal(await readdir(controlRoot),["control"])||await realpath(join(controlRoot,"control"))!==join(controlRoot,"control")||
      !equal(await readFile(join(controlRoot,"control")),control))throw fail("control-readback");
    const controlInfo=await lstat(join(controlRoot,"control"));
    if(!controlInfo.isFile()||controlInfo.nlink!==1||(controlInfo.mode&0o777)!==0o644)throw fail("control-mode");
    // The bounded actual member inventory was verified before extraction.
    privateDebCommand(["--extract",archive,extracted]);
    await verifyExtractedRoot(extracted,inventory);
    const admitted=join(extracted,privateDebDataPath);
    await verifyFiles(admitted,expected,manifest);await verifyFiles(staged,expected,manifest);
    if(!equal(await privateDebArchiveProof(archive),proof))throw fail("archive-mutation");
    const admittedInfo=await privateDirectory(admitted);
    if(admittedInfo.dev===movedInfo.dev&&admittedInfo.ino===movedInfo.ino)throw fail("extraction-alias");
    await assertAbsent(source);await rename(admitted,source);restored=true;
    await verifyFiles(source,expected,manifest);
    success=true;
    return {schemaVersion:1,status:"verified-actual-private-linux-deb-extraction",scope:"private-deb-format-not-system-installer",
      package:privateDebIdentity,version:privateDebVersion,architecture:"amd64",dataPath:privateDebDataPath,toolVersion,
      archive:proof,controlSha256:digest(control),dataInventorySha256:digest(JSON.stringify(inventory)),files:inventory.filter(r=>r.type==="file").length,
      directories:inventory.filter(r=>r.type==="directory").length,bytes:payloadBytes,packageManifestSha256:digest(manifest),
      actualArchiveBuilt:true,rootOwnedArchiveEntriesVerified:true,noMaintainerScripts:true,exactExtractedBytesVerified:true,extractionConsumedByMaterializer:true,
      originalSourceMovedWithoutCopy:true,privateArchiveRemoved:true,systemInstallationPerformed:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked"};
  }finally{
    // If archive work failed before promotion, restore the exact original
    // source inode to its fixed slot. Never replace an existing destination.
    if(moved&&!success){
      if(restored){const refused=join(scratch,"refused-extraction");await assertAbsent(refused);await rename(source,refused);}
      await assertAbsent(source);
      const old=await privateDirectory(staged);
      if(old.dev!==original.dev||old.ino!==original.ino)throw fail("restore-source-custody");
      await rename(staged,source);
    }
    const current=await privateDirectory(scratch);
    if(current.dev!==owned.dev||current.ino!==owned.ino)throw fail("cleanup-ownership");
    await rm(scratch,{recursive:true,force:false,maxRetries:10,retryDelay:100});
  }
}
