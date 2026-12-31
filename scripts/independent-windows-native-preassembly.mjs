/** Actual Windows x64 development PE + pinned Node/npm portable byte package.
 * Not a Windows installer, WebView launch, secure Windows V2/storage or
 * self-contained application. No real profile, provider, signing or update. */
import {createHash,randomBytes} from "node:crypto";
import {constants,createReadStream} from "node:fs";
import {copyFile,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rename,rm,writeFile} from "node:fs/promises";
import {basename,dirname,join,resolve,normalize} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath,pathToFileURL} from "node:url";
import {spawn,spawnSync} from "node:child_process";
import {isDeepStrictEqual as equal} from "node:util";
import {createIndependentInventory,noticeFiles} from "./independent-release-inventory.mjs";
import {candidateRun} from "./independent-evidence-run.mjs";
import {packagedDiagnosticPhases} from "./independent-combined-workbench.mjs";
import {checkCargoGraph,checkNonprobeConfig,nonprobeCapabilities} from "./independent-native-nonprobe.mjs";
import {windowsCompilerEnvironment} from "./independent-windows-v2-refusal.mjs";
import {independentDataRoot,independentEnvironment,independentIdentifier,prepareIndependentStorage} from "./independent-dev.mjs";
import {auditBundledRuntime} from "./independent-license-audit.mjs";
import {scanPayload} from "./packaged-payload.mjs";
import {verifyPortableNodeCustody,freshWindowsKnownFolders,fixturePath as custodyFixturePath} from "./independent-portable-node-custody.mjs";
import {stageCompilerOutput,compilerOutputSource} from "./independent-compiler-output.mjs";
import {proveOwnedSdkSourcePrerequisites} from "./owned-sdk-source-prerequisites.mjs";
import {proveOwnedSdkDependencyClosure} from "./owned-sdk-dependency-closure.mjs";
import {PINNED_AGENT_SESSION_SHA256} from "./fixtures/pinned-owned-queue-sdk-overlay.mjs";
import {OVERLAY_NATIVE_AGENT_SESSION_SHA256} from "./fixtures/pinned-owned-native-queue-sdk-overlay.mjs";
import {PINNED_CORE_SHA256,OVERLAY_CORE_SHA256} from "./fixtures/pinned-owned-native-queue-core-overlay.mjs";
const project=fileURLToPath(new URL("../",import.meta.url)),configPath="src-tauri/tauri.independent.nonprobe.conf.json";
const targetTriple="x86_64-pc-windows-msvc",nodeVersion="22.19.0",npmPrefix="resources/node/node_modules/npm/";
const binaryRel="bin/pi-agent-independent-dev.exe",nodeRel="resources/node/node.exe",maxFile=512*1024*1024,maxBytes=1024*1024*1024,maxFiles=30000;
const digest=b=>createHash("sha256").update(b).digest("hex"),sha=/^[a-f0-9]{64}$/;
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const fail=code=>new Error("windows-native-preassembly-"+code);
const canonical=(a,b)=>normalize(a).toLowerCase()===normalize(b).toLowerCase();
export function windowsPortablePath(path){
  if(typeof path!=="string"||path.length>4096)return false;
  return path.split("/").every(p=>{
    if(!p||p==="."||p===".."||p.length>255||/[\\<>:"|?*\p{Cc}]/u.test(p)||/[ .]$/.test(p)||/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i.test(p))return false;
    return !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(p.split(".")[0].trimEnd());
  });
}
export function verifyWindowsPortableRows(rows){
  if(!Array.isArray(rows)||!rows.length||rows.length>maxFiles)throw fail("inventory");
  const seen=new Map(),files=new Set();let bytes=0;
  for(const row of rows){
    if(!windowsPortablePath(row.path)||!sha.test(row.sha256)||!Number.isSafeInteger(row.bytes)||row.bytes<0||row.bytes>maxFile||files.has(row.path))throw fail("inventory-row");
    files.add(row.path);bytes+=row.bytes;if(bytes>maxBytes)throw fail("inventory-bound");
    for(let i=1,parts=row.path.split("/");i<=parts.length;i++){const value=parts.slice(0,i).join("/"),key=value.toLowerCase();if(seen.has(key)&&seen.get(key)!==value)throw fail("case-collision");seen.set(key,value);}
  }
  for(const row of rows){const parts=row.path.split("/");for(let i=1;i<parts.length;i++)if(files.has(parts.slice(0,i).join("/")))throw fail("path-collision");}
  return {files:rows.length,bytes,inventorySha256:digest(JSON.stringify(rows))};
}
export function parsePeHeader(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length<512||bytes.readUInt16LE(0)!==0x5a4d)throw fail("pe-format");
  const offset=bytes.readUInt32LE(0x3c);
  if(offset<64||offset+264>bytes.length||bytes.readUInt32LE(offset)!==0x4550||bytes.readUInt16LE(offset+4)!==0x8664||
    bytes.readUInt16LE(offset+6)<1||bytes.readUInt16LE(offset+6)>96||(bytes.readUInt16LE(offset+22)&2)===0||bytes.readUInt16LE(offset+20)<240||
    bytes.readUInt16LE(offset+24)!==0x20b)throw fail("pe-x64");
  const subsystem=bytes.readUInt16LE(offset+24+68),number=bytes.readUInt32LE(offset+24+108);
  if(![2,3].includes(subsystem)||number<5)throw fail("pe-subsystem");
  const certOffset=bytes.readUInt32LE(offset+24+112+4*8),certSize=bytes.readUInt32LE(offset+24+112+4*8+4);
  if((certOffset===0)!==(certSize===0))throw fail("pe-certificate-directory");
  return {machine:"amd64",format:"PE32+",subsystem:subsystem===3?"windows-console":"windows-gui",certificateTablePresent:certSize!==0,authenticodeVerified:false};
}
async function ordinary(path,file=true){
  const stat=await lstat(path);
  const redirected=!canonical(await realpath(path),path);
  const invalidType=file?!stat.isFile():!stat.isDirectory();
  if(redirected||invalidType||(file&&(stat.nlink!==1||stat.size>maxFile))){
    console.error(JSON.stringify({phase:"windows-ordinary-path",kind:file?"file":"directory",redirected,invalidType,links:stat.nlink,sizeBound:stat.size>maxFile}));
    throw fail("ordinary-path");
  }
  return stat;
}
async function fileProof(path){
  const before=await ordinary(path),h=createHash("sha256");let bytes=0;
  for await(const part of createReadStream(path)){bytes+=part.length;if(bytes>maxFile)throw fail("file-bound");h.update(part);}
  const after=await ordinary(path);
  if(bytes!==before.size||after.size!==before.size||after.ino!==before.ino||after.dev!==before.dev)throw fail("file-changed");
  return {bytes,sha256:h.digest("hex")};
}
async function peProof(path){
  const proof=await fileProof(path),h=await open(path,constants.O_RDONLY);
  try{const b=Buffer.alloc(Math.min(65536,proof.bytes)),r=await h.read(b,0,b.length,0);return {...proof,...parsePeHeader(b.subarray(0,r.bytesRead))};}finally{await h.close();}
}
async function walk(root,rel="",omitRootNpmrc=false){
  await ordinary(rel?join(root,rel):root,false);const found=[];
  for(const entry of (await readdir(rel?join(root,rel):root,{withFileTypes:true})).sort((a,b)=>cmp(a.name,b.name))){
    const path=rel?rel+"/"+entry.name:entry.name;
    if(path===".npmrc"&&omitRootNpmrc){await ordinary(join(root,path));continue;} // never read config bytes, explicit distribution-config exclusion
    if(!windowsPortablePath(path)||entry.isSymbolicLink())throw fail("unsafe-path");
    if(entry.isDirectory())found.push(...await walk(root,path,omitRootNpmrc));
    else if(entry.isFile())found.push(path);
    else throw fail("ordinary-path");
    if(found.length>maxFiles)throw fail("file-count");
  }
  return found.sort(cmp);
}
async function inventory(root,omitRootNpmrc=false){
  const paths=await walk(root,"",omitRootNpmrc),rows=[];
  for(let i=0;i<paths.length;i+=16)rows.push(...await Promise.all(paths.slice(i,i+16).map(async path=>({path,...await fileProof(join(root,path))}))));
  verifyWindowsPortableRows(rows);return rows;
}
async function copyRow(from,root,rel,proof){
  const target=join(root,rel);await mkdir(dirname(target),{recursive:true});await copyFile(from,target,constants.COPYFILE_EXCL);
  if(!equal(await fileProof(target),proof)||!equal(await fileProof(from),proof))throw fail("copy-byte-mismatch");
}
const workbenchFeature="independent-windows-workbench-rehearsal";
const workbenchConfigPath="src-tauri/tauri.independent.windows-workbench-rehearsal.conf.json";
function workbenchGraph(meta){
  const root=meta.resolve?.root,pkgs=new Map(meta.packages.map(p=>[p.id,p.name])),nodes=meta.resolve.nodes;
  const rootNode=nodes.find(n=>n.id===root),launcher=nodes.filter(n=>pkgs.get(n.id)==="independent-launcher");
  if(pkgs.get(root)!=="pi-agent-desktop"||!equal([...rootNode.features].sort(),[workbenchFeature])||
    launcher.length!==1||!equal(launcher[0].features,["windows-native-workbench-rehearsal"])||
    !nodes.some(n=>pkgs.get(n.id)==="team-domain")||nodes.some(n=>pkgs.get(n.id)==="team-store"))throw fail("workbench-graph");
  const rows=nodes.map(n=>({name:pkgs.get(n.id),version:meta.packages.find(p=>p.id===n.id).version,features:[...n.features].sort()})).sort((a,b)=>cmp(JSON.stringify(a),JSON.stringify(b)));
  if(rows.length>2000||rows.some(r=>typeof r.name!=="string"||typeof r.version!=="string"))throw fail("workbench-graph");
  return {root,graphSha256:digest(JSON.stringify(rows)),packages:rows.length};
}
async function compile({target,config,workbench=false}){
  if(!workbench)checkNonprobeConfig(config);
  const env={...windowsCompilerEnvironment(),PI_AGENT_INDEPENDENT_DEV:"1",TAURI_CONFIG:JSON.stringify(config),CARGO_TARGET_DIR:target,CARGO_TERM_COLOR:"never"};
  const args=["--manifest-path","src-tauri/Cargo.toml","--no-default-features","--locked","--offline"];
  if(workbench){args.push("--features",workbenchFeature);env.PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL_BUILD="1";}
  const meta=spawnSync("cargo",["metadata",...args,"--filter-platform",targetTriple,"--format-version","1"],{cwd:project,env,encoding:"utf8",maxBuffer:64*1024*1024});
  if(meta.status!==0)throw fail("cargo-metadata");
  const metadata=JSON.parse(meta.stdout),proof=workbench?workbenchGraph(metadata):checkCargoGraph(metadata);
  const packages=new Map(metadata.packages.map(pkg=>[pkg.id,pkg.name]));
  if(metadata.resolve.nodes.some(node=>packages.get(node.id)==="independent-launcher")!==workbench)throw fail("cargo-launcher-feature");
  const binary=join(target,targetTriple,"debug","pi-agent-desktop.exe");
  const child=spawn("cargo",["build",...args,"--target",targetTriple,"--message-format=json"],{cwd:project,env,stdio:["ignore","pipe","pipe"],windowsHide:true});
  let pending="",rootArtifact=0,bad=false,teamStore=false,launcher=false;const codes=new Set();
  const consume=line=>{try{const r=JSON.parse(line);if(r.reason==="compiler-message"&&r.message?.level==="error"&&/^E\d{4}$/.test(r.message.code?.code))codes.add(r.message.code.code);
    if(r.reason==="compiler-artifact"){
      if(/(?:team-store@|\/team-store#)/.test(r.package_id))teamStore=true;
      if(/(?:independent-launcher@|\/independent-launcher#)/.test(r.package_id))launcher=true;
      if(r.package_id===proof.root&&r.target?.kind?.includes("bin")&&typeof r.executable==="string"&&canonical(r.executable,binary)&&equal(r.features,workbench?[workbenchFeature]:[]))rootArtifact++;
    }
  }catch{bad=true;}};
  child.stdout.on("data",chunk=>{pending+=chunk.toString("utf8");if(pending.length>32*1024*1024){bad=true;pending="";return;}const lines=pending.split("\n");pending=lines.pop();for(const line of lines)if(line.trim())consume(line);});
  child.stderr.resume();
  const result=await new Promise(done=>{child.once("error",()=>done(null));child.once("close",(code,signal)=>done({code,signal}));});
  if(pending.trim())consume(pending);
  if(result?.code!==0||result.signal!==null||rootArtifact!==1||bad||teamStore||launcher!==workbench){console.error(JSON.stringify({phase:"windows-nonprobe-compile",exitCode:result?.code??null,rootArtifact,bad,teamStore,launcher,rustErrorCodes:[...codes]}));throw fail("cargo-artifact");}
  return {binary,graph:{graphSha256:proof.graphSha256,packages:proof.packages,buildFeatures:workbench?[workbenchFeature]:[],teamStoreResolved:false,launcherResolved:workbench,actualCompilerArtifact:true}};
}
// Fixed script executes actual .NET ZipArchive on Windows, no system install.
// Explicit members include hidden ordinary files; no glob/archive traversal.
const zipScript=String.raw`
param([string]$Source,[string]$Archive,[string]$Destination,[string]$Inventory,[switch]$ReadbackOnly)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$rows=Get-Content -LiteralPath $Inventory -Raw | ConvertFrom-Json
$by=@{}; foreach($r in $rows){ if($by.ContainsKey([string]$r.path)){throw 'duplicate'}; $by[[string]$r.path]=$r }
function CheckTree([string]$root) {
  $drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($root)))
  if($drive.DriveFormat -cne 'NTFS' -or $drive.DriveType -ne [IO.DriveType]::Fixed){throw 'ntfs-required'}
  if(((Get-Item -LiteralPath $root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'reparse-root'}
  foreach($entry in Get-ChildItem -LiteralPath $root -Force -Recurse) {
    if(($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'reparse'}
  }
}
if(-not $ReadbackOnly){
CheckTree $Source
$stream=[IO.File]::Open($Archive,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
$zip=[IO.Compression.ZipArchive]::new($stream,[IO.Compression.ZipArchiveMode]::Create,$false)
try { foreach($r in $rows){$full=Join-Path $Source ([string]$r.path);[IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$full,[string]$r.path,[IO.Compression.CompressionLevel]::Fastest)|Out-Null} } finally {$zip.Dispose();$stream.Dispose()}
}else{CheckTree ([IO.Path]::GetDirectoryName($Archive))}
[IO.Directory]::CreateDirectory($Destination)|Out-Null
$read=[IO.Compression.ZipFile]::OpenRead($Archive)
try {
  if($read.Entries.Count -ne $rows.Count){throw 'entry-count'}
  $seen=@{}
  foreach($entry in $read.Entries){
    if(-not $by.ContainsKey($entry.FullName) -or $seen.ContainsKey($entry.FullName)){throw 'entry-name'}
    $row=$by[$entry.FullName];if($entry.FullName -cne [string]$row.path -or $entry.Length -ne [long]$row.bytes){throw 'entry-proof'}
    $seen[$entry.FullName]=$true
    $path=[IO.Path]::GetFullPath((Join-Path $Destination $entry.FullName))
    if(-not $path.StartsWith(([IO.Path]::GetFullPath($Destination).TrimEnd('\')+'\'),[StringComparison]::OrdinalIgnoreCase)){throw 'entry-root'}
    [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))|Out-Null
    $output=[IO.File]::Open($path,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None);$entryStream=$entry.Open()
    try{
      $remaining=[long]$row.bytes;$buffer=[byte[]]::new(65536)
      while($remaining -gt 0){$n=$entryStream.Read($buffer,0,[int][Math]::Min([long]$buffer.Length,$remaining));if($n -le 0){throw 'entry-truncated'};$output.Write($buffer,0,$n);$remaining-=$n}
      if($entryStream.ReadByte() -ne -1){throw 'entry-overflow'}
    }finally{$entryStream.Dispose();$output.Dispose()}
  }
}finally{$read.Dispose()}
CheckTree $Destination
Write-Output 'PIXH_WINDOWS_PRIVATE_ZIP_EXTRACTED'
`;
const denyNetwork=`const net=require("node:net"),dns=require("node:dns"),dgram=require("node:dgram");const refuse=()=>{throw Error("offline private probe denies network")};net.Socket.prototype.connect=refuse;dns.lookup=refuse;dns.resolve=refuse;dgram.createSocket=refuse;`;
async function offlineAndRefuse({root,packageRoot,native,node,npmVersion}){
  const home=join(root,"probe-home");await mkdir(home);const appRoot=independentDataRoot(home),launch={token:randomBytes(32).toString("hex"),instance:randomBytes(32).toString("hex")};
  const env=independentEnvironment(process.env,appRoot,{server:true,launch});
  await prepareIndependentStorage(appRoot,env);
  // Node/npm version probes may create OS/runtime bookkeeping files.
  // Their own disposable HOME is not the guarded native app profile.
  const versionHome=join(root,"version-home");await mkdir(versionHome);
  const runtimeRoot=independentDataRoot(versionHome),runtimeEnv=independentEnvironment(process.env,runtimeRoot,{server:true});
  await prepareIndependentStorage(runtimeRoot,runtimeEnv);
  const guard=join(root,"deny-network.cjs"),user=join(versionHome,"empty-user-npmrc"),global=join(versionHome,"empty-global-npmrc");
  for(const [path,bytes] of [[guard,denyNetwork],[user,""],[global,""]])await writeFile(path,bytes,{flag:"wx"});
  const nodePath=join(packageRoot,nodeRel),nativePath=join(packageRoot,binaryRel),probeEnv={...runtimeEnv,PATH:dirname(nodePath),npm_config_offline:"true",npm_config_ignore_scripts:"true",npm_config_update_notifier:"false",npm_config_audit:"false",npm_config_fund:"false",npm_config_logs_max:"0",npm_config_userconfig:user,npm_config_globalconfig:global,npm_config_cache:join(versionHome,"npm-cache")};
  const run=(exe,args,env,cwd=home)=>spawnSync(exe,args,{cwd,env,encoding:"utf8",maxBuffer:8192,timeout:20000,windowsHide:true});
  function version(exe,args,wanted){const r=run(exe,args,probeEnv,versionHome);if(r.error||r.signal||r.status!==0||r.stderr.trim()||r.stdout.trim()!==wanted)throw fail("offline-runtime");}
  // Exact native refusals happen before Tauri's Windows KnownFolder,
  // WebView2, plug-in state or stable profile path can be touched.
  const sentinel=join(appRoot,"home","sentinel.txt");await writeFile(sentinel,"private-profile-sentinel",{flag:"wx"});
  const profileSnapshot=async(phase)=>{
    const paths=[];
    async function check(dir,rel=""){
      await ordinary(dir,false);
      for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>cmp(a.name,b.name))){
        const path=rel?rel+"/"+entry.name:entry.name,full=join(dir,entry.name);
        if(entry.isDirectory()&&!entry.isSymbolicLink()){paths.push({path,directory:true});await check(full,path);}
        else if(entry.isFile()&&canonical(full,sentinel))paths.push({path,...await fileProof(full)});
        else {
          // A fixed allowlist of diagnostic labels, never log arbitrary names
          // or inspect contents. Unknown entries remain strictly refused.
          const known=new Set(["sentinel.txt",".npmrc","npm-cache","_logs","npm","npx",".node_repl_history","auth.json","models.json","settings.json","mcp-auth.json","desktop.log","last-version.json",".window-state.json","EBWebView"]);
          const parents=new Set(["home","home/tmp","home/.pi","home/.pi/agent","home/.cache","home/AppData","home/AppData/Roaming","home/AppData/Local","home/.config","cargo-target"]);
          console.error(JSON.stringify({phase:"windows-native-profile",step:phase,parent:parents.has(rel)?rel:"other",
            entryClass:known.has(entry.name)?entry.name:"other",kind:entry.isSymbolicLink()?"link":entry.isFile()?"file":entry.isDirectory()?"directory":"other"}));
          throw fail("unexpected-profile-output");
        }
      }
    }
    await check(appRoot);return paths.sort((a,b)=>cmp(a.path,b.path));
  };
  const snapshot=await profileSnapshot("prepared");
  const unchanged=async phase=>{
    const current=await profileSnapshot(phase);
    if(!equal(current,snapshot)){
      console.error(JSON.stringify({phase:"windows-native-profile",step:phase,expectedEntries:snapshot.length,observedEntries:current.length}));
      throw fail("probe-mutation");
    }
  };
  version(nodePath,["--require",guard,"-e","process.stdout.write(process.platform+':'+process.arch+':'+process.versions.node)"],"win32:x64:"+nodeVersion);
  await unchanged("node-version");
  for(const cli of ["npm","npx"]){
    version(nodePath,["--require",guard,join(packageRoot,npmPrefix+"bin/"+cli+"-cli.js"),"--version"],npmVersion);
    await unchanged(cli+"-version");
  }
  const cases=[
    {name:"missing-independent-marker",env:{...env,PI_AGENT_INDEPENDENT_DEV:"0"},args:[],exit:1,message:"Independent development build/config mismatch or packaging blocked"},
    {name:"wrong-independent-root",env:{...env,PI_INDEPENDENT_DATA_ROOT:join(home,"wrong-root")},args:[],exit:1,message:"Independent development build/config mismatch or packaging blocked"},
    {name:"forbidden-packaged-opt-in",env:{...env,PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL:"1"},args:[],exit:1,message:"Independent development build/config mismatch or packaging blocked"},
    {name:"unavailable-native-materializer",env,args:["--independent-development-install-rehearsal","install"],exit:2,message:"Independent development materializer unavailable"},
    {name:"webview-rehearsal-wrong-profile",env:{...env,PI_INDEPENDENT_WINDOWS_WEBVIEW_REHEARSAL:"1"},args:[],exit:1,message:"Independent Windows WebView rehearsal admission refused"},
  ];
  const refusals=[];
  for(const c of cases){const r=run(nativePath,c.args,c.env);if(r.error||r.signal||r.status!==c.exit||r.stdout.trim()||r.stderr.trim()!==c.message)throw fail("native-refusal");refusals.push({name:c.name,exitCode:c.exit});await unchanged(c.name);}
  if(!equal(await peProof(nativePath),native)||!equal(await peProof(nodePath),node))throw fail("probe-mutation");
  return {actualNodeExecuted:true,npmVersionExecuted:true,npxVersionExecuted:true,earlyNativeRefusals:refusals,syntheticProfileUnchanged:true,actualNativeWindowsWebViewLaunched:false,appOwnedWindowsServerLaunched:false,packageInstallPerformed:false};
}
export async function windowsNativePreassembly(){
  if(process.platform!=="win32"||process.arch!=="x64"||process.versions.node!==nodeVersion||process.env.GITHUB_ACTIONS!=="true"||!process.env.RUNNER_TEMP)throw fail("runner-required");
  const before=createIndependentInventory(),source=before.source,run=candidateRun();
  if(before.sourceStatus!=="recorded"||source.status!=="clean")throw fail("source");
  const temp=await realpath(process.env.RUNNER_TEMP),root=await mkdtemp(join(temp,"pixh-windows-private-preassembly-"));
  try{
    const configBytes=await readFile(join(project,configPath)),config=JSON.parse(configBytes);
    // Native compiler target is on this actual Windows CI runner only.
    const compiled=await compile({target:join(root,"target"),config});
    const compilerOutput=await stageCompilerOutput({root,targetTriple,binary:compiled.binary});
    console.log(JSON.stringify({phase:"windows-compiler-output-staged",...compilerOutput.receipt}));
    const native=await peProof(compilerOutput.destination),nodePath=await realpath(process.execPath),node=await peProof(nodePath);
    console.log(JSON.stringify({phase:"windows-node-source-admitted",nodeSha256:node.sha256}));
    if(native.subsystem!=="windows-console"||native.certificateTablePresent||node.subsystem!=="windows-console")throw fail("pe-scope");
    const npmRoot=join(dirname(nodePath),"node_modules","npm");
    await ordinary(npmRoot,false);
    const distributionRootNpmrc=await lstat(join(npmRoot,".npmrc")).then(()=> "excluded-without-read",error=>{if(error.code==="ENOENT")return "absent";throw error;});const npmInventory=await inventory(npmRoot,true),npmMeta=JSON.parse(await readFile(join(npmRoot,"package.json")));
    if(npmMeta.name!=="npm"||!/^\d+\.\d+\.\d+$/.test(npmMeta.version)||!["bin/npm-cli.js","bin/npx-cli.js"].every(path=>npmInventory.some(row=>row.path===path)))throw fail("npm-identity");
    const packageRoot=join(root,"package"),extracted=join(root,"extracted"),archive=join(root,"pixh-windows-development-preassembly.zip");
    await mkdir(packageRoot);
    const nativeBytes={bytes:native.bytes,sha256:native.sha256},nodeBytes={bytes:node.bytes,sha256:node.sha256};
    await copyRow(compilerOutput.destination,packageRoot,binaryRel,nativeBytes);await copyRow(nodePath,packageRoot,nodeRel,nodeBytes);
    for(let i=0;i<npmInventory.length;i+=16)await Promise.all(npmInventory.slice(i,i+16).map(row=>copyRow(join(npmRoot,row.path),packageRoot,npmPrefix+row.path,{bytes:row.bytes,sha256:row.sha256})));
    const noticeTexts=new Map();let noticeBytes=0;
    const capture=(hash,bytes)=>{
      if(digest(bytes)!==hash)throw fail("notice-byte-proof");
      if(noticeTexts.has(hash))return;
      noticeBytes+=bytes.length;if(noticeTexts.size>=10000||noticeBytes>64*1024*1024)throw fail("notice-bound");
      noticeTexts.set(hash,bytes);
    };
    const runtimeAudit=auditBundledRuntime({executable:nodePath,capture});
    if(runtimeAudit.npm.layout!=="executable-directory/node_modules/npm"||runtimeAudit.npm.packages[0]?.version!==npmMeta.version||runtimeAudit.npm.omitted.length)throw fail("npm-audit");
    const byNpm=new Map(npmInventory.map(row=>[row.path,row]));
    for(const pkg of runtimeAudit.npm.packages){const sub=pkg.packagePath==="."?"":pkg.packagePath+"/";
      if(!byNpm.has(sub+"package.json"))throw fail("npm-audit-package");
      for(const item of pkg.notices)if(item.sha256&&(byNpm.get(sub+item.path)?.sha256!==item.sha256||byNpm.get(sub+item.path)?.bytes!==item.bytes))throw fail("npm-notice");
    }
    for(const path of noticeFiles){
      const data=await readFile(join(project,path)),row=before.inputs.find(x=>x.path===path);
      if(row?.sha256!==digest(data)||row?.bytes!==data.length)throw fail("source-notice");capture(row.sha256,data);
    }
    const notices=[...noticeTexts].sort(([a],[b])=>cmp(a,b));
    if(!notices.length||notices.length>10000||notices.reduce((n,[,b])=>n+b.length,0)>64*1024*1024)throw fail("notice-bound");
    await mkdir(join(packageRoot,"resources/notices/texts"),{recursive:true});
    for(const [hash,data] of notices)await writeFile(join(packageRoot,"resources/notices/texts",hash+".txt"),data,{flag:"wx"});
    const noticeManifest={schemaVersion:1,scope:"original-source-and-bundled-runtime-notices-not-legal-completeness",source,run,files:notices.map(([hash,data])=>({path:"texts/"+hash+".txt",sha256:hash,bytes:data.length})),licenseStatus:"unverified",releaseStatus:"blocked"};
    await writeFile(join(packageRoot,"resources/notices/manifest.json"),JSON.stringify(noticeManifest)+"\n",{flag:"wx"});
    await mkdir(join(packageRoot,"metadata"));await writeFile(join(packageRoot,"metadata/development-config.json"),configBytes,{flag:"wx"});
    const payload=await inventory(packageRoot),layout=verifyWindowsPortableRows(payload);
    const manifest={schemaVersion:1,scope:"actual-windows-private-portable-preassembly-not-installer",source,run,platform:"win32",architecture:"x64",
      identifier:independentIdentifier,native,graph:compiled.graph,compilerOutput:compilerOutput.receipt,configSha256:digest(configBytes),capabilities:nonprobeCapabilities,node,nodeVersion,npmVersion:npmMeta.version,
      npmTree:{files:npmInventory.length,bytes:npmInventory.reduce((n,r)=>n+r.bytes,0),inventorySha256:digest(JSON.stringify(npmInventory)),distributionRootNpmrc},
      noticeFiles:notices.length,runtimeAuditSha256:digest(JSON.stringify(runtimeAudit)),payload,layout,
      fullNextSdkWindowsPayload:false,appOwnedLauncherSupported:false,systemInstallerVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
    await writeFile(join(packageRoot,"manifest.json"),JSON.stringify(manifest)+"\n",{flag:"wx"});
    // Exact physical runtime bytes scanned, not legal texts or metadata.
    const scan=await scanPayload(packageRoot,{readdir:async(dir,options)=>(await readdir(dir,options)).filter(e=>!(dir===join(packageRoot,"resources")&&e.name==="notices")&&!(dir===packageRoot&&(e.name==="metadata"||e.name==="manifest.json")))});
    if(scan.findings.length||scan.files!==npmInventory.length+2)throw fail("runtime-scan");
    const rows=await inventory(packageRoot),inventoryPath=join(root,"rows.json"),scriptPath=join(root,"zip.ps1");
    await writeFile(inventoryPath,JSON.stringify(rows),{flag:"wx"});await writeFile(scriptPath,zipScript,{flag:"wx"});
    const zip=spawnSync("pwsh",["-NoLogo","-NoProfile","-NonInteractive","-File",scriptPath,packageRoot,archive,extracted,inventoryPath],
      {cwd:root,env:windowsCompilerEnvironment(),encoding:"utf8",maxBuffer:8192,timeout:180000,windowsHide:true});
    if(zip.error||zip.signal||zip.status!==0||zip.stdout.trim()!=="PIXH_WINDOWS_PRIVATE_ZIP_EXTRACTED")throw fail("zip-extraction");
    const archiveBytes=await fileProof(archive);
    if(!equal(await inventory(extracted),rows)||!equal(await inventory(packageRoot),rows))throw fail("zip-byte-readback");
    const execution=await offlineAndRefuse({root,packageRoot:extracted,native,node,npmVersion:npmMeta.version});
    execution.nativeCustody=await verifyPortableNodeCustody({root,nodePath:join(extracted,nodeRel),nodeProof:node,
      sourceProof:before.inputs.find(row=>row.path===custodyFixturePath),compilerEnvironment:windowsCompilerEnvironment(),nodeVersion,
      windowsNative:{nativePath:join(extracted,binaryRel),nativeProof:native}});
    execution.actualNativeWindowsWebViewLaunched=execution.nativeCustody.webViewVerified;
    if(!equal(await inventory(extracted),rows)||!equal(await fileProof(archive),archiveBytes)||!equal(await inventory(packageRoot),rows)||
      !equal(await peProof(compilerOutput.destination),native)||!equal(await peProof(nodePath),node)||!equal(await inventory(npmRoot,true),npmInventory))throw fail("post-probe-mutation");
    await compilerOutput.verify();
    const after=createIndependentInventory();if(!equal(after.source,before.source)||!equal(after.inputs,before.inputs))throw fail("source-mutation");
    const receipt={...manifest,archive:archiveBytes,archiveInventory:verifyWindowsPortableRows(rows),execution,
      actualNativePeCompiled:true,actualPrivateZipBuilt:true,actualZipExtracted:true,exactExtractedBytesVerified:true,ntfsOrdinaryTreeVerified:true,
      privateScratchRemoved:true,systemInstallationPerformed:false,signedVerified:false,nativeV2Supported:false};
    const destination=join(temp,"independent-windows-native-preassembly.json");
    const payloadDir=join(temp,"independent-windows-native-payload");
    await mkdir(payloadDir);
    await copyRow(archive,payloadDir,"pixh-windows-development-preassembly.zip",archiveBytes);
    const workbenchConfigBytes=await readFile(join(project,workbenchConfigPath)),workbenchConfig=JSON.parse(workbenchConfigBytes);
    const configInput=before.inputs.find(r=>r.path===workbenchConfigPath);
    if(!configInput||configInput.sha256!==digest(workbenchConfigBytes)||configInput.bytes!==workbenchConfigBytes.length)throw fail("workbench-config-proof");
    const dedicated=await compile({target:join(root,"target"),config:workbenchConfig,workbench:true});
    const sourceBinary=await compilerOutputSource({root,targetTriple,binary:dedicated.binary});
    const dedicatedDir=join(temp,"independent-windows-workbench-native");
    await mkdir(dedicatedDir);
    const exe=join(dedicatedDir,"workbench-native.exe");
    await copyFile(dedicated.binary,exe,constants.COPYFILE_EXCL);
    const nativeProof=await peProof(exe),afterBinary=await compilerOutputSource({root,targetTriple,binary:dedicated.binary});
    if(nativeProof.certificateTablePresent||nativeProof.subsystem!=="windows-console"||nativeProof.sha256===native.sha256||
      !equal({bytes:nativeProof.bytes,sha256:nativeProof.sha256},sourceBinary.data.receipt)||
      !equal(afterBinary.data.receipt,sourceBinary.data.receipt)||!equal(await peProof(compilerOutput.destination),native)||
      !equal(await fileProof(join(payloadDir,"pixh-windows-development-preassembly.zip")),archiveBytes))throw fail("workbench-dedicated-native-bytes");
    const dedicatedManifest={schemaVersion:1,scope:"private-dedicated-windows-workbench-native-not-installer",source,run,native:nativeProof,
      graph:dedicated.graph,configSha256:configInput.sha256,releaseStatus:"blocked"};
    await writeFile(join(dedicatedDir,"manifest.json"),JSON.stringify(dedicatedManifest)+"\n",{flag:"wx"});
    const finalInputs=createIndependentInventory();if(!equal(finalInputs.source,source)||!equal(finalInputs.inputs,before.inputs))throw fail("workbench-source-mutation");
    await rm(root,{recursive:true,force:false,maxRetries:10,retryDelay:150});
    await writeFile(destination,JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});
    console.log(JSON.stringify({status:"actual-windows-private-native-preassembly",source,run,nativeSha256:native.sha256,npmVersion:npmMeta.version,archive:archiveBytes,execution,releaseStatus:"blocked"}));
  }finally{await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:150});}
}
export function expectedWindowsArchiveRows(receipt,source,run){
  if(!receipt||!equal(receipt.source,source)||!equal(receipt.run,run)||source?.status!=="clean"||!run)throw fail("readback-source-run");
  const {archive,archiveInventory,execution,actualNativePeCompiled,actualPrivateZipBuilt,actualZipExtracted,exactExtractedBytesVerified,ntfsOrdinaryTreeVerified,privateScratchRemoved,systemInstallationPerformed,signedVerified,nativeV2Supported,...manifest}=receipt;
  if(![actualNativePeCompiled,actualPrivateZipBuilt,actualZipExtracted,exactExtractedBytesVerified,ntfsOrdinaryTreeVerified,privateScratchRemoved].every(x=>x===true)||![systemInstallationPerformed,signedVerified,nativeV2Supported].every(x=>x===false)||manifest.schemaVersion!==1||manifest.scope!=="actual-windows-private-portable-preassembly-not-installer"||manifest.platform!=="win32"||manifest.architecture!=="x64"||manifest.identifier!==independentIdentifier||manifest.nodeVersion!==nodeVersion||manifest.fullNextSdkWindowsPayload!==false||manifest.appOwnedLauncherSupported!==false||manifest.systemInstallerVerified!==false||manifest.releaseStatus!=="blocked"||manifest.licenseStatus!=="unverified"||execution?.nativeCustody?.webViewVerified!==true||execution.actualNativeWindowsWebViewLaunched!==true||execution.appOwnedWindowsServerLaunched!==false||execution.packageInstallPerformed!==false)throw fail("readback-scope");
  if(!archive||!equal(Object.keys(archive).sort(),["bytes","sha256"])||!Number.isSafeInteger(archive.bytes)||archive.bytes<=0||archive.bytes>maxFile||!sha.test(archive.sha256))throw fail("readback-archive");
  const payload=manifest.payload;
  if(!Array.isArray(payload)||payload.some((r,i)=>!r||!equal(Object.keys(r).sort(),["bytes","path","sha256"])||r.path==="manifest.json"||(i>0&&cmp(payload[i-1].path,r.path)>=0)))throw fail("readback-rows");
  if(!equal(verifyWindowsPortableRows(payload),manifest.layout))throw fail("readback-layout");
  const find=path=>payload.find(r=>r.path===path);
  for(const [path,proof] of [[binaryRel,manifest.native],[nodeRel,manifest.node]]){const row=find(path);if(!row||row.bytes!==proof?.bytes||row.sha256!==proof?.sha256)throw fail("readback-pe");}
  if(find("metadata/development-config.json")?.sha256!==manifest.configSha256||!sha.test(manifest.configSha256))throw fail("readback-config");
  const bytes=Buffer.from(JSON.stringify(manifest)+"\n");
  const rows=[...payload,{path:"manifest.json",bytes:bytes.length,sha256:digest(bytes)}].sort((a,b)=>cmp(a.path,b.path));
  if(!equal(verifyWindowsPortableRows(rows),archiveInventory))throw fail("readback-inventory");
  return rows;
}
async function windowsNativePayloadReadback(){
  if(process.platform!=="win32"||process.arch!=="x64"||process.versions.node!==nodeVersion||process.env.GITHUB_ACTIONS!=="true"||!process.env.RUNNER_TEMP)throw fail("runner-required");
  const before=createIndependentInventory(),run=candidateRun(),temp=await realpath(process.env.RUNNER_TEMP);
  if(before.sourceStatus!=="recorded"||before.source.status!=="clean")throw fail("source");
  const receiptName="independent-windows-native-preassembly.json",zipName="pixh-windows-development-preassembly.zip";
  const producerReceipt=join(temp,receiptName),producerDir=join(temp,"independent-windows-native-payload"),producerZip=join(producerDir,zipName);
  const receiptDir=join(temp,"independent-windows-native-readback-receipt"),zipDir=join(temp,"independent-windows-native-readback-payload");
  const receiptPath=join(receiptDir,receiptName),archive=join(zipDir,zipName);
  const receiptProof=await fileProof(producerReceipt);
  if(receiptProof.bytes>16*1024*1024)throw fail("readback-receipt-bound");
  if(!equal(await inventory(receiptDir),[{path:receiptName,...receiptProof}]))throw fail("readback-receipt");
  const receiptBytes=await readFile(receiptPath);
  if(receiptBytes.length!==receiptProof.bytes||digest(receiptBytes)!==receiptProof.sha256)throw fail("readback-receipt");
  const receipt=JSON.parse(receiptBytes),rows=expectedWindowsArchiveRows(receipt,before.source,run);
  const checkInputs=async()=>{
    if(!equal(await inventory(receiptDir),[{path:receiptName,...receiptProof}])||!equal(await fileProof(producerReceipt),receiptProof)||!equal(await inventory(zipDir),[{path:zipName,...receipt.archive}])||!equal(await inventory(producerDir),[{path:zipName,...receipt.archive}])||!equal(await fileProof(producerZip),receipt.archive)||digest(await readFile(join(project,configPath)))!==receipt.configSha256)throw fail("readback-input-mutation");
    const after=createIndependentInventory();if(!equal(after.source,before.source)||!equal(after.inputs,before.inputs))throw fail("source-mutation");
  };
  await checkInputs();
  const root=await mkdtemp(join(temp,"pixh-windows-private-readback-"));
  try{
    const extracted=join(root,"extracted"),inventoryPath=join(root,"rows.json"),scriptPath=join(root,"zip.ps1");
    await writeFile(inventoryPath,JSON.stringify(rows),{flag:"wx"});await writeFile(scriptPath,zipScript,{flag:"wx"});
    const zip=spawnSync("pwsh",["-NoLogo","-NoProfile","-NonInteractive","-File",scriptPath,root,archive,extracted,inventoryPath,"-ReadbackOnly"],{cwd:root,env:windowsCompilerEnvironment(),encoding:"utf8",maxBuffer:8192,timeout:180000,windowsHide:true});
    if(zip.error||zip.signal||zip.status!==0||zip.stdout.trim()!=="PIXH_WINDOWS_PRIVATE_ZIP_EXTRACTED")throw fail("readback-extraction");
    if(!equal(await inventory(extracted),rows))throw fail("readback-byte-mismatch");
    await checkInputs();
    const retained=join(temp,"independent-windows-native-verified-tree");
    await mkdir(retained);
    await rename(extracted,join(retained,"tree"));
    if(!equal(await inventory(join(retained,"tree")),rows))throw fail("retained-native-bytes");
  }finally{await rm(root,{recursive:true,force:false,maxRetries:10,retryDelay:150});}
  await writeFile(join(temp,"independent-windows-native-payload-readback.json"),JSON.stringify({schemaVersion:1,source:before.source,run,archive:receipt.archive,archiveInventory:receipt.archiveInventory,nativeReceiptSha256:receiptProof.sha256,verifiedTreeRetained:true,retainedTreeInventory:verifyWindowsPortableRows(rows),exactDownloadedBytesVerified:true,exactExtractedBytesVerified:true,privateScratchRemoved:true,nativeExecutionPerformed:false,systemInstall:false,fullAppVerified:false,releaseStatus:"blocked"},null,2)+"\n",{flag:"wx"});
}
export function planWindowsCandidateRows(nativeRows,traceRows,assetRows){
  const bytesRow=r=>({path:r.path,bytes:r.bytes,sha256:r.sha256});
  const native=nativeRows.map(bytesRow),server=traceRows.map(bytesRow);
  verifyWindowsPortableRows(native);verifyWindowsPortableRows(server);
  if(native.some(r=>r.path.toLowerCase()==="resources/server"||r.path.toLowerCase().startsWith("resources/server/")))throw fail("candidate-native-server-collision");
  const assets=assetRows.map(r=>{
    const rel=r.path.startsWith("next-static/")?`.next-desktop/static/${r.path.slice("next-static/".length)}`:r.path.startsWith("public/")?r.path:null;
    if(!rel||r.destination!==`resources/server/${rel}`)throw fail("candidate-asset-destination");
    return {path:rel,bytes:r.bytes,sha256:r.sha256};
  });
  verifyWindowsPortableRows(assets);
  const by=new Map(server.map(r=>[r.path,r]));let identicalOverlap=0;
  for(const r of assets){const previous=by.get(r.path);if(previous){if(!equal(previous,r))throw fail("candidate-asset-collision");identicalOverlap++;}else by.set(r.path,r);}
  const serverRows=[...by.values()].sort((a,b)=>cmp(a.path,b.path));
  verifyWindowsPortableRows(serverRows);
  const rows=[...native,...serverRows.map(r=>({...r,path:`resources/server/${r.path}`}))].sort((a,b)=>cmp(a.path,b.path));
  return {rows,serverRows,inventory:verifyWindowsPortableRows(rows),identicalOverlap};
}
const candidateNtfsScript=String.raw`param([string]$Root)
$ErrorActionPreference='Stop'
$drive=[IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Root)))
if($drive.DriveFormat -cne 'NTFS' -or $drive.DriveType -ne [IO.DriveType]::Fixed){throw 'ntfs-required'}
if(((Get-Item -LiteralPath $Root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'reparse-root'}
foreach($entry in Get-ChildItem -LiteralPath $Root -Force -Recurse){if(($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'reparse'}}
Write-Output 'PIXH_WINDOWS_PRIVATE_NTFS_TREE'
`;
async function admitCandidateNtfs(root,scriptPath){
  await ordinary(root,false);
  const r=spawnSync("pwsh",["-NoLogo","-NoProfile","-NonInteractive","-File",scriptPath,root],{cwd:dirname(scriptPath),env:windowsCompilerEnvironment(),encoding:"utf8",maxBuffer:8192,timeout:180000,windowsHide:true});
  if(r.error||r.signal||r.status!==0||r.stdout.trim()!=="PIXH_WINDOWS_PRIVATE_NTFS_TREE")throw fail("candidate-ntfs-tree");
}
async function readCandidateJson(path,limit=16*1024*1024){
  const proof=await fileProof(path);if(!proof.bytes||proof.bytes>limit)throw fail("candidate-json-bound");
  const bytes=await readFile(path);if(bytes.length!==proof.bytes||digest(bytes)!==proof.sha256)throw fail("candidate-json-changed");
  return {proof,value:JSON.parse(bytes)};
}
async function verifyActualNativeWorkbench({scratch,temp,env,before,source,run,manifestSha,nativeSha}){
  const dedicatedDir=join(temp,"independent-windows-workbench-native"),binary=join(dedicatedDir,"workbench-native.exe");
  const manifestPath=join(dedicatedDir,"manifest.json"),dedicated=await readCandidateJson(manifestPath,65536),m=dedicated.value;
  const expectedConfig=before.inputs.find(r=>r.path===workbenchConfigPath);
  if(!equal((await readdir(dedicatedDir)).sort(cmp),["manifest.json","workbench-native.exe"])||
    m.schemaVersion!==1||m.scope!=="private-dedicated-windows-workbench-native-not-installer"||!equal(m.source,source)||!equal(m.run,run)||
    m.releaseStatus!=="blocked"||!expectedConfig||m.configSha256!==expectedConfig.sha256||m.native.sha256===nativeSha||
    m.native.certificateTablePresent||!equal(await peProof(binary),m.native)||!equal(m.graph.buildFeatures,[workbenchFeature])||
    m.graph.launcherResolved!==true||m.graph.teamStoreResolved!==false||m.graph.actualCompilerArtifact!==true||!sha.test(m.graph.graphSha256))throw fail("workbench-native-admission");
  const exe=join(scratch,"workbench-native.exe");
  await copyRow(binary,scratch,"workbench-native.exe",{bytes:m.native.bytes,sha256:m.native.sha256});
  const fixture=join(project,custodyFixturePath),fixtureProof=before.inputs.find(r=>r.path===custodyFixturePath);
  if(!fixtureProof||!equal(await fileProof(fixture),{bytes:fixtureProof.bytes,sha256:fixtureProof.sha256}))throw fail("workbench-custody-source");
  const custody=join(scratch,"workbench-custody.exe");
  const compiled=spawnSync("rustc",["--edition","2024","--target",targetTriple,fixture,"-o",custody],{cwd:scratch,env:windowsCompilerEnvironment(),encoding:"utf8",timeout:120000,maxBuffer:65536,windowsHide:true});
  if(compiled.error||compiled.signal||compiled.status!==0)throw fail("workbench-custody-compile");
  const custodyProof=await peProof(custody);
  const known=await freshWindowsKnownFolders(windowsCompilerEnvironment());
  const missing=async path=>{if(await lstat(path).then(()=>true,e=>{if(e.code==="ENOENT")return false;throw e;}))throw fail("workbench-profile-exists");};
  const profileHome=join(scratch,"native-workbench-profile");await mkdir(profileHome);
  const profile=independentDataRoot(profileHome),challenge=randomBytes(32).toString("hex");
  const launchEnv=independentEnvironment(windowsCompilerEnvironment(),profile,{server:true,launch:{token:randomBytes(32).toString("hex"),instance:randomBytes(32).toString("hex")}});
  await prepareIndependentStorage(profile,launchEnv);
  // No inherited token, provider configuration, compiler home or arbitrary
  // environment. Only source/run/hash bindings from the existing admission.
  for(const [key,value] of Object.entries(env)){
    if(key.startsWith("PI_WINDOWS_ADMISSION_")||["GITHUB_ACTIONS","RUNNER_ENVIRONMENT","GITHUB_SHA","GITHUB_RUN_ID","GITHUB_RUN_ATTEMPT","RUNNER_TEMP","PI_WINDOWS_CANDIDATE_SERVER"].includes(key))launchEnv[key]=value;
  }
  const ownNative=join(profile,"native-webview"),receiptPath=join(scratch,"workbench-receipt.json");
  Object.assign(launchEnv,{PIXH_NATIVE_CUSTODY_FIXTURE:"1",PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL:"1",PI_WINDOWS_WORKBENCH_CHALLENGE:challenge,
    PI_WINDOWS_WORKBENCH_NATIVE_SHA:m.native.sha256,PI_WINDOWS_WORKBENCH_NATIVE_BYTES:String(m.native.bytes),PI_OFFLINE:"1"});
  await missing(ownNative);await missing(receiptPath);
  try{
    // Wrong opt-in refuses before CreateProcessW.
    const negative=spawnSync(custody,["--synthetic-native-workbench"],{cwd:scratch,env:{...launchEnv,PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL:"0"},encoding:"utf8",timeout:10000,maxBuffer:8192,windowsHide:true});
    if(negative.error||negative.status!==2||negative.stdout.trim()||negative.stderr.trim()!=="PIXH_NATIVE_WORKBENCH_CUSTODY_REFUSED")throw fail("workbench-negative-scope");
    await missing(ownNative);await missing(receiptPath);
    const nativeNegative=spawnSync(custody,["--synthetic-native-workbench-refusal"],{cwd:scratch,env:{...launchEnv,PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL:"0"},encoding:"utf8",timeout:20000,maxBuffer:8192,windowsHide:true});
    if(nativeNegative.error||nativeNegative.signal||nativeNegative.status!==0||nativeNegative.stdout.trim()!=="PIXH_NATIVE_WORKBENCH_EARLY_REFUSAL_VERIFIED")throw fail("workbench-native-negative-scope");
    await missing(ownNative);await missing(receiptPath);
    const result=spawnSync(custody,["--synthetic-native-workbench"],{cwd:scratch,env:launchEnv,encoding:"utf8",timeout:270000,maxBuffer:8192,windowsHide:true});
    if(result.error||result.signal||result.status!==0||result.stdout.trim()!=="PIXH_NATIVE_WORKBENCH_OUTER_CUSTODY_VERIFIED"){
      const phasePath=join(scratch,"workbench-phases.txt");let phases=[];
      try{const proof=await fileProof(phasePath);if(proof.bytes>4096)throw fail("workbench-phase-bound");const raw=await readFile(phasePath);if(raw.length!==proof.bytes||digest(raw)!==proof.sha256)throw fail("workbench-phase-changed");const allowed=new Set(packagedDiagnosticPhases.filter(x=>!x.startsWith("cold-")));phases=[...new Set(raw.toString("utf8").split(/\r?\n/).filter(x=>allowed.has(x)))].slice(0,64);}catch{}
      console.error(JSON.stringify({phase:"windows-actual-native-workbench",exitCode:result.status??null,timeout:result.error?.code==="ETIMEDOUT",outputBound:result.error?.code==="ENOBUFS",phases}));throw fail("workbench-outer-custody");
    }
    const proved=await readCandidateJson(receiptPath,4096),v=proved.value,w=v.workbench;
    const valid= w&&equal(Object.keys(w).sort(cmp),["schemaVersion","kind","nativeMarker","productionAssets","sidebar","composer","syntheticHistory","readOnlySession","updateDenied","idleSessionVerified","ownedSdkRuntimeObserved","instanceId"].sort(cmp))&&
      w.schemaVersion===2&&w.kind==="real-independent-packaged-workbench"&&sha.test(w.instanceId)&&w.ownedSdkRuntimeObserved===false&&
      ["nativeMarker","productionAssets","sidebar","composer","syntheticHistory","readOnlySession","updateDenied","idleSessionVerified"].every(key=>w[key]===true);
    if(!valid||!equal(Object.keys(v).sort(cmp),["schemaVersion","scope","challenge","manifestSha256","nativeSha256","sourceCommit","runId","attempt","nativeParentServerCleanupVerified","workbench"].sort(cmp))||v.schemaVersion!==1||v.scope!=="actual-private-windows-compatible-workbench-not-installer"||
      v.challenge!==challenge||v.manifestSha256!==manifestSha||v.nativeSha256!==m.native.sha256||v.sourceCommit!==source.commitSha||
      v.runId!==run.runId||v.attempt!==run.attempt||v.nativeParentServerCleanupVerified!==true)throw fail("workbench-receipt");
    for(const d of [ownNative,join(ownNative,"logs"),join(ownNative,"EBWebView")])await ordinary(d,false);
    for(const f of [join(ownNative,"logs","desktop.log"),join(ownNative,"last-version.json")])await ordinary(f);
    await missing(join(scratch,"candidate-runtime"));await missing(join(scratch,".pixh-windows-candidate-lease"));
    if(!equal(await peProof(exe),m.native)||!equal(await peProof(binary),m.native)||!equal(await peProof(custody),custodyProof)||
      !equal(await fileProof(manifestPath),dedicated.proof))throw fail("workbench-execution-mutation");
    return {schemaVersion:1,status:"verified-actual-native-windows-compatible-workbench",scope:v.scope,source,run,native:m.native,
      dedicatedManifestSha256:dedicated.proof.sha256,candidateManifestSha256:manifestSha,receiptSha256:proved.proof.sha256,
      nativeParentServerCleanupVerified:true,outerJobEmpty:true,actualWebView:true,compatibleStandaloneOnly:true,fullSdkVerified:false,
      systemInstallationPerformed:false,signedVerified:false,releaseStatus:"blocked"};
  }finally{for(const path of known)await missing(path);}
}
// The Windows native-compatible launch admission is deliberately unchanged.
// This separate owned candidate is only a physical byte-stage/readback; it
// carries no windows-launch-admission.json and can never enter the launcher.
const ownedPrefix="resources/server/node_modules/";
const ownedTransforms=Object.freeze([
  {path:ownedPrefix+"@earendil-works/pi-coding-agent/package.json",before:"ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f",staged:"016810de9087074b501a5b843ba13920e1cf966633672095d136944a26b100f5",after:"ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f"},
  {path:ownedPrefix+"@earendil-works/pi-coding-agent/dist/core/agent-session.js",before:PINNED_AGENT_SESSION_SHA256,staged:PINNED_AGENT_SESSION_SHA256,after:OVERLAY_NATIVE_AGENT_SESSION_SHA256},
  {path:ownedPrefix+"@earendil-works/pi-agent-core/dist/agent.js",before:PINNED_CORE_SHA256,staged:PINNED_CORE_SHA256,after:OVERLAY_CORE_SHA256},
]);
const rowProof=({bytes,sha256})=>({bytes,sha256});
export function planWindowsDormantOwnedCandidate(baseRows,stageRows,replacements){
  verifyWindowsPortableRows(baseRows);
  if(!Array.isArray(stageRows)||!Array.isArray(replacements)||replacements.length!==3||
    baseRows.some(row=>row.path==="windows-launch-admission.json"))throw fail("candidate-owned-plan-scope");
  const base=new Map(baseRows.map(row=>[row.path,rowProof(row)])),expected=new Map(baseRows.map(row=>[row.path,{...row,origin:"base"}]));
  const stage=new Map();
  for(const row of stageRows){
    if(!row.path.startsWith(ownedPrefix)||stage.has(row.path)||!windowsPortablePath(row.path)||
      !row.original||!row.staged||!sha.test(row.original.sha256)||!sha.test(row.staged.sha256)||
      !Number.isSafeInteger(row.original.bytes)||row.original.bytes<0||row.original.bytes>maxFile||
      !Number.isSafeInteger(row.staged.bytes)||row.staged.bytes<0||row.staged.bytes>maxFile)throw fail("candidate-owned-stage-row");
    const trans=ownedTransforms.find(t=>t.path===row.path);
    const rewrite=trans===ownedTransforms[0];
    if(rewrite?(row.transform!=="sdk-bundle-entry-rewrite"||row.sourcePath!==row.path.slice("resources/server/".length)||row.original.sha256!==trans.before||row.staged.sha256!==trans.staged):
      (row.transform!==null||!equal(row.original,row.staged)))throw fail("candidate-owned-stage-transform");
    stage.set(row.path,row);
    const old=base.get(row.path);
    if(old&&!equal(old,row.staged)&&!(rewrite&&equal(old,row.original)))throw fail("candidate-owned-overlay-conflict");
    if(!old)expected.set(row.path,{path:row.path,...row.staged,origin:"stage"});
  }
  // No arbitrary differences. Only the exact pinned three replacements, and
  // only when the underlying staged bytes have their independently known pins.
  const changes=ownedTransforms.map((t,i)=>{
    const row=stage.get(t.path),replacement=replacements[i],old=base.get(t.path);
    if(!row||row.original.sha256!==t.before||row.staged.sha256!==t.staged||
      replacement?.sha256!==t.after||!Number.isSafeInteger(replacement.bytes)||replacement.bytes<=0||replacement.bytes>maxFile||
      (i===0&&!equal(replacement,row.original))||
      (old&&!(equal(old,row.original)||equal(old,row.staged))))throw fail("candidate-owned-transform-pin");
    expected.set(t.path,{path:t.path,...replacement,origin:"transform",index:i});
    return {path:t.path,base:old??null,staged:row.staged,owned:replacement};
  });
  const copies=[...expected.values()].sort((a,b)=>cmp(a.path,b.path));
  const rows=copies.map(({path,bytes,sha256})=>({path,bytes,sha256}));
  const inventory=verifyWindowsPortableRows(rows);
  return {rows,copies,changes,inventory,baseInventory:verifyWindowsPortableRows(baseRows)};
}
async function rehearseDormantWindowsOwnedStage({scratch,candidate,baseRows,scriptPath,before,source,run,manifestSha,env,expectedNode}){
  const {stageIndependentRuntime}=await import("./independent-runtime-stage.mjs");
  const {buildOwnedSdkExecutionTransform}=await import("./independent-development-assembly.mjs");
  const stageRoot=join(scratch,"owned-runtime-inputs"),owned=join(scratch,"owned-candidate");
  const lock=JSON.parse(await readFile(join(project,"package-lock.json"),"utf8"));
  const lockInput=before.inputs.find(r=>r.path==="package-lock.json");
  if(!lockInput||!equal(await fileProof(join(project,"package-lock.json")),{bytes:lockInput.bytes,sha256:lockInput.sha256}))throw fail("candidate-owned-lock");
  await admitCandidateNtfs(candidate,scriptPath);
  const baseExpected=[...baseRows,{path:"windows-launch-admission.json",...await fileProof(join(candidate,"windows-launch-admission.json"))}].sort((a,b)=>cmp(a.path,b.path));
  if(baseExpected.find(r=>r.path==="windows-launch-admission.json").sha256!==manifestSha||!equal(await inventory(candidate),baseExpected))throw fail("candidate-owned-base");
  const stage=await stageIndependentRuntime({root:project,destination:stageRoot,executable:process.execPath,source});
  if(stage.schemaVersion!==1||stage.scope!=="verified-partial-runtime-input-staging-not-app-payload"||stage.recipe!=="actual-desktop-runtime-inputs"||stage.scan?.prohibited!==0||stage.platform!=="win32"||stage.architecture!=="x64"||!equal(stage.source,source)||stage.releaseStatus!=="blocked"||stage.licenseStatus!=="unverified")throw fail("candidate-owned-runtime-scope");
  const prerequisites=proveOwnedSdkSourcePrerequisites(stage.files,lock),closure=proveOwnedSdkDependencyClosure(stage.packages,stage.files,lock);
  if(prerequisites.ownedSdkExecutionVerified!==false||closure.missingRequired!==0||closure.productionExecutionAuthorized!==false)throw fail("candidate-owned-source-proof");
  const node=stage.files.find(row=>row.path==="resources/node/node.exe"),stageRows=stage.files.filter(row=>row.path!=="resources/node/node.exe");
  if(!node||!equal(node.original,rowProof(expectedNode))||!equal(node.staged,node.original)||node.transform!==null)throw fail("candidate-owned-node");
  const stageExpected=stage.files.map(row=>({path:row.path,...row.staged})).sort((a,b)=>cmp(a.path,b.path));
  if(stage.bytes!==verifyWindowsPortableRows(stageExpected).bytes)throw fail("candidate-owned-stage-inventory");
  const checkStage=async()=>{
    await admitCandidateNtfs(stageRoot,scriptPath);
    if(!equal(await inventory(stageRoot),stageExpected))throw fail("candidate-owned-stage-bytes");
  };
  await checkStage();
  const originalManifest=join(project,"node_modules/@earendil-works/pi-coding-agent/package.json");
  const direct=prerequisites.directPins.find(p=>p.path==="@earendil-works/pi-coding-agent/package.json");
  if(!direct||!equal(await fileProof(originalManifest),rowProof(direct)))throw fail("candidate-owned-original-manifest");
  const originalManifestBytes=await readFile(originalManifest);
  if(!equal({bytes:originalManifestBytes.length,sha256:digest(originalManifestBytes)},rowProof(direct)))throw fail("candidate-owned-original-manifest");
  const raw=await Promise.all(ownedTransforms.slice(1).map(async t=>{
    const row=stageRows.find(r=>r.path===t.path),file=join(stageRoot,t.path);
    if(!row||!equal(await fileProof(file),row.staged))throw fail("candidate-owned-original-transform");
    const bytes=await readFile(file);if(!equal({bytes:bytes.length,sha256:digest(bytes)},row.staged))throw fail("candidate-owned-original-transform");return bytes;
  }));
  const replacements=buildOwnedSdkExecutionTransform(raw[0],raw[1],originalManifestBytes);
  const plan=planWindowsDormantOwnedCandidate(baseRows,stageRows,replacements.map(bytes=>({bytes:bytes.length,sha256:digest(bytes)})));
  await mkdir(owned);
  for(let i=0;i<plan.copies.length;i+=16)await Promise.all(plan.copies.slice(i,i+16).map(async row=>{
    if(row.origin==="transform"){
      const dst=join(owned,row.path);await mkdir(dirname(dst),{recursive:true});await writeFile(dst,replacements[row.index],{flag:"wx"});
      if(!equal(await fileProof(dst),rowProof(row)))throw fail("candidate-owned-transform-copy");
    }else await copyRow(join(row.origin==="base"?candidate:stageRoot,row.path),owned,row.path,rowProof(row));
  }));
  await admitCandidateNtfs(owned,scriptPath);
  if(!equal(await inventory(owned),plan.rows))throw fail("candidate-owned-byte-set");
  // A second native read-only admission uses the established Windows ordinal
  // path comparator and held handles that reject named NTFS streams. It is
  // NOT the original launcher manifest and cannot select a child.
  const manifest={schemaVersion:1,scope:"private-windows-dormant-owned-sdk-byte-stage-not-launch-authority",source,candidateRun:run,
    baseManifestSha256:manifestSha,files:plan.rows,productionExecutionAuthorized:false,releaseStatus:"blocked"};
  const bytes=Buffer.from(JSON.stringify(manifest)+"\n");if(bytes.length>32*1024*1024)throw fail("candidate-owned-manifest-bound");
  const ownedManifestSha256=digest(bytes);await writeFile(join(scratch,"owned-stage-manifest.json"),bytes,{flag:"wx"});
  const readbackEnv={...env,PI_WINDOWS_DORMANT_OWNED_STAGE:"1",PI_WINDOWS_DORMANT_OWNED_STAGE_SHA:ownedManifestSha256};
  for(const key of ["PI_WINDOWS_CANDIDATE_SERVER","PI_WINDOWS_JOB_CHILD_FIXTURE","PI_INDEPENDENT_WINDOWS_WORKBENCH_REHEARSAL"])delete readbackEnv[key];
  const native=spawnSync("cargo",["test","--manifest-path","src-tauri/crates/independent-launcher/Cargo.toml","--locked","--offline","--target",targetTriple,"--no-default-features","--features","windows-lease-rehearsal","--test","windows_lease_custody","--","--ignored","--exact","actual_same_run_dormant_owned_stage","--nocapture","--test-threads=1"],
    {cwd:project,env:readbackEnv,encoding:"utf8",timeout:360000,maxBuffer:1024*1024,windowsHide:true});
  const marker="windows-private-owned-stage-v1: dormant owned bytes, native ordinal paths, held ordinary streams and exact snapshot readback verified; no launch";
  if(native.error||native.signal||native.status!==0||(native.stdout||"").split(marker).length!==2||!(native.stdout||"").includes("test result: ok. 1 passed; 0 failed; 0 ignored")){
    console.error(JSON.stringify({phase:"windows-dormant-owned-stage-native-readback",exitCode:native.status??null,timeout:native.error?.code==="ETIMEDOUT",outputBound:native.error?.code==="ENOBUFS"}));throw fail("candidate-owned-native-readback");
  }
  await checkStage();await admitCandidateNtfs(owned,scriptPath);
  if(!equal(await inventory(owned),plan.rows)||!equal(await inventory(candidate),baseExpected)||
    !equal(await fileProof(originalManifest),rowProof(direct))||!equal(await fileProof(join(scratch,"owned-stage-manifest.json")),{bytes:bytes.length,sha256:ownedManifestSha256}))throw fail("candidate-owned-post-readback");
  const current=createIndependentInventory();if(!equal(current.source,source)||!equal(current.inputs,before.inputs))throw fail("candidate-owned-source-mutation");
  return {schemaVersion:1,status:"verified-actual-windows-dormant-owned-sdk-byte-stage",scope:manifest.scope,source,candidateRun:run,
    baseManifestSha256:manifestSha,ownedManifestSha256,baseInventory:plan.baseInventory,ownedInventory:plan.inventory,transforms:plan.changes,prerequisites,dependencyClosure:closure,
    nativeOrdinalCaseAndStreamSnapshotVerified:true,physicalExactBytesVerified:true,ownedSdkExecutionVerified:false,
    productionExecutionAuthorized:false,systemInstallationPerformed:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
}
export async function assembleWindowsPrivateCandidate({isolated,trace,verifiedAssets,verifiedStandalone,nativeReceiptSha256,runtime}){
  if(process.platform!=="win32"||process.arch!=="x64"||process.versions.node!==nodeVersion||process.env.GITHUB_ACTIONS!=="true"||process.env.RUNNER_ENVIRONMENT!=="github-hosted"||!process.env.RUNNER_TEMP)throw fail("candidate-runner");
  if(!canonical(dirname(isolated),await realpath(tmpdir()))||!basename(isolated).startsWith("independent-standalone-")||!canonical(await realpath(isolated),isolated))throw fail("candidate-isolated-root");
  const before=createIndependentInventory(),source=before.source,run=candidateRun(),temp=await realpath(process.env.RUNNER_TEMP);
  if(before.sourceStatus!=="recorded"||source.status!=="clean"||!equal(trace.source,source)||!equal(trace.candidateRun,run)||trace.platform!=="win32"||trace.architecture!=="x64"||trace.releaseStatus!=="blocked"||trace.licenseStatus!=="unverified"||!equal(verifiedStandalone,trace.standalonePayload)||verifiedAssets.status!=="verified-actual-static-public-byte-readback"||!equal(verifiedAssets.source,source)||!equal(verifiedAssets.candidateRun,run)||verifiedAssets.manifestSha256!==trace.webAssets.manifestSha256||verifiedAssets.payloadVerified!==false||verifiedAssets.partialAssetPayloadVerified!==true||runtime.identity!=="verified-own-child"||runtime.compiledIndependentUpdate!=="denied-stable-feed"||runtime.windowsNativeJobCustodyVerified!==true||runtime.appSessionStartup?.status!=="verified-real-compatible-app-session-startup")throw fail("candidate-source-runtime");
  const nativeReceiptPath=join(temp,"independent-windows-native-preassembly.json"),readbackPath=join(temp,"independent-windows-native-payload-readback.json"),retainedDir=join(temp,"independent-windows-native-verified-tree"),nativeTree=join(retainedDir,"tree");
  const native=await readCandidateJson(nativeReceiptPath),readback=await readCandidateJson(readbackPath),r=readback.value;
  const nativeRows=expectedWindowsArchiveRows(native.value,source,run);
  if(native.proof.sha256!==nativeReceiptSha256||r.schemaVersion!==1||!equal(r.source,source)||!equal(r.run,run)||r.nativeReceiptSha256!==nativeReceiptSha256||!equal(r.archive,native.value.archive)||!equal(r.archiveInventory,native.value.archiveInventory)||!equal(r.retainedTreeInventory,native.value.archiveInventory)||r.verifiedTreeRetained!==true||r.exactDownloadedBytesVerified!==true||r.exactExtractedBytesVerified!==true||r.privateScratchRemoved!==true||r.nativeExecutionPerformed!==false||r.systemInstall!==false||r.fullAppVerified!==false||r.releaseStatus!=="blocked")throw fail("candidate-native-readback");
  const assets=join(temp,"independent-windows-web-asset-payload"),assetManifestPath=join(assets,"manifest.json"),assetManifest=await readCandidateJson(assetManifestPath,32*1024*1024),a=assetManifest.value;
  if(assetManifest.proof.sha256!==verifiedAssets.manifestSha256||!equal(a.source,source)||!equal(a.candidateRun,run)||a.platform!=="win32"||a.architecture!=="x64"||a.scope!=="actual-independent-static-public-bytes-not-app"||a.releaseStatus!=="blocked"||!Array.isArray(a.files)||a.files.length!==trace.webAssets.files)throw fail("candidate-asset-receipt");
  const assetTransport=[...a.files.map(x=>({path:x.path,bytes:x.bytes,sha256:x.sha256})),{path:"manifest.json",...assetManifest.proof}].sort((a,b)=>cmp(a.path,b.path));
  const plan=planWindowsCandidateRows(nativeRows,trace.files,a.files),server=join(isolated,"private-byte-readback");
  const scratch=await mkdtemp(join(temp,"pixh-windows-private-candidate-"));
  let launchAdmission,actualWorkbench,dormantOwnedStage,scriptWritten=false;
  const scriptPath=join(scratch,"ntfs.ps1");
  try{
    const candidate=join(scratch,"candidate");await writeFile(scriptPath,candidateNtfsScript,{flag:"wx"});scriptWritten=true;await mkdir(candidate);
    const checkInputs=async()=>{
      for(const path of [retainedDir,server,assets])await admitCandidateNtfs(path,scriptPath);
      if(!equal((await readdir(retainedDir)).sort(cmp),["tree"])||!equal(await inventory(nativeTree),nativeRows)||!equal(await inventory(server),plan.serverRows)||!equal(await inventory(assets),assetTransport)||!equal(await fileProof(nativeReceiptPath),native.proof)||!equal(await fileProof(readbackPath),readback.proof)||!equal(await fileProof(assetManifestPath),assetManifest.proof))throw fail("candidate-input-mutation");
      const after=createIndependentInventory();if(!equal(after.source,before.source)||!equal(after.inputs,before.inputs))throw fail("source-mutation");
    };
    await checkInputs();
    for(let i=0;i<plan.rows.length;i+=16)await Promise.all(plan.rows.slice(i,i+16).map(row=>{const from=row.path.startsWith("resources/server/")?join(server,row.path.slice("resources/server/".length)):join(nativeTree,row.path);return copyRow(from,candidate,row.path,{bytes:row.bytes,sha256:row.sha256});}));
    await admitCandidateNtfs(candidate,scriptPath);
    if(!equal(await inventory(candidate),plan.rows))throw fail("candidate-byte-set");
    await checkInputs();
    const guardSource="scripts/independent-standalone-network.cjs",guardRel="resources/guard/independent-standalone-network.cjs",manifestName="windows-launch-admission.json";
    const guard=before.inputs.find(row=>row.path===guardSource);
    if(!guard||!equal(await fileProof(join(project,guardSource)),{bytes:guard.bytes,sha256:guard.sha256}))throw fail("candidate-guard-proof");
    const admittedRows=[...plan.rows,{path:guardRel,bytes:guard.bytes,sha256:guard.sha256}].sort((a,b)=>cmp(a.path,b.path));verifyWindowsPortableRows(admittedRows);
    await copyRow(join(project,guardSource),candidate,guardRel,{bytes:guard.bytes,sha256:guard.sha256});
    const serverRow=plan.rows.find(row=>row.path==="resources/server/server.js");if(!serverRow)throw fail("candidate-server-proof");
    const manifest={schemaVersion:1,scope:"private-windows-launch-admission-not-launcher-or-installer",source,candidateRun:run,platform:"win32",architecture:"x64",identifier:independentIdentifier,nodeVersion,runtimeAuthority:"pi-compatible-standalone-not-owned-sdk",nativeReceiptSha256,nativeReadbackSha256:readback.proof.sha256,standaloneManifestSha256:verifiedStandalone.manifestSha256,assetManifestSha256:verifiedAssets.manifestSha256,nativeSha256:native.value.native.sha256,nodeSha256:native.value.node.sha256,serverSha256:serverRow.sha256,guardSha256:guard.sha256,files:admittedRows,ownedServerEnabled:false,fullSdkOverlayVerified:false,systemInstallationPerformed:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
    const raw=Buffer.from(JSON.stringify(manifest)+"\n");if(raw.length>32*1024*1024)throw fail("candidate-admission-manifest-bound");const manifestSha=digest(raw);
    const expectedRows=[...admittedRows,{path:manifestName,bytes:raw.length,sha256:manifestSha}].sort((a,b)=>cmp(a.path,b.path));verifyWindowsPortableRows(expectedRows);
    await writeFile(join(candidate,manifestName),raw,{flag:"wx"});const profileHome=join(scratch,"profile-home");await mkdir(profileHome);await mkdir(join(profileHome,".pi-agent-independent-development"));
    if(!equal(await inventory(candidate),expectedRows))throw fail("candidate-admission-inputs");
    await admitCandidateNtfs(candidate,scriptPath);await admitCandidateNtfs(profileHome,scriptPath);
    const env={...windowsCompilerEnvironment(),CARGO_TERM_COLOR:"never",GITHUB_ACTIONS:"true",RUNNER_ENVIRONMENT:"github-hosted",GITHUB_SHA:source.commitSha,GITHUB_RUN_ID:run.runId,GITHUB_RUN_ATTEMPT:run.attempt,RUNNER_TEMP:temp,PI_WINDOWS_ADMISSION_ACTUAL:"1",PI_WINDOWS_JOB_CHILD_FIXTURE:"1",PI_WINDOWS_CANDIDATE_SERVER:"1",PI_WINDOWS_ADMISSION_SCRATCH:scratch,PI_WINDOWS_ADMISSION_TREE_SHA:source.treeSha,PI_WINDOWS_ADMISSION_MANIFEST_SHA:manifestSha,PI_WINDOWS_ADMISSION_NATIVE_RECEIPT_SHA:nativeReceiptSha256,PI_WINDOWS_ADMISSION_NATIVE_READBACK_SHA:readback.proof.sha256,PI_WINDOWS_ADMISSION_STANDALONE_SHA:verifiedStandalone.manifestSha256,PI_WINDOWS_ADMISSION_ASSETS_SHA:verifiedAssets.manifestSha256,PI_WINDOWS_ADMISSION_NATIVE_SHA:native.value.native.sha256,PI_WINDOWS_ADMISSION_NODE_SHA:native.value.node.sha256,PI_WINDOWS_ADMISSION_SERVER_SHA:serverRow.sha256,PI_WINDOWS_ADMISSION_GUARD_SHA:guard.sha256};
    if(process.env.GITHUB_SHA!==source.commitSha)throw fail("candidate-checkout-sha");
    const result=spawnSync("cargo",["test","--manifest-path","src-tauri/crates/independent-launcher/Cargo.toml","--locked","--offline","--target",targetTriple,"--no-default-features","--features","windows-lease-rehearsal","--test","windows_lease_custody","--","--ignored","--exact","actual_same_run_candidate_lease_child","--nocapture","--test-threads=1"],{cwd:project,env,encoding:"utf8",timeout:360000,maxBuffer:1024*1024,windowsHide:true});
    const marker="windows-private-admission-v1: same-run actual candidate verified; no launch",markerCount=(result.stdout||"").split(marker).length-1;
    const leaseMarker="windows-private-admission-v2: same-run held ordinary streams, alternate stream and namespace recheck across fixed synthetic job child verified; no candidate execution",leaseMarkerCount=(result.stdout||"").split(leaseMarker).length-1;
    const serverMarker="windows-private-candidate-server-v1: native test parent owns exact compatible candidate Node, loopback listener PID, closed identity and job cleanup verified; no Tauri app or model",serverMarkerCount=(result.stdout||"").split(serverMarker).length-1;
    const passed=(result.stdout||"").includes("test result: ok. 1 passed; 0 failed; 0 ignored");
    if(result.error||result.signal||result.status!==0||markerCount!==1||leaseMarkerCount!==1||serverMarkerCount!==1||!passed){
      const allowed=new Set(["windows-admission-manifest-digest","windows-admission-manifest-schema","windows-admission-scope","windows-admission-proof-binding","windows-admission-case-compare","windows-admission-case-collision","windows-admission-file-link","windows-admission-file-path","windows-admission-file-bytes","windows-admission-ntfs","windows-admission-fixed-volume","windows-admission-profile","windows-admission-tree-changed","windows-admission-file-set","windows-admission-alternate-stream","windows-admission-directory-stream","windows-admission-stream-query","windows-admission-stream-record","windows-admission-lease-unavailable","windows-admission-lease-file","windows-admission-lease-bound","windows-admission-held-identity","windows-admission-directory-changed","windows-admission-write-sharing","windows-admission-runtime-clone-missing","windows-admission-runtime-output-bound","windows-admission-runtime-clone-bytes","windows-admission-runtime-clone-set","windows-admission-runtime-cleanup-bound","windows-admission-runtime-cleanup-reparse","windows-candidate-random","windows-candidate-tcp-table","windows-candidate-foreign-listener","windows-candidate-identity-framing","windows-candidate-identity-status","windows-candidate-identity-mismatch","windows-candidate-create-suspended","windows-candidate-startup-timeout","windows-candidate-listener-lost","windows-candidate-cleanup","windows-candidate-listener-cleanup"]);
      const codes=[...new Set(((result.stdout||"")+"\n"+(result.stderr||"")).match(/\bwindows-(?:admission|candidate)-[a-z-]+\b/g)||[])].filter(code=>allowed.has(code)).slice(0,4);
      console.error(JSON.stringify({phase:"windows-candidate-rust-admission",exitCode:Number.isInteger(result.status)?result.status:null,timeout:result.error?.code==="ETIMEDOUT",outputBound:result.error?.code==="ENOBUFS",markerCount,leaseMarkerCount,serverMarkerCount,passed,codes}));throw fail("candidate-rust-admission");
    }
    if(await lstat(join(scratch,".pixh-windows-candidate-lease")).then(()=>true,error=>{if(error.code==="ENOENT")return false;throw error;}))throw fail("candidate-lease-cleanup");
    await admitCandidateNtfs(candidate,scriptPath);
    if(!equal(await inventory(candidate),expectedRows)||!equal(await readdir(profileHome),[".pi-agent-independent-development"])||(await readdir(join(profileHome,".pi-agent-independent-development"))).length!==0)throw fail("candidate-admission-mutation");
    await checkInputs();
    actualWorkbench=await verifyActualNativeWorkbench({scratch,temp,env,before,source,run,manifestSha,nativeSha:native.value.native.sha256});
    await admitCandidateNtfs(candidate,scriptPath);
    if(!equal(await inventory(candidate),expectedRows)||!equal(await readdir(profileHome),[".pi-agent-independent-development"])||(await readdir(join(profileHome,".pi-agent-independent-development"))).length!==0)throw fail("workbench-admission-mutation");
    await checkInputs();
    dormantOwnedStage=await rehearseDormantWindowsOwnedStage({scratch,candidate,baseRows:admittedRows,scriptPath,before,source,run,manifestSha,env,expectedNode:native.value.node});
    await checkInputs();
    launchAdmission={schemaVersion:1,status:"verified-private-windows-candidate-snapshot-admission",manifestSha256:manifestSha,inventory:verifyWindowsPortableRows(expectedRows),runtimeAuthority:manifest.runtimeAuthority,nativeExecutionPerformed:false,ownedServerEnabled:false,immutableLaunchLeaseVerified:false,alternateStreamsVerified:true,heldOrdinaryStreamLeaseVerified:true,treeRecheckedAcrossSyntheticChild:true,syntheticJobChildCustodyVerified:true,candidateExecutableExecuted:true,candidateNodeExecuted:true,nativeTestParentOwnedCompatibleServerVerified:true,actualNativeAppOwnedServer:false,compatibleStandaloneOnly:true,systemInstallationPerformed:false,signedVerified:false,releaseStatus:"blocked"};
  }finally{if(scriptWritten)await admitCandidateNtfs(scratch,scriptPath);await rm(scratch,{recursive:true,force:false,maxRetries:10,retryDelay:150});}
  return {schemaVersion:1,status:"verified-actual-windows-private-directory-assembly",scope:"private-windows-byte-candidate-and-native-compatible-workbench-not-installer",source,candidateRun:run,nativeReceiptSha256,nativeReadbackSha256:readback.proof.sha256,archiveInventory:native.value.archiveInventory,standalone:verifiedStandalone,assets:verifiedAssets,assemblyInventory:plan.inventory,identicalAssetOverlap:plan.identicalOverlap,launchAdmission,actualWorkbench,dormantOwnedStage,ntfsOrdinaryTreeVerified:true,exactAssembledBytesVerified:true,privateAssemblyScratchRemoved:true,nativeExecutionPerformed:true,actualNativeAppOwnedServer:true,fullSdkOverlayVerified:false,systemInstallationPerformed:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{if(process.argv.length===2)await windowsNativePreassembly();else if(process.argv.length===3&&process.argv[2]==="--readback")await windowsNativePayloadReadback();else throw fail("arguments");}
  catch(error){console.error(JSON.stringify({status:"windows-native-preassembly-failed",code:/^(?:windows-native-preassembly|compiler-output|portable-node-custody)-[a-z-]+$/.test(error?.message)?error.message:"windows-native-preassembly-unreadable",releaseStatus:"blocked"}));process.exitCode=1;}
}
