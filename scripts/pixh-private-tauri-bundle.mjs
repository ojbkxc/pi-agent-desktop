/** Real Tauri CLI bundle-only private Linux rehearsal over the already
 * compiled and verified development native binary. Never cargo-build,
 * activate a public config, sign, system-install or execute desktop entries. */
import {createHash} from "node:crypto";
import {constants,createReadStream} from "node:fs";
import {chmod,copyFile,lstat,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,statfs,writeFile} from "node:fs/promises";
import {basename,dirname,join,resolve} from "node:path";
import {homedir} from "node:os";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {isDeepStrictEqual as equal} from "node:util";
import {privateDebArchiveProof,privateDebCommand} from "./pixh-private-deb.mjs";
const digest=b=>createHash("sha256").update(b).digest("hex"),sha=/^[a-f0-9]{64}$/;
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const fail=code=>new Error("development-assembly-private-tauri-"+code);
export const tauriPrivateProduct="PIXH Development Bundle Rehearsal",tauriPrivatePackage="pixh-development-bundle-rehearsal",tauriPrivateVersion="0.0.0",tauriPrivateIdentifier="com.ojbkxc.pi-agent-independent-dev";
const bin="pi-agent-independent-dev",binaryRel="bin/"+bin,libRoot="usr/lib/"+tauriPrivateProduct+"/development-package",desktopPath="usr/share/applications/"+tauriPrivateProduct+".desktop",iconPath="usr/share/icons/hicolor/32x32/apps/"+bin+".png";
const cliName="@tauri-apps/cli",platformName="@tauri-apps/cli-linux-x64-gnu",cliVersion="2.12.1";
const safe=p=>typeof p==="string"&&p.length<=8192&&p.split("/").every(x=>x&&x!=="."&&x!==".."&&!/[\\\p{Cc}]/u.test(x)&&!/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i.test(x));
export const privateTauriDesktop=Buffer.from("[Desktop Entry]\nCategories=\nComment=Private PIXH development rehearsal\nExec="+bin+"\nStartupWMClass="+bin+"\nIcon="+bin+"\nName="+tauriPrivateProduct+"\nTerminal=false\nType=Application\n");
// Fixed neutral, non-public 32x32 PNG generated with standard PNG chunks.
export const privateTauriIcon=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR42mNwcAugKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAHw6WC7loioVAAAAAElFTkSuQmCC","base64");
export const privateTauriConfig=Object.freeze({productName:tauriPrivateProduct,mainBinaryName:bin,version:tauriPrivateVersion,identifier:tauriPrivateIdentifier,
  build:{beforeBundleCommand:"",frontendDist:"payload"},app:{windows:[],security:{capabilities:[{identifier:"private-bundle-metadata-only",windows:["main"],permissions:[]}]}},
  bundle:{active:true,targets:["deb"],icon:["icons/32x32.png"],resources:{"payload/resources":"development-package/resources/","payload/manifest.json":"development-package/manifest.json"},
    createUpdaterArtifacts:false,shortDescription:"Private PIXH development rehearsal",longDescription:"Private development rehearsal, not public release",linux:{deb:{depends:["libayatana-appindicator3-1 | libappindicator3-1"]}}},
  plugins:{updater:{endpoints:[],pubkey:""}}});
