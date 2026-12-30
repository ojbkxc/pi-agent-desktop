import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {privateDebControl,privateDebDataPath,privateDebIdentity,privateDebInventory,privateDebVersion,parsePrivateDebListing,rehearsePrivateDeb} from "./pixh-private-deb.mjs";
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
async function fixture(t){
  const sourceParent=await mkdtemp(join(tmpdir(),"pi-independent-packaged-install-source-")),source=join(sourceParent,"development-package");
  t.after(()=>rm(sourceParent,{recursive:true,force:true}));
  const expected=new Map(),manifest=Buffer.from('{"private":"synthetic archive fixture, not a native executable"}\n');
  const files=new Map([["bin/pi-agent-independent-dev",["synthetic executable-path bytes",0o700]],["resources/server/space name.js",["synthetic server bytes",0o600]],["resources/node/node_modules/npm/bin/npm-cli.js",["synthetic npm path",0o600]],["manifest.json",[manifest,0o600]]]);
  for(const [path,[value,mode]] of files){
    const bytes=Buffer.from(value),target=join(source,path);
    await mkdir(dirname(target),{recursive:true,mode:0o700});await writeFile(target,bytes,{mode,flag:"wx"});await chmod(target,mode);
    if(path!=="manifest.json")expected.set(path,{bytes:bytes.length,sha256:digest(bytes),mode});
  }
  async function verifyFiles(root){
    const paths=[];
    async function walk(dir,rel=""){
      for(const entry of await readdir(dir,{withFileTypes:true})){
        const child=rel?rel+"/"+entry.name:entry.name,full=join(dir,entry.name);
        if(entry.isDirectory())await walk(full,child);else{
          assert.ok(entry.isFile());const f=files.get(child);assert.ok(f,child);
          assert.deepEqual(await readFile(full),Buffer.from(f[0]));
          assert.equal((await lstat(full)).mode&0o777,f[1]);paths.push(child);
        }
      }
    }
    await walk(root);
    assert.deepEqual(paths.sort(),[...files.keys()].sort());
  }
  return {sourceParent,source,expected,manifest,verifyFiles};
}

test("actual dpkg-deb private archive builds/extracts exact synthetic bytes and replaces source only with independent extraction",{skip:process.platform!=="linux"||process.arch!=="x64"||process.getuid()===0},async t=>{
  const f=await fixture(t),before=await lstat(f.source),r=await rehearsePrivateDeb(f);
  assert.equal(r.status,"verified-actual-private-linux-deb-extraction");
  assert.equal(r.package,privateDebIdentity);assert.equal(r.version,privateDebVersion);
  assert.equal(r.systemInstallationPerformed,false);assert.equal(r.publicIdentityActivated,false);
  assert.equal(r.extractionConsumedByMaterializer,true);
  assert.equal(r.noMaintainerScripts,true);
  assert.ok(r.archive.bytes>0);assert.match(r.archive.sha256,/^[a-f0-9]{64}$/);
  assert.equal(r.dataInventorySha256,digest(JSON.stringify(privateDebInventory(f.expected,f.manifest))));
  assert.equal(r.controlSha256,digest(privateDebControl(r.bytes)));
  assert.notEqual((await lstat(f.source)).ino,before.ino);
  await f.verifyFiles(f.source);
  assert.deepEqual(await readdir(f.sourceParent),["development-package"]);
});

test("actual archive failure before promotion restores exact former source inode and bytes",{skip:process.platform!=="linux"||process.arch!=="x64"||process.getuid()===0},async t=>{
  const f=await fixture(t),before=await lstat(f.source);
  await assert.rejects(rehearsePrivateDeb({...f,verifyFiles:async root=>{
    await f.verifyFiles(root);
    if(root.includes("/extracted/"))throw new Error("synthetic extraction audit refusal");
  }}),/synthetic extraction audit refusal/);
  assert.equal((await lstat(f.source)).ino,before.ino);
  await f.verifyFiles(f.source);
});
test("Debian archive listing rejects traversal, non-root or special/aliased members and conflicting paths",()=>{
  const root="drwxr-xr-x root/root         0 1970-01-01 00:00 ./";
  const ordinary="-rw------- root/root         2 1970-01-01 00:00 ./"+privateDebDataPath+"/space name.js";
  assert.equal(parsePrivateDebListing(root+"\n"+ordinary+"\n")[1].path,privateDebDataPath+"/space name.js");
  for(const line of [ordinary.replace("root/root","agent/agent"),ordinary.replace("-rw-------","lrwxrwxrwx"),
    ordinary.replace(privateDebDataPath,"../out"),ordinary.replace("-rw-------","-rws------"),
    ordinary+"\n"+ordinary])assert.throws(()=>parsePrivateDebListing(root+"\n"+line),/private-deb-archive/);
});

test("actual post-extraction promotion rejection rolls back rather than replacing prior source",{skip:process.platform!=="linux"||process.arch!=="x64"||process.getuid()===0},async t=>{
  const f=await fixture(t),before=await lstat(f.source);
  let sourceChecks=0;
  await assert.rejects(rehearsePrivateDeb({...f,verifyFiles:async root=>{
    await f.verifyFiles(root);
    if(root===f.source&&++sourceChecks===2)throw new Error("synthetic promoted source refusal");
  }}),/synthetic promoted source refusal/);
  assert.equal(sourceChecks,2);
  assert.equal((await lstat(f.source)).ino,before.ino);
  await f.verifyFiles(f.source);
  assert.deepEqual(await readdir(f.sourceParent),["development-package"]);
});
