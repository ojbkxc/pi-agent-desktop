/** Actual Intel-target macOS development preassembly, on the real SDK26
 * macOS runner. x64 execution may be Rosetta; no physical Intel assumption,
 * WebView, app-owned server, signed/notarized product or system install. */
import {createHash,randomBytes} from "node:crypto";
import {constants,createReadStream} from "node:fs";
import {chmod,copyFile,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rm,writeFile} from "node:fs/promises";
import {dirname,join,resolve} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {spawn,spawnSync} from "node:child_process";
import {isDeepStrictEqual as equal} from "node:util";
import {createIndependentInventory,noticeFiles} from "./independent-release-inventory.mjs";
import {candidateRun} from "./independent-evidence-run.mjs";
import {checkCargoGraph,checkNonprobeConfig,nonprobeCapabilities} from "./independent-native-nonprobe.mjs";
import {independentDataRoot,independentEnvironment,independentIdentifier,prepareIndependentStorage} from "./independent-dev.mjs";
import {auditBundledRuntime} from "./independent-license-audit.mjs";
import {scanPayload} from "./packaged-payload.mjs";
import {verifyPortableNodeCustody,fixturePath as custodyFixturePath} from "./independent-portable-node-custody.mjs";
import {stageCompilerOutput} from "./independent-compiler-output.mjs";
import {windowsPortablePath,verifyWindowsPortableRows} from "./independent-windows-native-preassembly.mjs";
const project=fileURLToPath(new URL("../",import.meta.url)),configPath="src-tauri/tauri.independent.nonprobe.conf.json",templatePath="desktop/server-helper-Info.plist";
const targetTriple="x86_64-apple-darwin",nodeVersion="22.19.0",appName="PIXH Development Rehearsal.app",helperName="PIXH Development Server.app";
const binaryRel=appName+"/Contents/MacOS/pi-agent-independent-dev",res=appName+"/Contents/Resources/",helper=res+helperName+"/Contents/",nodeRel=helper+"MacOS/node",npmPrefix=helper+"MacOS/node_modules/npm/";
const maxFile=512*1024*1024,maxFiles=30000;
const digest=b=>createHash("sha256").update(b).digest("hex");
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const fail=code=>new Error("macos-intel-preassembly-"+code);
function version(v){return [v>>>16,(v>>>8)&255,v&255].join(".");}
export function parseMachO64X64(bytes,fileBytes=null){
  if(!Buffer.isBuffer(bytes)||bytes.length<32||bytes.readUInt32LE(0)!==0xfeedfacf||bytes.readUInt32LE(4)!==0x01000007||
    bytes.readUInt32LE(12)!==2)throw fail("mach-o-x64");
  const commands=bytes.readUInt32LE(16),size=bytes.readUInt32LE(20);
  if(commands<1||commands>4096||size<8||size>1024*1024||32+size>bytes.length)throw fail("mach-o-commands");
  let pos=32,sdk=null,minimumOs=null,codeSignatureTablePresent=false;
  for(let i=0;i<commands;i++){
    if(pos+8>32+size)throw fail("mach-o-command");
    const command=bytes.readUInt32LE(pos),len=bytes.readUInt32LE(pos+4);
    if(len<8||len%4!==0||pos+len>32+size)throw fail("mach-o-command");
    if(command===0x32){
      if(len<24||bytes.readUInt32LE(pos+8)!==1||sdk!==null)throw fail("mach-o-platform");
      minimumOs=version(bytes.readUInt32LE(pos+12));sdk=version(bytes.readUInt32LE(pos+16));
    }else if(command===0x24){
      if(len<16||sdk!==null)throw fail("mach-o-platform");
      minimumOs=version(bytes.readUInt32LE(pos+8));sdk=version(bytes.readUInt32LE(pos+12));
    }else if(command===0x1d){
      if(len<16||codeSignatureTablePresent)throw fail("mach-o-signature-directory");
      const at=bytes.readUInt32LE(pos+8),length=bytes.readUInt32LE(pos+12);
      if(length===0||at===0||(fileBytes!==null&&(at+length>fileBytes||at<32+size)))throw fail("mach-o-signature-directory");
      codeSignatureTablePresent=true;
    }
    pos+=len;
  }
  if(pos!==32+size||!sdk||!minimumOs)throw fail("mach-o-sdk");
  return {format:"thin-Mach-O-64",architecture:"x86_64",fileType:"executable",minimumOs,sdk,codeSignatureTablePresent,signatureVerified:false,notarizationVerified:false};
}
async function ordinary(path,file=true){
  const stat=await lstat(path);
  if(await realpath(path)!==path||(file?(!stat.isFile()||stat.nlink!==1||stat.size>maxFile):!stat.isDirectory())||
    stat.uid!==process.getuid()||(stat.mode&0o7022)!==0)throw fail("ordinary-path");
  return stat;
}
async function fileProof(path){
  const before=await ordinary(path),h=createHash("sha256");let bytes=0;
  for await(const part of createReadStream(path,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})){bytes+=part.length;if(bytes>maxFile)throw fail("file-bound");h.update(part);}
  const after=await ordinary(path);
  if(bytes!==before.size||after.size!==before.size||after.ino!==before.ino||after.dev!==before.dev||after.mode!==before.mode)throw fail("file-changed");
  return {bytes,sha256:h.digest("hex"),mode:before.mode&0o777};
}
async function machProof(path){
  const proof=await fileProof(path),h=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const b=Buffer.alloc(Math.min(1024*1024+32,proof.bytes)),r=await h.read(b,0,b.length,0);
    return {...proof,...parseMachO64X64(b.subarray(0,r.bytesRead),proof.bytes)};
  }finally{await h.close();}
}
async function walk(root,rel="",omitNpmrc=false){
  await ordinary(rel?join(root,rel):root,false);const found=[];
  for(const entry of (await readdir(rel?join(root,rel):root,{withFileTypes:true})).sort((a,b)=>cmp(a.name,b.name))){
    const path=rel?rel+"/"+entry.name:entry.name;
    if(path===".npmrc"&&omitNpmrc){await ordinary(join(root,path));continue;} // intentional omission, no config read
    if(!windowsPortablePath(path)||entry.isSymbolicLink())throw fail("unsafe-path");
    if(entry.isDirectory())found.push(...await walk(root,path,omitNpmrc));
    else if(entry.isFile())found.push(path);
    else throw fail("ordinary-path");
    if(found.length>maxFiles)throw fail("file-count");
  }
  return found.sort(cmp);
}
async function inventory(root,omitNpmrc=false){
  const paths=await walk(root,"",omitNpmrc),rows=[];
  for(let i=0;i<paths.length;i+=16)rows.push(...await Promise.all(paths.slice(i,i+16).map(async path=>({path,...await fileProof(join(root,path))}))));
  verifyWindowsPortableRows(rows);return rows;
}
async function copyRow(from,root,rel,expected,mode){
  const target=join(root,rel);
  await mkdir(dirname(target),{recursive:true,mode:0o700});
  if(!equal(await fileProof(from),expected))throw fail("source-byte");
  await copyFile(from,target,constants.COPYFILE_EXCL);await chmod(target,mode);
  if(!equal(await fileProof(target),{bytes:expected.bytes,sha256:expected.sha256,mode})||!equal(await fileProof(from),expected))throw fail("copy-byte");
}
const osEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([key])=>new Set(["PATH","HOME","TMPDIR","TMP","TEMP","LANG","LC_ALL","USER","LOGNAME","SHELL","CARGO_HOME","RUSTUP_HOME","RUSTUP_TOOLCHAIN","DEVELOPER_DIR"]).has(key)));
function tool(exe,args,{env=osEnv(),cwd=project,timeout=30000,maxBuffer=4*1024*1024,phase="generic"}={}){
  const r=spawnSync(exe,args,{env,cwd,encoding:"utf8",timeout,maxBuffer});
  if(r.error||r.signal!==null||r.status!==0){
    const safePhase=["sdk-version","sdk-root","rosetta","tar-build","tar-extract","plist-lint","generic"].includes(phase)?phase:"generic";
    console.error(JSON.stringify({phase:"macos-intel-"+safePhase,exitCode:r.status,signal:r.signal,errorCode:typeof r.error?.code==="string"&&/^[A-Z0-9_]+$/.test(r.error.code)?r.error.code:null}));
    throw fail(safePhase+"-command");
  }
  return r.stdout.trim();
}
// setup-node runs x64 under Rosetta on the macos-26 arm64 image. Apple's
// SDK lookup itself need not be translated; execute the actual installed
// xcrun in the native runner architecture and retain exact SDK26 admission.
export function macNativeSdkArgs(runnerArch,query){
  const arch=runnerArch==="ARM64"?"-arm64":runnerArch==="X64"?"-x86_64":null;
  if(!arch||!["--show-sdk-version","--show-sdk-path"].includes(query))throw fail("runner-sdk-tool-scope");
  return [arch,"/usr/bin/xcrun","--sdk","macosx",query];
}
export function macExecutionEvidence({platform,architecture,node,sdk,translated}){
  if(platform!=="darwin"||architecture!=="x64"||node!==nodeVersion||!/^26(?:\.\d+){1,2}$/.test(sdk)||!["0","1",""].includes(translated))throw fail("runner-sdk-architecture");
  return {platform,executionArchitecture:"x86_64",nodeVersion:node,macSdk:sdk,rosetta:translated==="1"?"translated":translated==="0"?"not-translated":"not-reported",
    physicalIntelHardwareVerified:false};
}
async function compile({target,config,sdkRoot}){
  checkNonprobeConfig(config);
  const env={...osEnv(),CARGO_TARGET_DIR:target,CARGO_TERM_COLOR:"never",TAURI_CONFIG:JSON.stringify(config),PI_AGENT_INDEPENDENT_DEV:"1",SDKROOT:sdkRoot,MACOSX_DEPLOYMENT_TARGET:"11.0"};
  const args=["--manifest-path","src-tauri/Cargo.toml","--no-default-features","--locked","--offline"];
  const meta=spawnSync("cargo",["metadata",...args,"--filter-platform",targetTriple,"--format-version","1"],{cwd:project,env,encoding:"utf8",maxBuffer:64*1024*1024});
  if(meta.status!==0)throw fail("cargo-metadata");
  const metadata=JSON.parse(meta.stdout),proof=checkCargoGraph(metadata),packages=new Map(metadata.packages.map(pkg=>[pkg.id,pkg.name]));
  if(metadata.resolve.nodes.some(node=>packages.get(node.id)==="independent-launcher"))throw fail("cargo-launcher-feature");
  const binary=join(target,targetTriple,"debug","pi-agent-desktop");
  const child=spawn("cargo",["build",...args,"--target",targetTriple,"--message-format=json"],{cwd:project,env,stdio:["ignore","pipe","pipe"]});
  let pending="",rootArtifact=0,bad=false,teamStore=false,launcher=false;const codes=new Set();
  const consume=line=>{try{const r=JSON.parse(line);if(r.reason==="compiler-message"&&r.message?.level==="error"&&/^E\d{4}$/.test(r.message.code?.code))codes.add(r.message.code.code);
    if(r.reason==="compiler-artifact"){
      if(/(?:team-store@|\/team-store#)/.test(r.package_id))teamStore=true;
      if(/(?:independent-launcher@|\/independent-launcher#)/.test(r.package_id))launcher=true;
      if(r.package_id===proof.root&&r.target?.kind?.includes("bin")&&r.executable===binary&&equal(r.features,[]))rootArtifact++;
    }
  }catch{bad=true;}};
  child.stdout.on("data",chunk=>{pending+=chunk.toString("utf8");if(pending.length>32*1024*1024){bad=true;pending="";return;}const lines=pending.split("\n");pending=lines.pop();for(const line of lines)if(line.trim())consume(line);});child.stderr.resume();
  const result=await new Promise(done=>{child.once("error",()=>done(null));child.once("close",(code,signal)=>done({code,signal}));});
  if(pending.trim())consume(pending);
  if(result?.code!==0||result.signal!==null||rootArtifact!==1||bad||teamStore||launcher){console.error(JSON.stringify({phase:"macos-intel-nonprobe-compile",exitCode:result?.code??null,rootArtifact,bad,teamStore,launcher,rustErrorCodes:[...codes]}));throw fail("cargo-artifact");}
  return {binary,graph:{graphSha256:proof.graphSha256,packages:proof.packages,buildFeatures:[],teamStoreResolved:false,launcherResolved:false,actualCompilerArtifact:true}};
}
export const privateMacParentPlist={CFBundleDevelopmentRegion:"English",CFBundleDisplayName:"PIXH Development Rehearsal",CFBundleExecutable:"pi-agent-independent-dev",CFBundleIdentifier:independentIdentifier,
  CFBundleInfoDictionaryVersion:"6.0",CFBundleName:"PIXH Development Rehearsal",CFBundlePackageType:"APPL",CFBundleShortVersionString:"0.0.0",CFBundleVersion:"0.0.0",LSMinimumSystemVersion:"11.0"};
export const privateMacHelperPlist={...privateMacParentPlist,CFBundleDisplayName:"PIXH (Development)",CFBundleExecutable:"node",CFBundleName:"PIXH Development Server",LSBackgroundOnly:true};
const plistProgram=`
import sys, json, plistlib
raw=sys.stdin.buffer.read(65537)
if len(raw)>65536: sys.exit(2)
if sys.argv[1]=="template":
    data=plistlib.loads(raw)
    if data.get("CFBundleIdentifier")!="com.abcwyc.pi-agent" or data.get("CFBundleExecutable")!="node" or data.get("LSBackgroundOnly") is not True: sys.exit(3)
    sys.stdout.write("TEMPLATE_ADMITTED")
elif sys.argv[1]=="project": sys.stdout.buffer.write(plistlib.dumps(json.loads(raw),fmt=plistlib.FMT_XML,sort_keys=True))
elif sys.argv[1]=="read": sys.stdout.write(json.dumps(plistlib.loads(raw),sort_keys=True,separators=(",",":")))
else: sys.exit(4)
`;
// The fixed plist/tar parsers do not execute target code. Like xcrun,
// run Python in the hosted runner's native architecture, not Rosetta.
export function macNativePythonInvocation(platform,runnerArch,args){
  const python="/usr/bin/python3";
  if(platform==="linux")return {exe:python,args}; // local parser fixture only
  const arch=runnerArch==="ARM64"?"-arm64":runnerArch==="X64"?"-x86_64":null;
  if(platform!=="darwin"||!arch)throw fail("runner-python-tool-scope");
  return {exe:"/usr/bin/arch",args:[arch,python,...args]};
}
export function plist(op,input){
  if(!["template","project","read"].includes(op))throw fail("plist-operation");
  const command=macNativePythonInvocation(process.platform,process.env.RUNNER_ARCH,["-I","-S","-c",plistProgram,op]);
  const result=spawnSync(command.exe,command.args,{input:Buffer.isBuffer(input)?input:Buffer.from(input,"utf8"),env:{PATH:"/usr/bin:/bin",LANG:"C"},encoding:"buffer",timeout:120000,maxBuffer:65536});
  if(result.error||result.signal!==null||result.status!==0||!Buffer.isBuffer(result.stdout)){
    console.error(JSON.stringify({phase:"macos-intel-plist-"+op,exitCode:result.status,signal:result.signal,errorCode:typeof result.error?.code==="string"&&/^[A-Z0-9_]+$/.test(result.error.code)?result.error.code:null}));
    throw fail("plist-"+op);
  }
  return result.stdout;
}
export function macTarInventory(files){
  verifyWindowsPortableRows(files);
  const seen=new Map();
  for(const row of files){
    if(!row.path.startsWith(appName+"/")||![0o600,0o700].includes(row.mode)||seen.has(row.path))throw fail("archive-row");
    for(let dir=dirname(row.path);dir!=='.';dir=dirname(dir)){
      const old=seen.get(dir);if(old&&old.type!=="directory")throw fail("archive-collision");
      seen.set(dir,{path:dir,type:"directory",mode:0o700,bytes:0});
    }
    if(seen.has(row.path))throw fail("archive-collision");
    seen.set(row.path,{...row,type:"file"});
  }
  return [...seen.values()].sort((a,b)=>cmp(a.path,b.path));
}
// Inspect and manually extract exact admitted members only. Actual system
// tar creates the archive; this parser never uses tarfile.extractall.
const tarProgram=`
import os, sys, json, tarfile, hashlib
archive, inventory, target=sys.argv[1:]
rows=json.load(open(inventory,"r",encoding="utf-8"))
expected={r["path"]:r for r in rows}
if len(expected)!=len(rows): sys.exit(2)
with tarfile.open(archive,"r:gz") as tar:
    members=tar.getmembers()
    found={}
    for member in members:
        name=member.name.rstrip("/") if member.isdir() else member.name
        if name not in expected or name in found or member.issym() or member.islnk(): sys.exit(3)
        row=expected[name]
        if not (member.isdir() if row["type"]=="directory" else member.isreg()) or member.size!=row["bytes"] or member.mode&0o7777!=row["mode"]: sys.exit(4)
        if member.uid!=os.getuid() or member.gid!=os.getgid(): sys.exit(5)
        found[name]=member
    if set(found)!=set(expected): sys.exit(6)
    os.mkdir(target,0o700)
    for r in sorted(rows,key=lambda r:(r["path"].count("/"),r["path"])):
        path=os.path.join(target,*r["path"].split("/"))
        if os.path.commonpath([target,path])!=target: sys.exit(7)
        if r["type"]=="directory": os.mkdir(path,r["mode"]);continue
        fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,r["mode"])
        h=hashlib.sha256(); count=0
        with os.fdopen(fd,"wb") as dst, tar.extractfile(found[r["path"]]) as src:
            while True:
                chunk=src.read(65536)
                if not chunk: break
                count+=len(chunk)
                if count>r["bytes"]: sys.exit(8)
                h.update(chunk);dst.write(chunk)
        if count!=r["bytes"] or h.hexdigest()!=r["sha256"]: sys.exit(9)
        os.chmod(path,r["mode"])
print("PIXH_MACOS_PRIVATE_TAR_EXTRACTED")
`;
export function extractPrivateMacTar({archive,inventoryPath,extracted,cwd}){
  const command=macNativePythonInvocation(process.platform,process.env.RUNNER_ARCH,["-I","-S","-c",tarProgram,archive,inventoryPath,extracted]);
  if(tool(command.exe,command.args,{cwd,timeout:360000,phase:"tar-extract"})!=="PIXH_MACOS_PRIVATE_TAR_EXTRACTED")throw fail("tar-extract");
}
const denyNetwork=`const net=require("node:net"),dns=require("node:dns"),dgram=require("node:dgram");const refuse=()=>{throw Error("offline private probe denies network")};net.Socket.prototype.connect=refuse;dns.lookup=refuse;dns.resolve=refuse;dgram.createSocket=refuse;`;
const profilePhases=new Set(["prepared","node-version","npm-version","npx-version","before-native-refusals","missing-independent-marker","wrong-independent-root","forbidden-packaged-opt-in","unavailable-native-materializer","after-native-refusals"]);
const profileParents=new Map([["","root"],["home","home"],["home/.pi","pi-directory"],["home/.pi/agent","agent-directory"],["home/.cache","cache-directory"],["home/.config","config-directory"],["home/.local","local-directory"],["home/.local/share","data-directory"],["home/.local/state","state-directory"],["home/.runtime","runtime-directory"],["home/tmp","temporary-directory"],["home/Library","library-directory"],["home/Library/Caches","library-cache"],["home/Library/Application Support","library-support"],["home/.npm","npm-directory"],["home/.npm/_logs","npm-logs"],["home/.npm/_cacache","npm-cache"]]);
const profileNames=new Map([["sentinel.txt","sentinel"],[".npmrc","npm-config"],[".npm","npm-directory"],["_logs","npm-logs"],["_cacache","npm-cache"],["npm-cache","npm-cache"],["auth.json","agent-auth"],["models.json","agent-models"],["settings.json","settings"],["mcp-auth.json","mcp-auth"],[".node_repl_history","node-history"],[".DS_Store","finder-metadata"],["desktop.log","desktop-log"],["last-version.json","version-state"],[".window-state.json","window-state"]]);
export function macProfileDiagnostic(phase,parent,name,kind,visited){
  return {phase:"macos-native-profile",step:profilePhases.has(phase)?phase:"other",parentClass:profileParents.get(parent)??"other",entryClass:profileNames.get(name)??"other",kind:["file","directory","link","other"].includes(kind)?kind:"other",visited:Number.isSafeInteger(visited)&&visited>=0&&visited<=4096?visited:null};
}
// npm 10.9.3 calls module.enableCompileCache() during CLI startup, even for
// --version. Keep the offline CLI probe from populating the synthetic profile.
export function macOfflineVersionEnv(env){return {...env,NODE_DISABLE_COMPILE_CACHE:"1"};}
async function offlineAndRefuse({root,packageRoot,native,node,npmVersion}){
  const home=join(root,"probe-home");await mkdir(home,{mode:0o700});const appRoot=independentDataRoot(home),launch={token:randomBytes(32).toString("hex"),instance:randomBytes(32).toString("hex")};
  const env=independentEnvironment(process.env,appRoot,{server:true,launch});await prepareIndependentStorage(appRoot,env);
  const guard=join(root,"deny-network.cjs"),user=join(home,"empty-user-npmrc"),global=join(home,"empty-global-npmrc");
  for(const [path,bytes] of [[guard,denyNetwork],[user,""],[global,""]])await writeFile(path,bytes,{flag:"wx",mode:0o600});
  const nodePath=join(packageRoot,nodeRel),nativePath=join(packageRoot,binaryRel),probeEnv={...env,PATH:dirname(nodePath),npm_config_offline:"true",npm_config_ignore_scripts:"true",npm_config_update_notifier:"false",npm_config_audit:"false",npm_config_fund:"false",npm_config_logs_max:"0",npm_config_userconfig:user,npm_config_globalconfig:global,npm_config_cache:join(home,"npm-cache")};
  const run=(exe,args,env)=>spawnSync(exe,args,{cwd:home,env,encoding:"utf8",maxBuffer:8192,timeout:20000});
  const checkVersion=(exe,args,wanted)=>{const r=run(exe,args,macOfflineVersionEnv(probeEnv));if(r.error||r.signal||r.status!==0||r.stderr.trim()||r.stdout.trim()!==wanted)throw fail("offline-runtime");};
  const sentinel=join(appRoot,"home","sentinel.txt");
  const profileSnapshot=async phase=>{
    const paths=[];let visited=0;
    async function check(dir,rel=""){
      await ordinary(dir,false);
      for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>cmp(a.name,b.name))){
        const path=rel?rel+"/"+entry.name:entry.name,full=join(dir,entry.name);
        const kind=entry.isSymbolicLink()?"link":entry.isFile()?"file":entry.isDirectory()?"directory":"other";
        if(++visited>4096){console.error(JSON.stringify(macProfileDiagnostic(phase,rel,entry.name,kind,visited)));throw fail("profile-diagnostic-bound");}
        if(kind==="directory"){paths.push({path,directory:true});await check(full,path);}
        else if(kind==="file"&&full===sentinel)paths.push({path,...await fileProof(full)});
        else {console.error(JSON.stringify(macProfileDiagnostic(phase,rel,entry.name,kind,visited)));throw fail("unexpected-profile-output");}
      }
    }
    await check(appRoot);return paths.sort((a,b)=>cmp(a.path,b.path));
  };
  await profileSnapshot("prepared");
  checkVersion(nodePath,["--require",guard,"-e","process.stdout.write(process.platform+':'+process.arch+':'+process.versions.node)"],"darwin:x64:"+nodeVersion);
  await profileSnapshot("node-version");
  for(const cli of ["npm","npx"]){checkVersion(nodePath,["--require",guard,join(packageRoot,npmPrefix+"bin/"+cli+"-cli.js"),"--version"],npmVersion);await profileSnapshot(cli+"-version");}
  await writeFile(sentinel,"private-profile-sentinel",{flag:"wx",mode:0o600});
  const before=await profileSnapshot("before-native-refusals");
  const cases=[
    {name:"missing-independent-marker",env:{...env,PI_AGENT_INDEPENDENT_DEV:"0"},args:[],exit:1,message:"Independent development build/config mismatch or packaging blocked"},
    {name:"wrong-independent-root",env:{...env,PI_INDEPENDENT_DATA_ROOT:join(home,"wrong-root")},args:[],exit:1,message:"Independent development build/config mismatch or packaging blocked"},
    {name:"forbidden-packaged-opt-in",env:{...env,PI_INDEPENDENT_PACKAGED_LAUNCH_REHEARSAL:"1"},args:[],exit:1,message:"Independent development build/config mismatch or packaging blocked"},
    {name:"unavailable-native-materializer",env,args:["--independent-development-install-rehearsal","install"],exit:2,message:"Independent development materializer unavailable"},
  ],refusals=[];
  for(const c of cases){const r=run(nativePath,c.args,c.env);if(r.error||r.signal||r.status!==c.exit||r.stdout.trim()||r.stderr.trim()!==c.message)throw fail("native-refusal");refusals.push({name:c.name,exitCode:c.exit});await profileSnapshot(c.name);}
  const {mode:nativeMode,...nativeIdentity}=await machProof(nativePath),{mode:nodeMode,...nodeIdentity}=await machProof(nodePath);
  const observed=await profileSnapshot("after-native-refusals");
  if(!equal(observed,before))console.error(JSON.stringify({phase:"macos-native-profile",step:"after-native-refusals",expectedEntries:before.length,observedEntries:observed.length}));
  if(!equal(observed,before)||nativeMode!==0o700||nodeMode!==0o700||nativeIdentity.sha256!==native.sha256||nodeIdentity.sha256!==node.sha256)throw fail("probe-mutation");
  return {actualX64NodeExecuted:true,npmVersionExecuted:true,npxVersionExecuted:true,earlyNativeRefusals:refusals,syntheticProfileUnchanged:true,actualNativeMacWebViewLaunched:false,appOwnedMacServerLaunched:false,packageInstallPerformed:false};
}
export async function macosIntelPreassembly(){
  if(process.platform!=="darwin"||process.arch!=="x64"||process.env.GITHUB_ACTIONS!=="true"||!process.env.RUNNER_TEMP)throw fail("runner-required");
  const runnerArch=process.env.RUNNER_ARCH;
  const sdk=tool("/usr/bin/arch",macNativeSdkArgs(runnerArch,"--show-sdk-version"),{phase:"sdk-version",timeout:120000}),
    sdkRoot=tool("/usr/bin/arch",macNativeSdkArgs(runnerArch,"--show-sdk-path"),{phase:"sdk-root",timeout:120000});
  const translated=tool("/usr/bin/arch",["-x86_64","/usr/sbin/sysctl","-in","sysctl.proc_translated"],{phase:"rosetta",timeout:120000});
  const runner={...macExecutionEvidence({platform:process.platform,architecture:process.arch,node:process.versions.node,sdk,translated}),sdkQueryRunnerArchitecture:runnerArch};
  const before=createIndependentInventory(),source=before.source,run=candidateRun();
  if(before.sourceStatus!=="recorded"||source.status!=="clean")throw fail("source");
  const temp=await realpath(process.env.RUNNER_TEMP),root=await mkdtemp(join(temp,"pixh-macos-intel-preassembly-"));
  try{
    const configBytes=await readFile(join(project,configPath)),config=JSON.parse(configBytes),template=await readFile(join(project,templatePath));
    if(plist("template",template).toString()!=="TEMPLATE_ADMITTED"||before.inputs.find(row=>row.path===templatePath)?.sha256!==digest(template))throw fail("helper-template");
    const compiled=await compile({target:join(root,"target"),config,sdkRoot});
    const compilerOutput=await stageCompilerOutput({root,targetTriple,binary:compiled.binary});
    console.log(JSON.stringify({phase:"macos-compiler-output-staged",...compilerOutput.receipt}));
    const native=await machProof(compilerOutput.destination),nodePath=await realpath(process.execPath),node=await machProof(nodePath);
    if(!native.sdk.startsWith("26."))throw fail("native-sdk");
    const npmRoot=resolve(dirname(nodePath),"../lib/node_modules/npm");await ordinary(npmRoot,false);
    const distributionRootNpmrc=await lstat(join(npmRoot,".npmrc")).then(()=>"excluded-without-read",e=>{if(e.code==="ENOENT")return "absent";throw e;});
    const npmInventory=await inventory(npmRoot,true),npmMeta=JSON.parse(await readFile(join(npmRoot,"package.json")));
    if(npmMeta.name!=="npm"||!/^\d+\.\d+\.\d+$/.test(npmMeta.version)||!["bin/npm-cli.js","bin/npx-cli.js"].every(path=>npmInventory.some(row=>row.path===path)))throw fail("npm-identity");
    const packageRoot=join(root,"package"),extracted=join(root,"extracted"),archive=join(root,"pixh-macos-intel-development-preassembly.app.tar.gz");
    await mkdir(packageRoot,{mode:0o700});
    await copyRow(compilerOutput.destination,packageRoot,binaryRel,{bytes:native.bytes,sha256:native.sha256,mode:native.mode},0o700);
    await copyRow(nodePath,packageRoot,nodeRel,{bytes:node.bytes,sha256:node.sha256,mode:node.mode},0o700);
    for(let i=0;i<npmInventory.length;i+=16)await Promise.all(npmInventory.slice(i,i+16).map(row=>copyRow(join(npmRoot,row.path),packageRoot,npmPrefix+row.path,{bytes:row.bytes,sha256:row.sha256,mode:row.mode},0o600)));
    const parentInfo=plist("project",JSON.stringify(privateMacParentPlist)),helperInfo=plist("project",JSON.stringify(privateMacHelperPlist));
    await writeFile(join(packageRoot,appName,"Contents/Info.plist"),parentInfo,{flag:"wx",mode:0o600});
    await writeFile(join(packageRoot,helper+"Info.plist"),helperInfo,{flag:"wx",mode:0o600});
    const notices=new Map();let noticeBytes=0;
    const capture=(hash,bytes)=>{if(digest(bytes)!==hash)throw fail("notice-byte");if(notices.has(hash))return;noticeBytes+=bytes.length;if(notices.size>=10000||noticeBytes>64*1024*1024)throw fail("notice-bound");notices.set(hash,bytes);};
    const runtimeAudit=auditBundledRuntime({executable:nodePath,capture});
    if(runtimeAudit.npm.layout!=="runtime-prefix/lib/node_modules/npm"||runtimeAudit.npm.packages[0]?.version!==npmMeta.version||runtimeAudit.npm.omitted.length)throw fail("npm-audit");
    const byNpm=new Map(npmInventory.map(row=>[row.path,row]));
    for(const pkg of runtimeAudit.npm.packages){const sub=pkg.packagePath==="."?"":pkg.packagePath+"/";if(!byNpm.has(sub+"package.json"))throw fail("npm-audit-package");
      for(const item of pkg.notices)if(item.sha256&&(byNpm.get(sub+item.path)?.sha256!==item.sha256||byNpm.get(sub+item.path)?.bytes!==item.bytes))throw fail("npm-notice");}
    for(const path of noticeFiles){const data=await readFile(join(project,path)),row=before.inputs.find(x=>x.path===path);if(row?.sha256!==digest(data)||row.bytes!==data.length)throw fail("source-notice");capture(row.sha256,data);}
    const noticeRows=[...notices].sort(([a],[b])=>cmp(a,b));if(!noticeRows.length)throw fail("notice-bound");
    await mkdir(join(packageRoot,res+"notices/texts"),{recursive:true,mode:0o700});
    for(const [hash,data] of noticeRows)await writeFile(join(packageRoot,res+"notices/texts/"+hash+".txt"),data,{flag:"wx",mode:0o600});
    const noticeManifest={schemaVersion:1,scope:"original-source-and-bundled-runtime-notices-not-legal-completeness",source,run,files:noticeRows.map(([hash,data])=>({path:"texts/"+hash+".txt",bytes:data.length,sha256:hash})),releaseStatus:"blocked",licenseStatus:"unverified"};
    await writeFile(join(packageRoot,res+"notices/manifest.json"),JSON.stringify(noticeManifest)+"\n",{flag:"wx",mode:0o600});
    await writeFile(join(packageRoot,res+"development-config.json"),configBytes,{flag:"wx",mode:0o600});
    const payload=await inventory(packageRoot),layout=verifyWindowsPortableRows(payload);
    const manifest={schemaVersion:1,scope:"actual-macos-intel-private-app-preassembly-not-installer",source,run,runner,identifier:independentIdentifier,native,graph:compiled.graph,compilerOutput:compilerOutput.receipt,
      configSha256:digest(configBytes),capabilities:nonprobeCapabilities,node,npmVersion:npmMeta.version,
      npmTree:{files:npmInventory.length,bytes:npmInventory.reduce((n,r)=>n+r.bytes,0),inventorySha256:digest(JSON.stringify(npmInventory)),distributionRootNpmrc},
      parentPlistSha256:digest(parentInfo),helperPlistSha256:digest(helperInfo),helperTemplateSha256:digest(template),noticeFiles:noticeRows.length,runtimeAuditSha256:digest(JSON.stringify(runtimeAudit)),payload,layout,
      fullNextSdkMacPayload:false,appOwnedMacLauncherSupported:false,systemInstallerVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
    await writeFile(join(packageRoot,res+"private-preassembly-manifest.json"),JSON.stringify(manifest)+"\n",{flag:"wx",mode:0o600});
    const scan=await scanPayload(packageRoot,{readdir:async(dir,options)=>(await readdir(dir,options)).filter(e=>!(dir===resolve(packageRoot,res)&&["notices","development-config.json","private-preassembly-manifest.json"].includes(e.name)))});
    if(scan.findings.length||scan.files!==npmInventory.length+4)throw fail("runtime-scan");
    const files=await inventory(packageRoot),rows=macTarInventory(files),inventoryPath=join(root,"tar-inventory.json");
    await writeFile(inventoryPath,JSON.stringify(rows),{flag:"wx",mode:0o600});
    tool("/usr/bin/tar",["-czf",archive,"-C",packageRoot,appName],{cwd:root,env:{...osEnv(),COPYFILE_DISABLE:"1"},timeout:180000,phase:"tar-build"});
    await chmod(archive,0o600);const archiveProof=await fileProof(archive);
    extractPrivateMacTar({archive,inventoryPath,extracted,cwd:root});
    if(!equal(await inventory(extracted),files)||!equal(await inventory(packageRoot),files))throw fail("archive-readback");
    for(const [path,wanted] of [[appName+"/Contents/Info.plist",privateMacParentPlist],[helper+"Info.plist",privateMacHelperPlist]]){
      if(!equal(JSON.parse(plist("read",await readFile(join(extracted,path))).toString()),wanted))throw fail("plist-readback");
      tool("/usr/bin/plutil",["-lint",join(extracted,path)],{phase:"plist-lint"});
    }
    const execution=await offlineAndRefuse({root,packageRoot:extracted,native,node,npmVersion:npmMeta.version});
    execution.nativeCustody=await verifyPortableNodeCustody({root,nodePath:join(extracted,nodeRel),nodeProof:node,
      sourceProof:before.inputs.find(row=>row.path===custodyFixturePath),compilerEnvironment:{...osEnv(),SDKROOT:sdkRoot,MACOSX_DEPLOYMENT_TARGET:"11.0"},nodeVersion});
    if(!equal(await inventory(extracted),files)||!equal(await inventory(packageRoot),files)||!equal(await fileProof(archive),archiveProof)||
      !equal(await machProof(compilerOutput.destination),native)||!equal(await machProof(nodePath),node)||!equal(await inventory(npmRoot,true),npmInventory))throw fail("probe-mutation");
    await compilerOutput.verify();
    const after=createIndependentInventory();if(!equal(after.source,before.source)||!equal(after.inputs,before.inputs))throw fail("source-mutation");
    const receipt={...manifest,archive:archiveProof,archiveInventorySha256:digest(JSON.stringify(rows)),execution,actualIntelMachOCompiled:true,actualPrivateAppTarBuilt:true,
      actualPrivateAppExtracted:true,exactExtractedBytesVerified:true,actualHelperPlistVerified:true,privateScratchRemoved:true,systemInstallationPerformed:false,signedVerified:false,notarizedVerified:false,nativeV2Supported:false};
    await rm(root,{recursive:true,force:false,maxRetries:10,retryDelay:150});
    await writeFile(join(temp,"independent-macos-intel-preassembly.json"),JSON.stringify(receipt,null,2)+"\n",{flag:"wx",mode:0o600});
    console.log(JSON.stringify({status:"actual-macos-intel-private-preassembly",source,run,runner,nativeSha256:native.sha256,npmVersion:npmMeta.version,archive:archiveProof,execution,releaseStatus:"blocked"}));
  }finally{await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:150});}
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{if(process.argv.length!==2)throw fail("arguments");await macosIntelPreassembly();}
  catch(error){console.error(JSON.stringify({status:"macos-intel-preassembly-failed",code:/^(?:macos-intel-preassembly|compiler-output|portable-node-custody)-[a-z-]+$/.test(error?.message)?error.message:"macos-intel-preassembly-unreadable",releaseStatus:"blocked"}));process.exitCode=1;}
}