export function createPrivateTauriCliLock(original){
  const packages=original?.packages,cli=packages?.["node_modules/"+cliName];
  if(original?.lockfileVersion!==3||cli?.version!==cliVersion||!cli.optionalDependencies||Object.keys(cli.optionalDependencies).length>20||
    !Object.hasOwn(cli.optionalDependencies,platformName))throw fail("cli-lock");
  const dependencies={[cliName]:cliVersion,[platformName]:cliVersion},name="pixh-private-tauri-tool-rehearsal",version="0.0.0";
  const projected={name,version,lockfileVersion:3,requires:true,packages:{"":{name,version,dependencies}}};
  for(const packageName of [cliName,...Object.keys(cli.optionalDependencies).sort(cmp)]){
    const row=packages["node_modules/"+packageName];
    if(!packageName.startsWith("@tauri-apps/cli")||row?.version!==cliVersion||typeof row.integrity!=="string"||!/^sha512-[A-Za-z0-9+/=]+$/.test(row.integrity)||
      row.resolved!=="https://registry.npmjs.org/"+packageName+"/-/"+packageName.split("/").at(-1)+"-"+cliVersion+".tgz")throw fail("cli-lock");
    const copy=structuredClone(row);delete copy.dev;
    if(packageName===platformName)delete copy.optional;
    projected.packages["node_modules/"+packageName]=copy;
  }
  return {packageJson:{name,version,private:true,dependencies},lock:projected};
}
const maxDirectoryMetadataBytes=512*1024*1024,maxIndividualDirectoryBytes=16*1024*1024;
// Tauri CLI 2.12.1 generate_control_file uses integer division of the
// original data tree's metadata lengths, including the root and directories.
// Tar directory rows have size 0 and cannot reconstruct this filesystem-
// dependent value. Keep the ordered measured directory inventory separately.
// Source: tauri-apps/tauri tag tauri-cli-v2.12.1, debian.rs,
// generate_control_file / total_dir_size.
export function privateTauriDirectoryProof(archiveRows,directoryRows){
  if(!Array.isArray(archiveRows)||archiveRows.length>60000||!Array.isArray(directoryRows))throw fail("directory-metadata-bound");
  const paths=[".",...archiveRows.filter(row=>row.type==="directory").map(row=>row.path)].sort(cmp);
  if(directoryRows.length!==paths.length||new Set(paths).size!==paths.length)throw fail("directory-metadata-layout");
  let bytes=0;
  const rows=directoryRows.map((row,i)=>{
    if(!row||!equal(Object.keys(row).sort(),["bytes","path"])||row.path!==paths[i]||
      !Number.isSafeInteger(row.bytes)||row.bytes<0||row.bytes>maxIndividualDirectoryBytes)throw fail("directory-metadata-row");
    bytes+=row.bytes;if(bytes>maxDirectoryMetadataBytes)throw fail("directory-metadata-bound");
    return {path:row.path,bytes:row.bytes};
  });
  const serialized=JSON.stringify(rows);if(Buffer.byteLength(serialized)>8*1024*1024)throw fail("directory-metadata-bound");
  return {rows,bytes,sha256:digest(serialized)};
}
export function privateTauriControl(bytes,directoryBytes){
  if(!Number.isSafeInteger(bytes)||bytes<1||bytes>1664*1024*1024||!Number.isSafeInteger(directoryBytes)||directoryBytes<0||directoryBytes>maxDirectoryMetadataBytes)throw fail("control-bound");
  return Buffer.from(["Package: "+tauriPrivatePackage,"Version: "+tauriPrivateVersion,"Architecture: amd64","Installed-Size: "+Math.floor((bytes+directoryBytes)/1024),
    "Maintainer: Private CI Rehearsal","Priority: optional","Depends: libayatana-appindicator3-1 | libappindicator3-1, libwebkit2gtk-4.1-0, libgtk-3-0",
    "Description: Private PIXH development rehearsal"," Private development rehearsal, not public release",""].join("\n"));
}
export function privateTauriRows(expected,manifest){
  const rows=new Map();
  const directory=path=>{if(rows.has(path)){if(rows.get(path).type!=="directory")throw fail("row-collision");return;}rows.set(path,{path,type:"directory",mode:0o755,bytes:0});};
  const add=(path,bytes,mode)=>{if(!safe(path)||rows.has(path)||!Number.isSafeInteger(bytes)||bytes<0)throw fail("row-bound");
    for(let p=dirname(path);p!==".";p=dirname(p))directory(p);
    rows.set(path,{path,type:"file",mode,bytes});};
  for(const [rel,row] of expected){
    if(!safe(rel)||!sha.test(row.sha256)||!(rel===binaryRel||rel.startsWith("resources/")))throw fail("row");
    // Tauri's actual Debian bundler normalizes executable files to 0755
    // and ordinary documents to 0644; private materializer modes restore
    // only after exact archive mode/byte readback.
    add(rel===binaryRel?"usr/bin/"+bin:libRoot+"/"+rel,row.bytes,row.mode&0o111?0o755:0o644);
  }
  add(libRoot+"/manifest.json",manifest.length,0o644);add(desktopPath,privateTauriDesktop.length,0o644);add(iconPath,privateTauriIcon.length,0o644);
  const result=[...rows.values()].sort((a,b)=>cmp(a.path,b.path));
  if(result.length>60000||result.reduce((n,r)=>n+r.bytes,0)>1664*1024*1024)throw fail("row-bound");
  return result;
}
export function parseTauriDebListing(stdout){
  if(typeof stdout!=="string"||Buffer.byteLength(stdout)>32*1024*1024)throw fail("listing-bound");
  const rows=[],seen=new Set();
  for(const line of stdout.trimEnd().split("\n")){
    const m=/^([d-])([rwx-]{9}) (?:0\/0|root\/root) +([0-9]+) \d{4}-\d{2}-\d{2} \d{2}:\d{2} (.*)$/.exec(line);
    if(!m)throw fail("archive-member");
    const path=m[4],bytes=Number(m[3]),type=m[1]==="d"?"directory":"file";let mode=0;
    for(let i=0;i<9;i++){if(m[2][i]==="rwx"[i%3])mode|=1<<(8-i);else if(m[2][i]!=="-")throw fail("archive-mode");}
    if(!safe(path)||seen.has(path)||!Number.isSafeInteger(bytes)||bytes<0||(type==="directory"&&bytes!==0))throw fail("archive-path");
    seen.add(path);rows.push({path,type,mode,bytes});if(rows.length>60000)throw fail("listing-bound");
  }
  return rows.sort((a,b)=>cmp(a.path,b.path));
}
async function fileHash(path,algorithm="sha256"){
  const st=await lstat(path),h=createHash(algorithm);let bytes=0;
  if(await realpath(path)!==path||!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||st.size>512*1024*1024)throw fail("file");
  for await(const part of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})){bytes+=part.length;h.update(part);}
  const after=await lstat(path);if(bytes!==st.size||after.size!==st.size||after.ino!==st.ino||after.dev!==st.dev||after.mode!==st.mode||after.uid!==st.uid||after.nlink!==1)throw fail("file-changed");
  return {bytes,hash:h.digest("hex"),mode:st.mode&0o777};
}
async function verifyGeneratedDataTree(root,archiveRows,expected,manifest){
  const expectedRows=new Map(archiveRows.map(row=>[row.path,row])),fileHashes=new Map();
  for(const [rel,row] of expected)fileHashes.set(rel===binaryRel?"usr/bin/"+bin:libRoot+"/"+rel,row.sha256);
  fileHashes.set(libRoot+"/manifest.json",digest(manifest));fileHashes.set(desktopPath,digest(privateTauriDesktop));fileHashes.set(iconPath,digest(privateTauriIcon));
  const seen=new Set(),directories=[];
  async function walk(dir,rel="."){
    const initial=await lstat(dir);
    if(await realpath(dir)!==dir||!initial.isDirectory()||initial.uid!==process.getuid()||(initial.mode&0o7000)!==0||
      !Number.isSafeInteger(initial.size)||initial.size<0||initial.size>maxIndividualDirectoryBytes)throw fail("generated-directory");
    directories.push({path:rel,bytes:initial.size});
    for(const entry of await readdir(dir,{withFileTypes:true})){
      const path=rel==="."?entry.name:rel+"/"+entry.name,full=join(dir,entry.name),expectedRow=expectedRows.get(path),st=await lstat(full);
      if(!safe(path)||!expectedRow||seen.has(path)||entry.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o7000)!==0||await realpath(full)!==full)throw fail("generated-member");
      seen.add(path);
      if(entry.isDirectory()&&st.isDirectory()&&expectedRow.type==="directory")await walk(full,path);
      else if(entry.isFile()&&st.isFile()&&st.nlink===1&&expectedRow.type==="file"){
        const proof=await fileHash(full);
        if(proof.bytes!==expectedRow.bytes||proof.hash!==fileHashes.get(path)||(proof.mode&0o111?0o755:0o644)!==expectedRow.mode)throw fail("generated-byte");
      }else throw fail("generated-member");
    }
    const after=await lstat(dir);
    if(after.dev!==initial.dev||after.ino!==initial.ino||after.uid!==initial.uid||after.mode!==initial.mode||after.size!==initial.size||
      after.mtimeMs!==initial.mtimeMs||after.ctimeMs!==initial.ctimeMs)throw fail("generated-directory-changed");
  }
  await walk(root);
  if(seen.size!==archiveRows.length||fileHashes.size!==archiveRows.filter(r=>r.type==="file").length)throw fail("generated-layout");
  directories.sort((a,b)=>cmp(a.path,b.path));
  return privateTauriDirectoryProof(archiveRows,directories);
}
async function privateDir(path){
  const st=await lstat(path);if(await realpath(path)!==path||!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o777)!==0o700)throw fail("private-directory");return st;
}
async function absent(path){try{await lstat(path);throw fail("occupied");}catch(error){if(error.code!=="ENOENT")throw error;}}
function command(exe,args,{cwd,env,phase,timeout=180000,maxBuffer=4*1024*1024}){
  const r=spawnSync(exe,args,{cwd,env,encoding:"utf8",timeout,maxBuffer,killSignal:"SIGKILL"});
  if(r.error||r.signal!==null||r.status!==0){
    if(!["cli-install","cli-version","bundle"].includes(phase))throw fail("tool-command");
    console.error(JSON.stringify({phase:"private-tauri-"+phase,exitCode:r.status,signal:r.signal,errorCode:typeof r.error?.code==="string"&&/^[A-Z0-9_]+$/.test(r.error.code)?r.error.code:null}));
    throw fail(phase+"-command");
  }
  return r.stdout;
}
async function cliTool({scratch,readCommitted,localFixture=false}){
  const projected=createPrivateTauriCliLock(JSON.parse(readCommitted("package-lock.json"))),lockBytes=Buffer.from(JSON.stringify(projected.lock,null,2)+"\n");
  let cliRoot;
  if(localFixture){
    if(process.env.GITHUB_ACTIONS==="true")throw fail("local-fixture-in-ci");
    cliRoot=await realpath(fileURLToPath(new URL("../node_modules",import.meta.url)));
  }else{
    if(process.env.GITHUB_ACTIONS!=="true")throw fail("ci-only");
    const dir=join(scratch,"cli"),home=join(scratch,"cli-home");
    await mkdir(dir,{mode:0o700});await mkdir(home,{mode:0o700});
    for(const name of ["empty-user-config","empty-global-config"])await writeFile(join(home,name),"",{flag:"wx",mode:0o600});
    await writeFile(join(dir,"package.json"),JSON.stringify(projected.packageJson)+"\n",{flag:"wx",mode:0o600});
    await writeFile(join(dir,"package-lock.json"),lockBytes,{flag:"wx",mode:0o600});
    const node=await realpath(process.execPath),npm=resolve(dirname(node),"../lib/node_modules/npm/bin/npm-cli.js");
    if(await realpath(npm)!==npm)throw fail("cli-install-tool");
    command(node,[npm,"ci","--ignore-scripts","--omit=optional","--no-audit","--no-fund"],{cwd:dir,phase:"cli-install",timeout:180000,
      env:{PATH:dirname(node)+":/usr/bin:/bin",HOME:home,TMPDIR:home,LANG:"C",LC_ALL:"C",npm_config_registry:"https://registry.npmjs.org/",npm_config_userconfig:join(home,"empty-user-config"),npm_config_globalconfig:join(home,"empty-global-config"),npm_config_cache:join(home,"cache"),npm_config_update_notifier:"false"}});
    if(!equal(await readFile(join(dir,"package-lock.json")),lockBytes))throw fail("cli-lock-mutated");
    cliRoot=join(dir,"node_modules");
    if(!equal((await readdir(join(cliRoot,"@tauri-apps"))).sort(),["cli","cli-linux-x64-gnu"]))throw fail("cli-install-closure");
  }
  const cli=join(cliRoot,cliName,"tauri.js"),native=join(cliRoot,platformName,"cli.linux-x64-gnu.node");
  for(const name of [cliName,platformName]){
    const path=join(cliRoot,name,"package.json"),meta=JSON.parse(await readFile(path));if(meta.name!==name||meta.version!==cliVersion||await realpath(path)!==path)throw fail("cli-identity");
  }
  if(await realpath(cli)!==cli||await realpath(native)!==native)throw fail("cli-identity");
  // Local fixture packages live in the known shared read-only checkout and
  // may have a different owner; only the isolated CI packages are required
  // current-user-owned. Hash both exact tool entry files independently.
  const hash=async path=>{const st=await lstat(path),h=createHash("sha256");if(!st.isFile()||st.nlink!==1||st.size>64*1024*1024||(!localFixture&&st.uid!==process.getuid()))throw fail("cli-file");for await(const chunk of createReadStream(path))h.update(chunk);return h.digest("hex");};
  const treeProof=async()=>{
    const rows=[];let bytes=0;
    const walk=async(dir,rel)=>{
      for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>cmp(a.name,b.name))){
        const path=rel+"/"+entry.name,full=join(dir,entry.name);
        if(!safe(path)||entry.isSymbolicLink()||await realpath(full)!==full)throw fail("cli-tree");
        if(entry.isDirectory())await walk(full,path);
        else if(entry.isFile()){const st=await lstat(full);bytes+=st.size;if(bytes>128*1024*1024)throw fail("cli-tree-bound");rows.push({path,bytes:st.size,sha256:await hash(full)});}
        else throw fail("cli-tree");
        if(rows.length>2000)throw fail("cli-tree-bound");
      }
    };
    for(const name of [cliName,platformName])await walk(join(cliRoot,name),name);
    rows.sort((a,b)=>cmp(a.path,b.path));
    return {files:rows.length,bytes,sha256:digest(JSON.stringify(rows))};
  };
  return {cli,native,lockSha256:digest(lockBytes),cliSha256:await hash(cli),nativeSha256:await hash(native),tree:await treeProof(),treeProof,hash};
}
export async function rehearsePrivateTauriBundle({sourceParent,expected,manifest,verifyFiles,readCommitted,localFixture=false}){
  if(process.platform!=="linux"||process.arch!=="x64"||process.getuid()===0||dirname(sourceParent)!==await realpath("/tmp")||
    !/^pi-independent-packaged-install-source-[A-Za-z0-9]+$/.test(basename(sourceParent)))throw fail("scope");
  const source=join(sourceParent,"development-package"),prior=await privateDir(source),archiveRows=privateTauriRows(expected,manifest),payloadBytes=archiveRows.reduce((n,r)=>n+r.bytes,0);
  const fs=await statfs(sourceParent);if(Number(fs.bavail)*Number(fs.bsize)<3*payloadBytes+256*1024*1024)throw fail("disk-bound");
  const scratch=await mkdtemp(join(dirname(sourceParent),"pixh-private-tauri-")),owned=await privateDir(scratch);
  const project=join(scratch,"project"),tauri=join(project,"src-tauri"),payload=join(tauri,"payload"),target=join(tauri,"target"),debug=join(target,"debug"),home=join(scratch,"home");
  let moved=false,promoted=false,success=false;
  try{
    const tool=await cliTool({scratch,readCommitted,localFixture});
    await mkdir(debug,{recursive:true,mode:0o700});await mkdir(join(tauri,"src"),{mode:0o700});await mkdir(join(tauri,"icons"),{mode:0o700});await mkdir(home,{mode:0o700});
    await verifyFiles(source,expected,manifest);await rename(source,payload);moved=true;
    if((await privateDir(payload)).ino!==prior.ino)throw fail("source-custody");
    await copyFile(join(payload,binaryRel),join(debug,bin),constants.COPYFILE_EXCL);await chmod(join(debug,bin),0o700);
    const configBytes=Buffer.from(JSON.stringify(privateTauriConfig,null,2)+"\n");
    await writeFile(join(tauri,"tauri.conf.json"),configBytes,{flag:"wx",mode:0o600});
    await writeFile(join(tauri,"Cargo.toml"),'[package]\nname = "'+tauriPrivatePackage+'"\nversion = "0.0.0"\nedition = "2021"\ndescription = "Private PIXH development bundle rehearsal"\nauthors = ["Private CI Rehearsal"]\n[[bin]]\nname = "'+bin+'"\npath = "src/main.rs"\n',{flag:"wx",mode:0o600});
    await writeFile(join(tauri,"src/main.rs"),'compile_error!("bundle-only rehearsal must never compile");\n',{flag:"wx",mode:0o600});
    await writeFile(join(project,"package.json"),"{}\n",{flag:"wx",mode:0o600});await writeFile(join(tauri,"icons/32x32.png"),privateTauriIcon,{flag:"wx",mode:0o600});
    const node=await realpath(process.execPath),env={PATH:process.env.PATH,HOME:home,TMPDIR:home,LANG:"C",LC_ALL:"C",TZ:"UTC",CI:"true",CARGO_NET_OFFLINE:"true",
      CARGO_HOME:join(home,"cargo"),RUSTUP_HOME:process.env.RUSTUP_HOME??join(homedir(),".rustup"),CARGO_TARGET_DIR:target};
    const version=command(node,[tool.cli,"--version"],{cwd:project,env,phase:"cli-version"}).trim();
    if(version!=="tauri-cli "+cliVersion)throw fail("cli-version");
    command(node,[tool.cli,"bundle","--debug","--bundles","deb","--no-sign","--no-binary-patching","--ci"],{cwd:project,env,phase:"bundle",timeout:240000});
    const bundleDir=join(debug,"bundle/deb"),archiveName=tauriPrivateProduct+"_0.0.0_amd64.deb",archive=join(bundleDir,archiveName);
    if(!equal((await readdir(bundleDir)).sort(),[archiveName,archiveName.slice(0,-4)].sort()))throw fail("bundle-output");
    await chmod(archive,0o600);const archiveProof=await privateDebArchiveProof(archive);
    if(!equal(parseTauriDebListing(privateDebCommand(["--contents",archive])),archiveRows))throw fail("archive-members");
    const extracted=join(scratch,"extracted"),control=join(scratch,"control");
    privateDebCommand(["--control",archive,control]);privateDebCommand(["--extract",archive,extracted]);
    if(!equal((await readdir(control)).sort(),["control","md5sums"]))throw fail("control-files");
    const controlBytes=await readFile(join(control,"control"));
    // Recompute the exact upstream size from independently verified actual
    // pre-archive generated data bytes and directory metadata; archive rows
    // alone intentionally carry no filesystem directory metadata lengths.
    const dataTree=join(bundleDir,archiveName.slice(0,-4),"data");
    const directoryMetadata=await verifyGeneratedDataTree(dataTree,archiveRows,expected,manifest);
    const installedSizeKiB=Math.floor((payloadBytes+directoryMetadata.bytes)/1024);
    if(!equal(controlBytes,privateTauriControl(payloadBytes,directoryMetadata.bytes)))throw fail("control-metadata");
    const md5=await readFile(join(control,"md5sums"),"utf8"),md5Rows=new Map();
    for(const line of md5.trimEnd().split("\n")){const m=/^([a-f0-9]{32})  (.+)$/.exec(line);if(!m||md5Rows.has(m[2])||!safe(m[2]))throw fail("control-md5");md5Rows.set(m[2],m[1]);}
    const actual=[];async function walk(dir,rel=""){for(const entry of await readdir(dir,{withFileTypes:true})){const path=rel?rel+"/"+entry.name:entry.name,full=join(dir,entry.name),st=await lstat(full);
      if(!safe(path)||entry.isSymbolicLink()||await realpath(full)!==full||st.uid!==process.getuid())throw fail("extracted-member");
      if(entry.isDirectory()){actual.push({path,type:"directory",bytes:0,mode:st.mode&0o777});await walk(full,path);}
      else if(entry.isFile()&&st.nlink===1){actual.push({path,type:"file",bytes:st.size,mode:st.mode&0o777});const proof=await fileHash(full,"md5");if(proof.hash!==md5Rows.get(path))throw fail("control-md5");}
      else throw fail("extracted-member");
    }}
    await walk(extracted);
    if(!equal(actual.sort((a,b)=>cmp(a.path,b.path)),archiveRows)||md5Rows.size!==archiveRows.filter(r=>r.type==="file").length)throw fail("extracted-layout");
    if(!equal(await readFile(join(extracted,desktopPath)),privateTauriDesktop)||!equal(await readFile(join(extracted,iconPath)),privateTauriIcon))throw fail("desktop-metadata");
    const reproject=join(extracted,libRoot);
    await mkdir(join(reproject,"bin"),{mode:0o700});
    await rename(join(extracted,"usr/bin",bin),join(reproject,binaryRel));
    for(const [rel,row] of [...expected,["manifest.json",{bytes:manifest.length,sha256:digest(manifest),mode:0o600}]]){
      const path=join(reproject,rel),proof=await fileHash(path);
      if(proof.bytes!==row.bytes||proof.hash!==row.sha256)throw fail("extracted-byte");
      await chmod(path,row.mode);
      for(let dir=dirname(path);dir!==dirname(reproject);dir=dirname(dir))await chmod(dir,0o700);
    }
    await verifyFiles(reproject,expected,manifest);await verifyFiles(payload,expected,manifest);
    if(!equal(await privateDebArchiveProof(archive),archiveProof)||await tool.hash(tool.cli)!==tool.cliSha256||await tool.hash(tool.native)!==tool.nativeSha256||!equal(await tool.treeProof(),tool.tree))throw fail("bundle-mutation");
    await absent(source);await rename(reproject,source);promoted=true;await verifyFiles(source,expected,manifest);
    success=true;
    return {schemaVersion:1,status:"verified-actual-private-tauri-deb-bundle",scope:"tauri-bundle-only-private-development-not-system-install",package:tauriPrivatePackage,product:tauriPrivateProduct,
      version:tauriPrivateVersion,identifier:tauriPrivateIdentifier,architecture:"amd64",toolVersion:cliVersion,cliLockSha256:tool.lockSha256,cliSha256:tool.cliSha256,cliNativeSha256:tool.nativeSha256,cliTree:tool.tree,
      configSha256:digest(configBytes),archive:archiveProof,controlSha256:digest(controlBytes),directoryMetadata,installedSizeKiB,archiveRowsSha256:digest(JSON.stringify(archiveRows)),desktopSha256:digest(privateTauriDesktop),iconSha256:digest(privateTauriIcon),
      files:archiveRows.filter(r=>r.type==="file").length,bytes:payloadBytes,packageManifestSha256:digest(manifest),actualTauriBundleBuilt:true,noNativeRebuild:true,noBinaryPatching:true,
      exactExtractedBytesVerified:true,archiveModeNormalizationVerified:true,privateModesRestored:true,desktopNotRegistered:true,noMaintainerScripts:true,extractionConsumedByMaterializer:true,
      temporaryBundleRemoved:true,systemInstallationPerformed:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked"};
  }finally{
    if(moved&&!success){if(promoted){const rejected=join(scratch,"refused");await absent(rejected);await rename(source,rejected);}await absent(source);await rename(payload,source);}
    const current=await privateDir(scratch);if(current.ino!==owned.ino||current.dev!==owned.dev)throw fail("cleanup-ownership");await rm(scratch,{recursive:true,force:false,maxRetries:10,retryDelay:100});
  }
}
