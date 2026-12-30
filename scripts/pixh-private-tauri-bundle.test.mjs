import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from "node:fs/promises";
import {readFileSync} from "node:fs";
import {dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {createPrivateTauriCliLock,privateTauriConfig,privateTauriControl,privateTauriDirectoryProof,privateTauriRows,rehearsePrivateTauriBundle,parseTauriDebListing} from "./pixh-private-tauri-bundle.mjs";
const digest=b=>createHash("sha256").update(b).digest("hex");
const readCommitted=path=>readFileSync(new URL("../"+path,import.meta.url));
test("minimal CLI projection preserves exact locked public package integrity, rejects substituted metadata",()=>{
  const source=JSON.parse(readCommitted("package-lock.json")),projection=createPrivateTauriCliLock(source);
  for(const [path,row] of Object.entries(projection.lock.packages))if(path){
    assert.equal(row.integrity,source.packages[path].integrity);assert.equal(row.resolved,source.packages[path].resolved);
  }
  assert.deepEqual(projection.packageJson.dependencies,{"@tauri-apps/cli":"2.12.1","@tauri-apps/cli-linux-x64-gnu":"2.12.1"});
  const invalid=structuredClone(source);invalid.packages["node_modules/@tauri-apps/cli"].resolved="https://example.invalid/cli.tgz";
  assert.throws(()=>createPrivateTauriCliLock(invalid),/cli-lock/);
  assert.equal(privateTauriConfig.bundle.createUpdaterArtifacts,false);
});
test("actual pinned local Tauri CLI generates real private deb from existing ELF and fixture resources, reprojects exact bytes/modes",{skip:process.platform!=="linux"||process.arch!=="x64"||process.getuid()===0||process.env.GITHUB_ACTIONS==="true"},async t=>{
  // No native build; /usr/bin/true is only a small known ELF fixture, never
  // executed. Actual candidate uses the verified dedicated native binary.
  const parent=await mkdtemp(join(tmpdir(),"pi-independent-packaged-install-source-")),source=join(parent,"development-package");
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const files=new Map(),expected=new Map(),manifest=Buffer.from('{"scope":"synthetic local bundle fixture"}\n');
  for(const [rel,bytes,mode] of [["bin/pi-agent-independent-dev",await readFile("/usr/bin/true"),0o700],["resources/node/node",await readFile("/usr/bin/true"),0o700],["resources/server/space name.js",Buffer.from("fixture data"),0o600],
    // Enough actual generated directories to expose the upstream Installed-Size
    // metadata calculation even on the cloud's small-directory tmpfs.
    ...Array.from({length:128},(_,i)=>["resources/server/nested-"+i+"/fixture.txt",Buffer.from("fixture "+i),0o600]),
    ["manifest.json",manifest,0o600]]){
    const path=join(source,rel);await mkdir(dirname(path),{recursive:true,mode:0o700});await writeFile(path,bytes,{mode,flag:"wx"});await chmod(path,mode);files.set(rel,{bytes,mode});
    if(rel!=="manifest.json")expected.set(rel,{bytes:bytes.length,sha256:digest(bytes),mode});
  }
  const verifyFiles=async root=>{
    const actual=[];
    async function walk(dir,rel=""){for(const entry of await readdir(dir,{withFileTypes:true})){const path=rel?rel+"/"+entry.name:entry.name,full=join(dir,entry.name);if(entry.isDirectory())await walk(full,path);else{
      assert.ok(entry.isFile());const f=files.get(path);assert.ok(f,path);assert.deepEqual(await readFile(full),f.bytes);assert.equal((await lstat(full)).mode&0o777,f.mode);actual.push(path);
    }}}
    await walk(root);assert.deepEqual(actual.sort(),[...files.keys()].sort());
  };
  const before=await lstat(source);
  const result=await rehearsePrivateTauriBundle({sourceParent:parent,expected,manifest,verifyFiles,readCommitted,localFixture:true});
  assert.equal(result.status,"verified-actual-private-tauri-deb-bundle");assert.equal(result.noNativeRebuild,true);assert.equal(result.noBinaryPatching,true);
  assert.equal(result.privateModesRestored,true);assert.equal(result.systemInstallationPerformed,false);assert.equal(result.publicIdentityActivated,false);
  assert.equal(result.archiveRowsSha256,digest(JSON.stringify(privateTauriRows(expected,manifest))));
  const rows=privateTauriRows(expected,manifest),directoryMetadata=privateTauriDirectoryProof(rows,result.directoryMetadata.rows),payloadBytes=rows.reduce((n,r)=>n+r.bytes,0);
  assert.deepEqual(result.directoryMetadata,directoryMetadata);assert.ok(directoryMetadata.rows.length>128);
  assert.equal(result.installedSizeKiB,Math.floor((payloadBytes+directoryMetadata.bytes)/1024));
  assert.equal(result.controlSha256,digest(privateTauriControl(payloadBytes,directoryMetadata.bytes)));
  const wrong=privateTauriControl(payloadBytes,0).toString().replace(/Installed-Size: [0-9]+/,"Installed-Size: "+Math.ceil(payloadBytes/1024));
  assert.notEqual(result.controlSha256,digest(wrong),"old file-only ceiling prediction must fail for real generated directories");
  t.diagnostic(JSON.stringify({payloadBytes,directories:directoryMetadata.rows.length,directoryMetadataBytes:directoryMetadata.bytes,oldInstalledSizeKiB:Math.ceil(payloadBytes/1024),actualInstalledSizeKiB:result.installedSizeKiB}));
  assert.notEqual((await lstat(source)).ino,before.ino);await verifyFiles(source);
});
test("Tauri package list rejects non-root, special members and traversal",()=>{
  const line="-rw-r--r-- 0/0 2 2026-12-30 13:51 usr/lib/fixture data";
  assert.equal(parseTauriDebListing(line)[0].path,"usr/lib/fixture data");
  for(const invalid of [line.replace("0/0","1000/1000"),line.replace("-rw-r--r--","lrwxrwxrwx"),line.replace("usr/lib","../other")])assert.throws(()=>parseTauriDebListing(invalid),/private-tauri-archive/);
});

test("Tauri installed size proof requires exact ordered generated directory inventory and bounded metadata",()=>{
  const expected=new Map([["bin/pi-agent-independent-dev",{bytes:1025,sha256:"a".repeat(64),mode:0o700}],["resources/server/x",{bytes:1,sha256:"b".repeat(64),mode:0o600}]]);
  const archiveRows=privateTauriRows(expected,Buffer.from("{}")),rows=[{path:".",bytes:4096},...archiveRows.filter(r=>r.type==="directory").map(r=>({path:r.path,bytes:4096}))];
  const proof=privateTauriDirectoryProof(archiveRows,rows);
  assert.equal(proof.bytes,rows.length*4096);assert.equal(proof.sha256,digest(JSON.stringify(rows)));
  assert.match(privateTauriControl(1025,4096).toString(),/Installed-Size: 5\n/);
  for(const invalid of [rows.slice(1),[...rows,rows[0]],[...rows].reverse(),[{...rows[0],path:"foreign"},...rows.slice(1)],[{...rows[0],bytes:16*1024*1024+1},...rows.slice(1)],[{...rows[0],bytes:-1},...rows.slice(1)],[{...rows[0],extra:true},...rows.slice(1)]])
    assert.throws(()=>privateTauriDirectoryProof(archiveRows,invalid),/private-tauri-directory-metadata/);
  assert.throws(()=>privateTauriControl(1025,NaN),/control-bound/);
});
