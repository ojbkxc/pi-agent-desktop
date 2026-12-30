/** Actual, private PIXH resource layout rehearsal over already admitted
 * same-run Linux development artifacts. Never build/sign/execute
 * the staged files directly, write a public Tauri config or claim other OS bytes. */
import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {chmod,copyFile,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rm,statfs,writeFile} from "node:fs/promises";
import {basename,dirname,join} from "node:path";
import {tmpdir} from "node:os";
import {spawnSync} from "node:child_process";
import {isDeepStrictEqual as equal} from "node:util";
import {pixhPlatformResources,pixhResourceLayoutSha256} from "./pixh-resource-layout.mjs";
import {sameCandidateRun} from "./independent-evidence-run.mjs";
import {admitNpmRuntimeSource} from "./independent-npm-runtime.mjs";
import {scanPayload} from "./packaged-payload.mjs";
const sha=/^[a-f0-9]{64}$/;
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const cmp=(a,b)=>a<b?-1:a>b?1:0;
const maxFile=512*1024*1024,maxTotal=1536*1024*1024,maxFiles=60000;
const deny=/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i;
const safe=path=>typeof path==="string"&&path.length<=4096&&path.split("/").every(part=>part&&part!=="."&&part!==".."&&!/[\\\p{Cc}]/u.test(part)&&!deny.test(part));
const fail=code=>new Error("development-assembly-pixh-stage-"+code);
const prefix="linux-x64/resources/pixh-candidate/";
const npmPrefix="resources/node/node_modules/npm/";
const helperPath="macos-metadata-only/resources/pixh-candidate/PIXH Server.app/Contents/Info.plist";
const componentEvidencePath="rehearsal-evidence/compatible-component-versions.json";
const inventoryPath="rehearsal-evidence/stage-inventory.json";
const helperTemplatePath="desktop/server-helper-Info.plist";
const componentTemplatePath="src-tauri/resources/component-versions.json";
const uid=()=>process.getuid();
const liveRuntimeStages=new WeakMap();
// An issued, still-live stage handle is required; an object that merely
// resembles a validated receipt cannot redirect the materializer.
export function admitPixhRuntimeSource(handle,expected){
  const issued=liveRuntimeStages.get(handle);
  if(!issued||!(expected instanceof Map)||expected.size!==handle.binding.runtimeFiles||
    [...expected].some(([path,row])=>!equal(row,issued.rows.get(path))))throw fail("runtime-consumer-custody");
  if([...issued.rows].some(([path,row])=>!expected.has(path)&&(!(path.startsWith("resources/notices/")||path.startsWith(npmPrefix))||row.mode!==0o600)))throw fail("runtime-consumer-notice-scope");
  return {paths:new Map(issued.paths),rows:new Map(issued.rows),binding:handle.binding,verifyStage:issued.verifyStage};
}
function sameBytes(a,b){return a&&b&&a.bytes===b.bytes&&sha.test(a.sha256)&&a.sha256===b.sha256;}
async function ordinaryDirectory(path){
  const meta=await lstat(path);
  if(await realpath(path)!==path||!meta.isDirectory()||meta.uid!==uid()||(meta.mode&0o777)!==0o700)throw fail("private-directory");
  return meta;
}
async function proof(path,max=maxFile){
  if(await realpath(path)!==path)throw fail("redirected-source");
  const named=await lstat(path);
  if(!named.isFile()||named.nlink!==1||named.uid!==uid()||(named.mode&0o7022)!==0||named.size>max)throw fail("ordinary-file");
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const opened=await handle.stat();
    if(opened.dev!==named.dev||opened.ino!==named.ino||opened.size!==named.size||opened.mode!==named.mode||opened.nlink!==1)throw fail("file-replaced");
    let bytes=0;const h=createHash("sha256"),buffer=Buffer.allocUnsafe(64*1024);
    while(true){const {bytesRead}=await handle.read(buffer,0,buffer.length,null);if(bytesRead===0)break;bytes+=bytesRead;if(bytes>max)throw fail("file-bound");h.update(buffer.subarray(0,bytesRead));}
    const last=await lstat(path);
    if(bytes!==named.size||last.dev!==named.dev||last.ino!==named.ino||last.size!==named.size||last.mode!==named.mode||last.nlink!==1||last.uid!==uid())throw fail("file-changed");
    return {bytes,sha256:h.digest("hex"),mode:named.mode&0o777,device:named.dev,inode:named.ino};
  }finally{await handle.close();}
}
const rowProof=p=>({bytes:p.bytes,sha256:p.sha256,mode:p.mode});
async function mkdirPrivate(root,dir){
  if(dir!==root&&!dir.startsWith(root+"/"))throw fail("directory-scope");
  await mkdir(dir,{recursive:true,mode:0o700});
  for(let current=dir;current!==root;current=dirname(current))await ordinaryDirectory(current);
}
async function walkPrivate(root,rel=""){
  const dir=rel?join(root,rel):root;
  await ordinaryDirectory(dir);
  const paths=[];
  for(const entry of (await readdir(dir,{withFileTypes:true})).sort((a,b)=>cmp(a.name,b.name))){
    const path=rel?rel+"/"+entry.name:entry.name;
    if(!safe(path)||path.split("/").length>128||entry.isSymbolicLink())throw fail("stage-path");
    if(entry.isDirectory())paths.push(...await walkPrivate(root,path));
    else if(entry.isFile())paths.push(path);
    else throw fail("stage-special-file");
    if(paths.length>maxFiles)throw fail("stage-file-bound");
  }
  return paths.sort(cmp);
}
export function mappedResourcePath(destination,resources){
  if(!safe(destination))throw fail("destination-path");
  const matches=Object.entries(resources).filter(([source,target])=>source.endsWith("/")&&target.endsWith("/")&&destination.startsWith(target));
  if(matches.length!==1)throw fail("destination-map");
  const [source,target]=matches[0],mapped=source+destination.slice(target.length);
  if(!safe(mapped)||!mapped.startsWith("resources/pixh-candidate/"))throw fail("source-map");
  return "linux-x64/"+mapped;
}
async function copyRow({root,from,origin,stagePath,destinationPath,expected,category,max=maxFile}){
  if(!safe(origin)||!safe(stagePath)||!safe(destinationPath))throw fail("row-path");
  const before=await proof(from,max);
  if(!sameBytes(before,expected)||(expected.mode!==undefined&&before.mode!==expected.mode))throw fail("source-row");
  const target=join(root,stagePath);
  await mkdirPrivate(root,dirname(target));
  await copyFile(from,target,constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
  await chmod(target,0o600);
  const after=await proof(target,max),sourceAfter=await proof(from,max);
  if(!sameBytes(after,before)||after.mode!==0o600||!equal(sourceAfter,before)||(after.device===before.device&&after.inode===before.inode))throw fail("copy-proof");
  return {category,sourcePath:origin,stagePath,destinationPath,bytes:after.bytes,sha256:after.sha256,sourceMode:before.mode,stagedMode:after.mode};
}
async function writeVerified(root,path,bytes){
  if(!safe(path)||bytes.length>8*1024*1024)throw fail("generated-metadata-bound");
  const target=join(root,path);
  await mkdirPrivate(root,dirname(target));await writeFile(target,bytes,{mode:0o600,flag:"wx"});
  const p=await proof(target,8*1024*1024);
  if(p.mode!==0o600||p.bytes!==bytes.length||p.sha256!==digest(bytes))throw fail("metadata-byte-proof");
  return rowProof(p);
}
async function attributionRows({directory,verifiedAttribution,source,run}){
  if(verifiedAttribution?.artifactStatus!=="verified-source-candidate"||verifiedAttribution.licenseStatus!=="unverified"||
    verifiedAttribution.releaseStatus!=="blocked"||!equal(verifiedAttribution.source,source)||await realpath(directory)!==directory)throw fail("attribution-proof");
  if(!equal((await readdir(directory)).sort(),["manifest.json","texts"]))throw fail("attribution-layout");
  const manifest=join(directory,"manifest.json"),mp=await proof(manifest,8*1024*1024),bytes=await readFile(manifest);
  if(mp.sha256!==verifiedAttribution.manifestSha256||mp.bytes!==bytes.length||mp.sha256!==digest(bytes))throw fail("attribution-manifest");
  const original=JSON.parse(bytes);
  if(original.schemaVersion!==1||original.scope!=="candidate-original-attribution-texts-not-built-payload"||
    original.licenseStatus!=="unverified"||original.releaseStatus!=="blocked"||!equal(original.sourceAudit?.source,source)||
    !sameCandidateRun(original.candidateRun,run)||!Array.isArray(original.files)||original.files.length!==verifiedAttribution.textFiles||
    original.files.length>10000||original.files.reduce((n,r)=>n+r.bytes,0)!==verifiedAttribution.totalBytes||
    verifiedAttribution.totalBytes>64*1024*1024)throw fail("attribution-binding");
  const names=new Set();
  for(const r of original.files){
    if(!sha.test(r.sha256)||r.path!==`texts/${r.sha256}.txt`||!Number.isSafeInteger(r.bytes)||r.bytes<1||r.bytes>8*1024*1024||names.has(r.path))throw fail("attribution-text-row");
    names.add(r.path);
  }
  const textRoot=join(directory,"texts");
  if(await realpath(textRoot)!==textRoot||!equal((await readdir(textRoot)).sort(),[...names].map(path=>basename(path)).sort()))throw fail("attribution-file-set");
  return {manifest:rowProof(mp),files:original.files};
}
// Python's standard-library plist parser independently parses both the exact
// committed template and its metadata-only PIXH projection. Isolated mode
// excludes user site packages; no shell, model, network or system installer.
const plistProgram=`
import sys, plistlib
raw=sys.stdin.buffer.read(65537)
if len(raw)>65536: sys.exit(2)
data=plistlib.loads(raw)
want={"CFBundleDevelopmentRegion":"English","CFBundleDisplayName":"Pi Agent","CFBundleExecutable":"node","CFBundleIdentifier":"com.abcwyc.pi-agent","CFBundleInfoDictionaryVersion":"6.0","CFBundleName":"Pi Agent Server","CFBundlePackageType":"APPL","CFBundleShortVersionString":"0.1.0","CFBundleVersion":"0.1.0","LSBackgroundOnly":True,"LSMinimumSystemVersion":"11.0"}
project=dict(want)
project.update({"CFBundleDisplayName":"PIXH","CFBundleIdentifier":"com.ojbkxc.pixh","CFBundleName":"PIXH Server","CFBundleShortVersionString":"0.0.0","CFBundleVersion":"0.0.0"})
if sys.argv[1]=="project":
    if data!=want: sys.exit(3)
    sys.stdout.buffer.write(plistlib.dumps(project,fmt=plistlib.FMT_XML,sort_keys=True))
elif sys.argv[1]=="verify":
    if data!=project: sys.exit(4)
    sys.stdout.write("PIXH_HELPER_METADATA_VERIFIED")
else: sys.exit(2)
`;
function plist(operation,bytes){
  const result=spawnSync("python3",["-I","-S","-c",plistProgram,operation],{input:bytes,encoding:"buffer",env:{PATH:process.env.PATH,LANG:"C"},timeout:10000,maxBuffer:65536});
  if(result.status!==0||result.signal!==null||result.error||!Buffer.isBuffer(result.stdout))throw fail("helper-plist");
  return result.stdout;
}
export function projectPixhHelperMetadata(template){
  if(!Buffer.isBuffer(template)||template.length<1||template.length>65536)throw fail("helper-template-bound");
  const bytes=plist("project",template);
  if(plist("verify",bytes).toString("utf8")!=="PIXH_HELPER_METADATA_VERIFIED")throw fail("helper-roundtrip");
  return bytes;
}

/** Called only by the issued development overlay owner, after the old
 * development workbench rehearsal passed. Source artifact paths are fixed
 * supplied verified handles; the scratch destination is never supplied. */
export async function rehearsePixhResourceStage({execution,expected,overlaySha256,source,run,attributionDirectory,verifiedAttribution,readCommitted,verifySource,consumeRuntime,npmSourceHandle}){
  if(process.platform!=="linux"||process.arch!=="x64"||!sha.test(overlaySha256)||typeof process.getuid!=="function"||
    source?.status!=="clean"||!sameCandidateRun(run,run)||!(expected instanceof Map))throw fail("scope");
  const temp=await realpath(tmpdir()),parent=dirname(execution);
  if(dirname(parent)!==temp||!basename(parent).startsWith("independent-standalone-byte-readback-")||
    basename(execution)!=="disposable-runtime"||await realpath(execution)!==execution)throw fail("source-scope");
  const resources=pixhPlatformResources("linux");
  const attribution=await attributionRows({directory:attributionDirectory,verifiedAttribution,source,run});
  const componentBytes=readCommitted(componentTemplatePath),helperTemplate=readCommitted(helperTemplatePath);
  if(!Buffer.isBuffer(componentBytes)||componentBytes.length<1||componentBytes.length>65536)throw fail("component-evidence");
  const component=JSON.parse(componentBytes);
  if(component.schemaVersion!==1||!Array.isArray(component.components)||!component.components.some(c=>c.id==="pi-agent-desktop"&&c.repository==="ojbkxc/pi-agent-desktop"&&c.version===component.appVersion)||
    !component.components.some(c=>c.id==="pi")||!component.components.some(c=>c.id==="pi-web"))throw fail("component-evidence");
  const helper=projectPixhHelperMetadata(helperTemplate);
  const runtimeRows=[...expected].sort(([a],[b])=>cmp(a,b));
  if(runtimeRows.length<2||runtimeRows.length>maxFiles||!expected.has("resources/server/server.js")||!expected.has("resources/node/node")||
    runtimeRows.some(([path,row])=>!(path.startsWith("resources/server/")||path==="resources/node/node")||!safe(path)||!sha.test(row.sha256)||!Number.isSafeInteger(row.bytes)||row.bytes<0||row.bytes>maxFile||!Number.isSafeInteger(row.mode)))throw fail("runtime-inventory");
  const npm=npmSourceHandle?admitNpmRuntimeSource(npmSourceHandle):null;
  if(npm)await npm.verifyArtifact();
  const npmFiles=npm?.binding.files??0,npmBytes=npm?.binding.bytes??0;
  const runtimeBytes=runtimeRows.reduce((n,[,r])=>n+r.bytes,0);
  const total=runtimeBytes+npmBytes+attribution.manifest.bytes+verifiedAttribution.totalBytes+helper.length+componentBytes.length;
  const fs=await statfs(temp);
  if(runtimeBytes+npmBytes>maxTotal||total>maxTotal+64*1024*1024||Number(fs.bsize)*Number(fs.bavail)<total+128*1024*1024)throw fail("disk-bound");
  await verifySource();
  const root=await mkdtemp(join(temp,"pixh-resource-stage-rehearsal-"));
  const identity=await ordinaryDirectory(root);
  try{
    const inventory=[];
    const plan=runtimeRows.map(([path,row])=>({from:join(execution,path),origin:path,destinationPath:path,
      stagePath:mappedResourcePath(path,resources),expected:row,category:"verified-runtime"}));
    if(npm)for(const row of npm.rows){
      const path=npmPrefix+row.path;
      plan.push({from:join(npm.directory,row.path),origin:path,destinationPath:path,
        stagePath:mappedResourcePath(path,resources),expected:row,category:"verified-npm-runtime",max:16*1024*1024});
    }
    plan.push({from:join(attributionDirectory,"manifest.json"),origin:"attribution/manifest.json",destinationPath:"resources/notices/source-attribution-manifest.json",
      stagePath:mappedResourcePath("resources/notices/source-attribution-manifest.json",resources),expected:attribution.manifest,category:"verified-attribution",max:8*1024*1024});
    for(const row of attribution.files)plan.push({from:join(attributionDirectory,row.path),origin:"attribution/"+row.path,destinationPath:"resources/notices/"+row.path,
      stagePath:mappedResourcePath("resources/notices/"+row.path,resources),expected:row,category:"verified-attribution",max:8*1024*1024});
    if(new Set(plan.map(r=>r.stagePath)).size!==plan.length||new Set(plan.map(r=>r.destinationPath)).size!==plan.length||plan.length>maxFiles)throw fail("mapped-collision");
    for(let i=0;i<plan.length;i+=12)inventory.push(...await Promise.all(plan.slice(i,i+12).map(row=>copyRow({root,...row}))));
    inventory.sort((a,b)=>cmp(a.stagePath,b.stagePath));
    const metadataComponent=await writeVerified(root,componentEvidencePath,componentBytes);
    const metadataHelper=await writeVerified(root,helperPath,helper);
    if(plist("verify",await readFile(join(root,helperPath))).toString("utf8")!=="PIXH_HELPER_METADATA_VERIFIED")throw fail("helper-readback");
    const inventoryBytes=Buffer.from(JSON.stringify(inventory)+"\n");
    if(inventoryBytes.length>32*1024*1024)throw fail("inventory-bound");
    // Inventory is a private evidence file, not staged as a public resource.
    await mkdirPrivate(root,dirname(join(root,inventoryPath)));
    await writeFile(join(root,inventoryPath),inventoryBytes,{mode:0o600,flag:"wx"});
    const inventoryProof=await proof(join(root,inventoryPath),32*1024*1024);
    if(inventoryProof.bytes!==inventoryBytes.length||inventoryProof.sha256!==digest(inventoryBytes))throw fail("inventory-proof");
    const verifyStage=async()=>{
      const paths=await walkPrivate(root);
      if(!equal(paths,[...inventory.map(r=>r.stagePath),componentEvidencePath,helperPath,inventoryPath].sort(cmp)))throw fail("stage-file-set");
      for(let i=0;i<inventory.length;i+=16)await Promise.all(inventory.slice(i,i+16).map(async row=>{
        const staged=await proof(join(root,row.stagePath));
        if(!sameBytes(staged,row)||staged.mode!==row.stagedMode)throw fail("stage-readback");
      }));
      if(!equal(metadataComponent,rowProof(await proof(join(root,componentEvidencePath),65536)))||
        !equal(metadataHelper,rowProof(await proof(join(root,helperPath),65536)))||
        !equal(inventoryProof,await proof(join(root,inventoryPath),32*1024*1024)))throw fail("metadata-mutation");
    };
    await verifyStage();
    const scan=await scanPayload(join(root,prefix),{
      // The existing exact original attribution text artifact is independently
      // verified; it is not claimed to be the complete public payload scan.
      readdir:async(dir,options)=>(await readdir(dir,options)).filter(e=>!(dir===join(root,prefix)&&e.name==="notices")),
    });
    if(scan.findings.length||scan.files!==runtimeRows.length+npmFiles)throw fail("runtime-scan");
    // Only exact physical stage rows may enter the private materializer.
    // Runtime files recover admitted original modes in separate copies;
    // original attribution manifest/texts remain non-executable 0600.
    // Compatible component and macOS helper evidence are never installed.
    if(consumeRuntime!==undefined){
      const paths=new Map(inventory.map(row=>[row.destinationPath,join(root,row.stagePath)]));
      const rows=new Map(inventory.map(row=>[row.destinationPath,{bytes:row.bytes,sha256:row.sha256,mode:row.category==="verified-runtime"?row.sourceMode:0o600}]));
      const binding=Object.freeze({scope:npm?"physical-pixh-linux-stage-with-npm-and-notices":"physical-pixh-linux-stage-with-notices",resourceInventorySha256:inventoryProof.sha256,
        linuxLayoutSha256:pixhResourceLayoutSha256("linux"),runtimeFiles:runtimeRows.length,runtimeBytes,npmFiles,npmBytes,npmArtifactManifestSha256:npm?.binding.manifestSha256??null,npmInventorySha256:npm?.binding.inventorySha256??null,
        noticeFiles:attribution.files.length+1,noticeBytes:attribution.manifest.bytes+verifiedAttribution.totalBytes,
        attributionManifestSha256:attribution.manifest.sha256,stagedMode:0o600,noticesInstalled:true,publicIdentityActivated:false});
      const handle=Object.freeze({paths:new Map(paths),binding,verifyStage});
      liveRuntimeStages.set(handle,{paths,rows,verifyStage});
      try{await consumeRuntime(handle);}finally{liveRuntimeStages.delete(handle);}
      await verifyStage();
    }
    await verifySource();
    if(npm)await npm.verifyArtifact();
    if(!equal(attribution,await attributionRows({directory:attributionDirectory,verifiedAttribution,source,run})))throw fail("attribution-mutation");
    if(!equal(metadataComponent,rowProof(await proof(join(root,componentEvidencePath),65536)))||
      !equal(metadataHelper,rowProof(await proof(join(root,helperPath),65536))))throw fail("metadata-mutation");
    return {schemaVersion:1,status:"verified-actual-pixh-private-resource-stage",scope:"linux-x64-resources-and-macos-plist-only-not-installer",
      source,readbackRun:run,overlayLayoutSha256:overlaySha256,linuxLayoutSha256:pixhResourceLayoutSha256("linux"),macLayoutSha256:pixhResourceLayoutSha256("macos"),
      resourceInventorySha256:inventoryProof.sha256,resourceInventoryBytes:inventoryProof.bytes,inventory,resourceFiles:inventory.length,resourceBytes:inventory.reduce((n,r)=>n+r.bytes,0),
      runtimeFiles:runtimeRows.length,runtimeBytes,npmFiles,npmBytes,npmArtifactManifestSha256:npm?.binding.manifestSha256??null,npmInventorySha256:npm?.binding.inventorySha256??null,actualNodeSha256:expected.get("resources/node/node").sha256,
      attributionManifestSha256:attribution.manifest.sha256,attributionManifestBytes:attribution.manifest.bytes,
      attributionTextFiles:verifiedAttribution.textFiles,attributionTextBytes:verifiedAttribution.totalBytes,
      compatibleComponentEvidence:{path:componentEvidencePath,...metadataComponent,sourcePath:componentTemplatePath,sourceSha256:digest(componentBytes),publicComponentManifestProduced:false},
      macHelperMetadata:{path:helperPath,...metadataHelper,templatePath:helperTemplatePath,templateSha256:digest(helperTemplate),identifier:"com.ojbkxc.pixh",bundleName:"PIXH Server",
        executableField:"node",versionPlaceholder:"0.0.0",actualPlistParsed:true,executablePresent:false,npmPresent:false},
      stagedNonExecutable:true,ownershipVerified:true,privateDirectoryModesVerified:true,noAliasedFiles:true,exactStageReadbackVerified:true,runtimeResourceScanVerified:true,
      immutableSourceUnchanged:true,attributionArtifactUnchanged:true,temporaryStageRemoved:true,nativePublicBinaryPresent:false,npmRuntimeStaged:!!npm,
      publicVersionSelected:false,windowsPayloadStaged:false,macosPayloadStaged:false,publicPayloadVerified:false,installerVerified:false,signedVerified:false,updateFeedConfigured:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  }finally{
    // Only the exact owned scratch inode may be cleaned.
    const after=await ordinaryDirectory(root);
    if(after.ino!==identity.ino||after.dev!==identity.dev)throw fail("cleanup-ownership");
    await rm(root,{recursive:true,force:false,maxRetries:10,retryDelay:100});
  }
}

// Independent receipt relationship gate: rebuild mapping and inventory digest
// from same-run verified artifact facts, not a producer success boolean.
export function verifyPixhStageReceipt({stage,source,run,overlay,nativeProbe,verifiedNode,attribution,verifiedAttribution,runtime,trace,readCommitted,verifiedNpmRuntime=null}){
  try{
    const npmFiles=verifiedNpmRuntime?.files??0,npmBytes=verifiedNpmRuntime?.bytes??0;
    if(stage?.schemaVersion!==1||stage.status!=="verified-actual-pixh-private-resource-stage"||
      stage.scope!=="linux-x64-resources-and-macos-plist-only-not-installer"||!equal(stage.source,source)||!equal(stage.readbackRun,run)||
      stage.overlayLayoutSha256!==overlay.overlayLayoutSha256||stage.linuxLayoutSha256!==pixhResourceLayoutSha256("linux")||stage.macLayoutSha256!==pixhResourceLayoutSha256("macos")||
      !Array.isArray(stage.inventory)||stage.inventory.length!==stage.resourceFiles||stage.resourceFiles>maxFiles||stage.runtimeFiles!==overlay.files-1||
      stage.runtimeBytes!==overlay.bytes-nativeProbe.binary.bytes||stage.actualNodeSha256!==verifiedNode.binary.sha256||
      stage.attributionManifestSha256!==verifiedAttribution.manifestSha256||!Number.isSafeInteger(stage.attributionManifestBytes)||stage.attributionManifestBytes<1||stage.attributionManifestBytes>8*1024*1024||
      stage.attributionTextFiles!==verifiedAttribution.textFiles||stage.attributionTextBytes!==verifiedAttribution.totalBytes||
      stage.npmFiles!==npmFiles||stage.npmBytes!==npmBytes||stage.npmArtifactManifestSha256!==(verifiedNpmRuntime?.manifestSha256??null)||stage.npmInventorySha256!==(verifiedNpmRuntime?.inventorySha256??null)||stage.npmRuntimeStaged!==!!verifiedNpmRuntime||
      stage.resourceFiles!==stage.runtimeFiles+npmFiles+stage.attributionTextFiles+1||
      stage.resourceBytes!==stage.runtimeBytes+npmBytes+stage.attributionTextBytes+stage.attributionManifestBytes||
      !["stagedNonExecutable","ownershipVerified","privateDirectoryModesVerified","noAliasedFiles","exactStageReadbackVerified","runtimeResourceScanVerified","immutableSourceUnchanged","attributionArtifactUnchanged","temporaryStageRemoved"].every(k=>stage[k]===true)||
      !["nativePublicBinaryPresent","publicVersionSelected","windowsPayloadStaged","macosPayloadStaged","publicPayloadVerified","installerVerified","signedVerified","updateFeedConfigured"].every(k=>stage[k]===false)||
      stage.releaseStatus!=="blocked"||stage.licenseStatus!=="unverified")return false;
    const inventoryBytes=Buffer.from(JSON.stringify(stage.inventory)+"\n");
    if(inventoryBytes.length>32*1024*1024||stage.resourceInventoryBytes!==inventoryBytes.length||stage.resourceInventorySha256!==digest(inventoryBytes))return false;
    const linux=pixhPlatformResources("linux"),byDestination=new Map(),runtimeDestinations=new Map(),npmDestinations=new Map(),attributionDestinations=new Map();
    let previous="",runtimeBytes=0,npmTotal=0,attributionBytes=0;
    for(const row of stage.inventory){
      if(!row||!equal(Object.keys(row).sort(),["category","sourcePath","stagePath","destinationPath","bytes","sha256","sourceMode","stagedMode"].sort())||
        !safe(row.sourcePath)||!safe(row.destinationPath)||row.stagePath!==mappedResourcePath(row.destinationPath,linux)||
        row.stagePath<=previous||byDestination.has(row.destinationPath)||!sha.test(row.sha256)||!Number.isSafeInteger(row.bytes)||row.bytes<0||row.bytes>maxFile||
        !Number.isSafeInteger(row.sourceMode)||row.sourceMode<0||row.sourceMode>0o777||(row.sourceMode&0o7022)!==0||row.stagedMode!==0o600)return false;
      previous=row.stagePath;byDestination.set(row.destinationPath,row);
      if(row.category==="verified-runtime"){
        if(row.sourcePath!==row.destinationPath||!(row.destinationPath.startsWith("resources/server/")||row.destinationPath==="resources/node/node"))return false;
        runtimeDestinations.set(row.destinationPath,row);runtimeBytes+=row.bytes;
      }else if(row.category==="verified-npm-runtime"){
        if(row.sourcePath!==row.destinationPath||!row.destinationPath.startsWith(npmPrefix))return false;
        npmDestinations.set(row.destinationPath.slice(npmPrefix.length),row);npmTotal+=row.bytes;
      }else if(row.category==="verified-attribution"){
        if(!row.sourcePath.startsWith("attribution/")||!row.destinationPath.startsWith("resources/notices/"))return false;
        attributionDestinations.set(row.destinationPath,row);attributionBytes+=row.bytes;
      }else return false;
    }
    if(runtimeDestinations.size!==stage.runtimeFiles||runtimeBytes!==stage.runtimeBytes||attributionDestinations.size!==stage.attributionTextFiles+1||
      attributionBytes!==stage.attributionTextBytes+stage.attributionManifestBytes)return false;
    if(npmDestinations.size!==npmFiles||npmTotal!==npmBytes)return false;
    if(verifiedNpmRuntime&&(!Array.isArray(verifiedNpmRuntime.inventory)||verifiedNpmRuntime.inventory.length!==npmFiles||
      digest(JSON.stringify(verifiedNpmRuntime.inventory))!==verifiedNpmRuntime.inventorySha256||
      verifiedNpmRuntime.inventory.some(row=>!sameBytes(npmDestinations.get(row.path),row))))return false;
    const node=runtimeDestinations.get("resources/node/node");
    if(!sameBytes(node,verifiedNode.binary)||node.sourceMode!==0o700)return false;
    const runtimeByPath=new Map(runtime.files.map(r=>[r.path,r.staged]));
    for(const [path,expected] of runtimeByPath)if(!sameBytes(runtimeDestinations.get(path),expected))return false;
    for(const row of trace.files){const path="resources/server/"+row.path;if(!sameBytes(runtimeDestinations.get(path),runtimeByPath.get(path)??row))return false;}
    const manifestRow=attributionDestinations.get("resources/notices/source-attribution-manifest.json");
    if(manifestRow?.sourcePath!=="attribution/manifest.json"||manifestRow.sha256!==verifiedAttribution.manifestSha256||manifestRow.bytes!==stage.attributionManifestBytes)return false;
    for(const row of attribution.files){
      if(!sha.test(row.sha256)||row.path!==`texts/${row.sha256}.txt`)return false;
      const actual=attributionDestinations.get("resources/notices/"+row.path);
      if(actual?.sourcePath!=="attribution/"+row.path||!sameBytes(actual,row))return false;
    }
    const component=readCommitted(componentTemplatePath),helperTemplate=readCommitted(helperTemplatePath),helper=projectPixhHelperMetadata(helperTemplate);
    const c=stage.compatibleComponentEvidence,h=stage.macHelperMetadata;
    if(!equal(c,{path:componentEvidencePath,bytes:component.length,sha256:digest(component),mode:0o600,sourcePath:componentTemplatePath,sourceSha256:digest(component),publicComponentManifestProduced:false})||
      !equal(h,{path:helperPath,bytes:helper.length,sha256:digest(helper),mode:0o600,templatePath:helperTemplatePath,templateSha256:digest(helperTemplate),identifier:"com.ojbkxc.pixh",bundleName:"PIXH Server",
        executableField:"node",versionPlaceholder:"0.0.0",actualPlistParsed:true,executablePresent:false,npmPresent:false}))return false;
    return true;
  }catch{return false;}
}
