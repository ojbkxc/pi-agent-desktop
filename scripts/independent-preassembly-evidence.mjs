import {ownedSdkResourceExpectation} from "./owned-sdk-resource-prerequisites.mjs";
/** Partial preassembly consistency check. Actual attribution and static/public
 * assets, Node binary, standalone bytes and committed source blobs are read back; full SDK/native
 * runtime package inputs are verified as separate actual byte artifacts, not merged output. */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { deniedProbeCommands,nonprobeCapabilities } from "./independent-native-nonprobe.mjs";
import { packagedCapabilities } from "./independent-packaged-native.mjs";
import { privateMaterializerSentinel,launcherManifest,verifyOwnedDirectoryMaterializationReceipt } from "./independent-packaged-workbench.mjs";
import {createPrivateTauriCliLock,privateTauriConfig,privateTauriControl,privateTauriDirectoryProof,privateTauriDesktop,privateTauriIcon,privateTauriRows,tauriPrivatePackage,tauriPrivateProduct,tauriPrivateVersion,tauriPrivateIdentifier} from "./pixh-private-tauri-bundle.mjs";
import { privateDebIdentity,privateDebVersion,privateDebDataPath,privateDebControl,privateDebInventory } from "./pixh-private-deb.mjs";
import { verifyOwnedResourceStageReceipt } from "./independent-development-assembly.mjs";
import { verifyPixhStageReceipt } from "./pixh-resource-stage.mjs";
import { runtimeModuleChecks } from "./independent-runtime-module-probe.mjs";
import { sameCandidateRun } from "./independent-evidence-run.mjs";
import { sourceGitEnvironment } from "./independent-release-inventory.mjs";
import { PINNED_AGENT_SESSION_SHA256 } from "./fixtures/pinned-owned-queue-sdk-overlay.mjs";
import { OVERLAY_NATIVE_AGENT_SESSION_SHA256 } from "./fixtures/pinned-owned-native-queue-sdk-overlay.mjs";
import { PINNED_CORE_SHA256,OVERLAY_CORE_SHA256 } from "./fixtures/pinned-owned-native-queue-core-overlay.mjs";


const root=fileURLToPath(new URL("../",import.meta.url));
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const sha=/^[a-f0-9]{64}$/;
const commit=/^[a-f0-9]{40,64}$/;
const compare=(a,b)=>a<b?-1:a>b?1:0;
const forbidden=/^(?:\.git|\.pi|\.npmrc|\.netrc|\.ssh|\.aws|\.env(?:\..*)?|\.credentials|credentials\.json|auth\.json)$/i;
const safePath=path=>typeof path==="string"&&path.length<=4096&&path.split("/").every(part=>part&&part!=="."&&part!==".."&&!/[\\\p{Cc}]/u.test(part)&&!forbidden.test(part));
const invalid=code=>({schemaVersion:1,status:"invalid-preassembly-evidence",scope:"preassembly-gaps-not-payload",code,payloadVerified:false,installerVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"});
const ordinary=row=>row&&sha.test(row.sha256)&&Number.isSafeInteger(row.bytes)&&row.bytes>=0;
const sameBytes=(a,b)=>ordinary(a)&&ordinary(b)&&a.sha256===b.sha256&&a.bytes===b.bytes;
const summarize=rows=>({files:rows.length,bytes:rows.reduce((n,r)=>n+r.bytes,0),inventorySha256:digest(Buffer.from(JSON.stringify(rows)))});
const keys=["attribution","native","runtime","trace"];

// Resolve receipt names only through the committed tree's own ordinary-file
// blob IDs. No receipt-selected path is opened in the checkout/filesystem.
// Git receives no user config, credentials, raw path or shell evaluation.
// Engineering inventory, not a license determination. Count only package bytes
// physically present at their expected Linux stage destination. Do not infer
// ownership from a basename, another copy of the package, or an SPDX label.
export function linuxRuntimeNoticeCoverage(runtimeFiles,lockedPackages,stageRows){
  const byRoot=new Map(lockedPackages.map(p=>[p.packagePath,p])),packages=new Map();
  let unmappedSourceFiles=0,unmatchedStageFiles=0;
  for(const row of runtimeFiles){
    if(row.path==="resources/node/node")continue;
    if(!sameBytes(stageRows.get(row.path),row.staged)){unmatchedStageFiles++;continue;}
    const parts=row.sourcePath.split("/"),i=parts.lastIndexOf("node_modules");
    if(i<0||!parts[i+1]){unmappedSourceFiles++;continue;}
    const n=i+(parts[i+1].startsWith("@")?3:2);
    if(n>=parts.length){unmappedSourceFiles++;continue;}
    const root=parts.slice(0,n).join("/"),pkg=byRoot.get(root);
    let item=packages.get(root);
    if(!item){
      const refs=pkg?.installed==="matched-identity"?pkg.notices??[]:[];
      const mapped=refs.filter(ref=>ordinary(ref)&&sameBytes(stageRows.get("resources/notices/texts/"+ref.sha256+".txt"),ref));
      const status=!pkg?"no-lock-entry":pkg.installed!=="matched-identity"?"installed-identity-unconfirmed":
        !refs.length?"no-original-notice-observed":mapped.length!==refs.length?"notice-bytes-incomplete":"original-notice-bytes-present";
      item={packagePath:root,version:pkg?.version??null,files:0,bytes:0,noticeRefs:refs.length,stagedNoticeRefs:mapped.length,status};
      packages.set(root,item);
    }
    item.files++;item.bytes+=row.staged.bytes;
  }
  const rows=[...packages.values()].sort((a,b)=>compare(a.packagePath,b.packagePath));
  return {scope:"linux-compatible-stage-runtime-package-files-only",packages:rows.length,unmappedSourceFiles,unmatchedStageFiles,
    packagesWithOriginalNotices:rows.filter(r=>r.status==="original-notice-bytes-present").length,rows,
    completePlatformInventory:false,licenseStatus:"unverified"};
}
export function createCommittedBlobReader(source){
  if(source?.status!=="clean"||!commit.test(source.commitSha)||!commit.test(source.treeSha))throw new Error("unavailable committed tree");
  const git=(args,maxBuffer=16*1024*1024)=>spawnSync("git",["-c","core.fsmonitor=false",...args],{cwd:root,env:sourceGitEnvironment(),encoding:"buffer",maxBuffer});
  const tree=git(["ls-tree","-r","-z",source.treeSha]);
  if(tree.status!==0)throw new Error("unavailable committed tree");
  const paths=new Map();
  for(const row of tree.stdout.toString("utf8").split("\0").filter(Boolean)){
    const match=/^(100644|100755) blob ([a-f0-9]{40,64})\t(.+)$/.exec(row);
    if(match&&safePath(match[3]))paths.set(match[3],match[2]);
  }
  let count=0,total=0;
  return path=>{
    const object=paths.get(path);
    if(!object||++count>1024)throw new Error("not a bounded committed ordinary source");
    const result=git(["cat-file","blob",object]);
    if(result.status!==0)throw new Error("unavailable committed blob");
    total+=result.stdout.length;
    if(total>128*1024*1024)throw new Error("committed source bytes exceed bound");
    return result.stdout;
  };
}

export function createPreassemblyEvidence({ candidate,run,attribution,runtime,trace,native,verifiedAttribution,receiptSha256,verifiedAssets,verifiedNodeBinary,verifiedNativeBinary,verifiedStandalone,verifiedSdkPackages,verifiedNonprobeNative,verifiedPackagedNative,verifiedNpmRuntime,readCommitted }){
  try{
    if(candidate?.evidenceStatus!=="verified-same-run-development-receipts"||candidate.platform!=="linux"||candidate.releaseStatus!=="blocked"||candidate.licenseStatus!=="unverified"
      ||candidate.runId!==run?.runId||!isDeepStrictEqual(Object.keys(receiptSha256||{}).sort(),keys)||keys.some(k=>!sha.test(receiptSha256[k])))return invalid("candidate-verification-required");
    for(const receipt of [attribution,runtime,trace,native]){
      if(!isDeepStrictEqual(receipt.source??receipt.sourceAudit?.source,candidate.source)||!sameCandidateRun(receipt.candidateRun,run)||receipt.releaseStatus!=="blocked"||receipt.licenseStatus!=="unverified")return invalid("mixed-preassembly-receipts");
    }
    if(!isDeepStrictEqual(runtime.runtime,attribution.runtime))return invalid("runtime-distribution-evidence-mismatch");
    if(verifiedAttribution?.artifactStatus!=="verified-source-candidate"||verifiedAttribution.manifestSha256!==receiptSha256.attribution||!isDeepStrictEqual(verifiedAttribution.source,candidate.source)
      ||verifiedAttribution.textFiles!==attribution.files.length||verifiedAttribution.totalBytes!==attribution.files.reduce((n,f)=>n+f.bytes,0)||verifiedAttribution.textFiles<1)return invalid("attribution-byte-proof-missing");
    if(verifiedAssets?.status!=="verified-actual-static-public-byte-readback"||verifiedAssets.partialAssetPayloadVerified!==true||verifiedAssets.payloadVerified!==false||verifiedAssets.releaseStatus!=="blocked"||verifiedAssets.licenseStatus!=="unverified"
      ||!isDeepStrictEqual(verifiedAssets.source,candidate.source)||!isDeepStrictEqual(verifiedAssets.candidateRun,trace.candidateRun)||verifiedAssets.manifestSha256!==trace.webAssets?.manifestSha256
      ||!sha.test(verifiedAssets.manifestSha256)||verifiedAssets.buildId!==trace.webAssets?.buildId
      ||[verifiedAssets.static?.files,verifiedAssets.static?.bytes,verifiedAssets.public?.files,verifiedAssets.public?.bytes].some(n=>!Number.isSafeInteger(n)||n<1)
      ||verifiedAssets.static.files+verifiedAssets.public.files!==trace.webAssets?.files||verifiedAssets.static.bytes+verifiedAssets.public.bytes!==trace.webAssets?.bytes)return invalid("actual-static-public-proof-missing");
    const runtimeBySource=new Map(), runtimeByDestination=new Map();
    for(const row of runtime.files){
      if(!safePath(row.path)||!safePath(row.sourcePath)||!ordinary(row.original)||!ordinary(row.staged))return invalid("invalid-runtime-plan-input");
      const previous=runtimeBySource.get(row.sourcePath);
      if(previous&&!sameBytes(previous.original,row.original))return invalid("contradictory-runtime-source-hashes");
      runtimeBySource.set(row.sourcePath,row);runtimeByDestination.set(row.path,row);
    }
    const shared=[],tracked=[],collisions=[],overlaps=[];
    for(const row of trace.files){
      if(!safePath(row.path)||(row.sourcePath!==null&&!safePath(row.sourcePath))||!ordinary(row))return invalid("invalid-trace-plan-input");
      if(row.origin==="locked-local-package-copy"){
        const original=runtimeBySource.get(row.sourcePath);
        if(original){
          if(!sameBytes(original.original,row))return invalid("shared-locked-source-byte-mismatch");
          shared.push({sourcePath:row.sourcePath,bytes:row.bytes,sha256:row.sha256,stagedTransform:original.transform});
        }
      }
      if(row.origin==="tracked-project-source-copy"){
        const bytes=readCommitted(row.sourcePath);
        if(!Buffer.isBuffer(bytes)||bytes.length!==row.bytes||digest(bytes)!==row.sha256)return invalid("committed-source-blob-mismatch");
        tracked.push({sourcePath:row.sourcePath,bytes:row.bytes,sha256:row.sha256});
      }
      const overlap=runtimeByDestination.get(`resources/server/${row.path}`);
      if(overlap){
        const classification=sameBytes(overlap.staged,row)
          ? (overlap.sourcePath===row.sourcePath?"identical-source-and-bytes":"distinct-source-identical-bytes")
          : (overlap.sourcePath===row.sourcePath&&overlap.transform==="sdk-bundle-entry-rewrite"?"verified-sdk-rewrite-requires-overlay":"unresolved-assembly-order");
        overlaps.push({destination:overlap.path,classification,traceSource:row.sourcePath,runtimeSource:overlap.sourcePath,
          traceSha256:row.sha256,runtimeStagedSha256:overlap.staged.sha256,traceBytes:row.bytes,runtimeStagedBytes:overlap.staged.bytes});
      }
      if(overlap&&overlap.sourcePath!==row.sourcePath){
        // Different locked source paths may land at the same future output
        // path (stageCompletePackage/hoisting). No override choice is inferred.
        collisions.push({destination:overlap.path,traceSource:row.sourcePath,runtimeSource:overlap.sourcePath,traceSha256:row.sha256,runtimeOriginalSha256:overlap.original.sha256,
          classification:sameBytes(overlap.original,row)?"distinct-source-same-bytes":"unresolved-assembly-order"});
      }
    }
    if(shared.length<1)return invalid("shared-locked-source-evidence-missing");
    shared.sort((a,b)=>compare(a.sourcePath,b.sourcePath));tracked.sort((a,b)=>compare(a.sourcePath,b.sourcePath));collisions.sort((a,b)=>compare(a.destination,b.destination));overlaps.sort((a,b)=>compare(a.destination,b.destination));
    const node=runtimeByDestination.get("resources/node/node"),server=trace.files.find(row=>row.path==="server.js");
    if(verifiedSdkPackages?.status!=="verified-actual-sdk-runtime-package-byte-readback"||verifiedSdkPackages.originalSdkManifestVerified!==true||verifiedSdkPackages.exactSdkRewriteVerified!==true||
      verifiedSdkPackages.prohibitedContentFindings!==0||verifiedSdkPackages.mergedIntoExecutableAssembly!==false||verifiedSdkPackages.payloadVerified!==false||verifiedSdkPackages.releaseStatus!=="blocked"||verifiedSdkPackages.licenseStatus!=="unverified"||
      !isDeepStrictEqual(verifiedSdkPackages.source,candidate.source)||!isDeepStrictEqual(verifiedSdkPackages.candidateRun,runtime.candidateRun)||verifiedSdkPackages.platform!==candidate.platform||verifiedSdkPackages.architecture!==candidate.architecture||
      verifiedSdkPackages.packages!==runtime.packages.length||verifiedSdkPackages.files!==runtime.files.length-1||verifiedSdkPackages.bytes!==runtime.bytes-node?.staged.bytes||
      !sha.test(verifiedSdkPackages.manifestSha256)||!sha.test(verifiedSdkPackages.inventorySha256)||verifiedSdkPackages.manifestSha256!==runtime.sdkPackagePayload?.manifestSha256||verifiedSdkPackages.inventorySha256!==runtime.sdkPackagePayload?.inventorySha256||
      verifiedSdkPackages.files!==runtime.sdkPackagePayload?.files||verifiedSdkPackages.bytes!==runtime.sdkPackagePayload?.bytes)return invalid("actual-sdk-runtime-package-proof-missing");

    if(!node||!server||!sha.test(native.binarySha256)||native.binarySha256!==candidate.nativeBinarySha256||native.packagedPayloadVerified!==false||native.signedVerified!==false)return invalid("essential-payload-receipt-missing");
    if(verifiedNodeBinary?.status!=="verified-actual-node-binary-offline-execution"||verifiedNodeBinary.actualNodeExecutableVerified!==true||verifiedNodeBinary.offlineBuiltinProbeVerified!==true||verifiedNodeBinary.trustedPinnedDistributionMatched!==true
      ||verifiedNodeBinary.payloadVerified!==false||verifiedNodeBinary.releaseStatus!=="blocked"||verifiedNodeBinary.licenseStatus!=="unverified"||verifiedNodeBinary.platform!==candidate.platform||verifiedNodeBinary.architecture!==candidate.architecture
      ||!isDeepStrictEqual(verifiedNodeBinary.source,candidate.source)||!isDeepStrictEqual(verifiedNodeBinary.candidateRun,runtime.candidateRun)||verifiedNodeBinary.manifestSha256!==runtime.nodeBinaryPayload?.manifestSha256
      ||!sha.test(verifiedNodeBinary.manifestSha256)||verifiedNodeBinary.version!==runtime.runtime?.node?.version||!/^\d{1,8}$/.test(verifiedNodeBinary.abi)||!sameBytes(node.staged,verifiedNodeBinary.binary))return invalid("actual-node-binary-proof-missing");
    const npmBinding=runtime.npmRuntimePayload,npmAudit=runtime.runtime?.npm;
    if(verifiedNpmRuntime?.schemaVersion!==1||verifiedNpmRuntime.status!=="verified-actual-pinned-npm-runtime-offline-cli"||
      verifiedNpmRuntime.scope!=="actual-pinned-node-npm-runtime-bytes-not-installer"||!isDeepStrictEqual(verifiedNpmRuntime.source,candidate.source)||
      !isDeepStrictEqual(verifiedNpmRuntime.candidateRun,runtime.candidateRun)||!sameCandidateRun(verifiedNpmRuntime.candidateRun,run)||
      verifiedNpmRuntime.nodeVersion!==verifiedNodeBinary.version||verifiedNpmRuntime.npmVersion!==npmAudit?.packages?.[0]?.version||
      verifiedNpmRuntime.packageCount!==npmAudit?.packages?.length||verifiedNpmRuntime.packageCount<1||
      verifiedNpmRuntime.npmAuditSha256!==digest(JSON.stringify(npmAudit))||!isDeepStrictEqual(npmAudit,attribution.runtime?.npm)||
      !npmBinding||!sha.test(npmBinding.manifestSha256)||!sha.test(npmBinding.inventorySha256)||
      !Number.isSafeInteger(npmBinding.files)||npmBinding.files<3||npmBinding.files>20000||
      !Number.isSafeInteger(npmBinding.bytes)||npmBinding.bytes<1||npmBinding.bytes>128*1024*1024||
      !["manifestSha256","inventorySha256","npmVersion","files","bytes"].every(k=>verifiedNpmRuntime[k]===npmBinding[k])||
      !["actualBytesVerified","trustedPinnedDistributionMatched","npmVersionExecuted","npxVersionExecuted","privateCopyRemoved"].every(k=>verifiedNpmRuntime[k]===true)||
      verifiedNpmRuntime.packageInstallPerformed!==false||verifiedNpmRuntime.materializedInNativePackage!==true||
      !Array.isArray(verifiedNpmRuntime.inventory)||verifiedNpmRuntime.inventory.length!==npmBinding.files||digest(JSON.stringify(verifiedNpmRuntime.inventory))!==npmBinding.inventorySha256||
      verifiedNpmRuntime.releaseStatus!=="blocked"||verifiedNpmRuntime.licenseStatus!=="unverified")return invalid("actual-npm-runtime-proof-missing");
    if(verifiedStandalone?.status!=="verified-actual-standalone-bytes-loopback-runtime"||verifiedStandalone.actualStandaloneBytesVerified!==true||verifiedStandalone.runtimeStartupVerified!==true||verifiedStandalone.payloadVerified!==false
      ||verifiedStandalone.releaseStatus!=="blocked"||verifiedStandalone.licenseStatus!=="unverified"||verifiedStandalone.platform!==candidate.platform||verifiedStandalone.architecture!==candidate.architecture
      ||!isDeepStrictEqual(verifiedStandalone.source,candidate.source)||!isDeepStrictEqual(verifiedStandalone.candidateRun,trace.candidateRun)||verifiedStandalone.manifestSha256!==trace.standalonePayload?.manifestSha256||verifiedStandalone.traceInventorySha256!==trace.standalonePayload?.traceInventorySha256
      ||verifiedStandalone.bytes!==trace.bytes||verifiedStandalone.files!==trace.files.length||verifiedStandalone.nodeManifestSha256!==verifiedNodeBinary.manifestSha256||verifiedStandalone.nodeSha256!==verifiedNodeBinary.binary.sha256
      ||verifiedStandalone.staticPublicManifestSha256!==verifiedAssets.manifestSha256||verifiedStandalone.identity!=="verified-own-child"||verifiedStandalone.compiledIndependentUpdate!=="denied-stable-feed"
      ||!Array.isArray(verifiedStandalone.servedAssets)||verifiedStandalone.servedAssets.length!==2||!isDeepStrictEqual(verifiedStandalone.servedAssets.map(x=>x.kind),["static","public"])||verifiedStandalone.servedAssets.some(x=>!ordinary(x)||x.bytes<1))return invalid("actual-standalone-runtime-proof-missing");
    const appStartup=verifiedStandalone.appSessionStartup;
    const expectedAppStartup={schemaVersion:1,status:"verified-real-compatible-app-session-startup",factory:"pi-compatible-packaged-sdk",freshSessions:2,defaultScopePinVerified:true,explicitModelClampVerified:true,liveStateVerified:true,noActiveTools:true,providerTrapConnections:0,providerTrapRequests:0,persistedTranscripts:0,settingsUnchanged:true,modelsUnchanged:true,ownedSdkFactoryVerified:false,productionExecutionAuthorized:false};
    if(!isDeepStrictEqual(appStartup,expectedAppStartup))return invalid("actual-app-session-startup-proof-missing");
    const assembly=verifiedStandalone.developmentAssembly;
    if(verifiedNonprobeNative?.status!=="verified-actual-independent-nonprobe-native-byte-readback"||verifiedNonprobeNative.actualNonprobeBytesVerified!==true||verifiedNonprobeNative.executedInCombinedLayout!==false||
      !isDeepStrictEqual(verifiedNonprobeNative.source,candidate.source)||!isDeepStrictEqual(verifiedNonprobeNative.candidateRun,native.candidateRun)||verifiedNonprobeNative.identifier!=="com.ojbkxc.pi-agent-independent-dev"||
      !isDeepStrictEqual(verifiedNonprobeNative.capabilities,nonprobeCapabilities)||!isDeepStrictEqual(verifiedNonprobeNative.graph?.buildFeatures,[])||verifiedNonprobeNative.graph.teamStoreResolved!==false||verifiedNonprobeNative.graph.teamStoreCompilerArtifact!==false||
      !isDeepStrictEqual(verifiedNonprobeNative.ipc?.deniedCommands,deniedProbeCommands)||verifiedNonprobeNative.ipc.explicitOptInsSet!==true||verifiedNonprobeNative.ipc.actualWebView!==true||verifiedNonprobeNative.ipc.cleanExit!==true||
      verifiedNonprobeNative.manifestSha256!==native.nonprobePayload?.manifestSha256||verifiedNonprobeNative.binary?.sha256!==native.nonprobePayload?.binarySha256||verifiedNonprobeNative.binary?.sha256===native.binarySha256||verifiedNonprobeNative.binary?.bytes!==native.nonprobePayload?.bytes||
      verifiedNonprobeNative.packagedPayloadVerified!==false||verifiedNonprobeNative.signedVerified!==false||verifiedNonprobeNative.releaseStatus!=="blocked"||verifiedNonprobeNative.licenseStatus!=="unverified")return invalid("actual-nonprobe-native-proof-missing");

    if(verifiedNativeBinary?.status!=="verified-actual-native-development-probe-bytes"||verifiedNativeBinary.nativeProbeBytesVerified!==true||verifiedNativeBinary.previousRealWebViewProbeVerified!==true||verifiedNativeBinary.nativeExecutionInAssembly!==false||verifiedNativeBinary.packagedPayloadVerified!==false
      ||verifiedNativeBinary.signedVerified!==false||verifiedNativeBinary.releaseStatus!=="blocked"||verifiedNativeBinary.licenseStatus!=="unverified"||!isDeepStrictEqual(verifiedNativeBinary.source,candidate.source)||!isDeepStrictEqual(verifiedNativeBinary.candidateRun,native.candidateRun)
      ||verifiedNativeBinary.manifestSha256!==native.binaryPayload?.manifestSha256||verifiedNativeBinary.binary?.sha256!==native.binarySha256||verifiedNativeBinary.binary?.bytes!==native.binaryPayload?.bytes)return invalid("actual-native-probe-binary-proof-missing");
    if(assembly?.status!=="verified-partial-development-assembly-byte-boundary"||assembly.verifiedLoopbackStartup!==true||assembly.verifiedUnchangedAfterStartup!==true||assembly.nativeProbeNonExecutable!==true||assembly.nodeOwnerExecutable!==true
      ||assembly.nativeExecutionInAssembly!==false||assembly.payloadVerified!==false||assembly.installerVerified!==false||assembly.signedVerified!==false||assembly.releaseStatus!=="blocked"||assembly.licenseStatus!=="unverified"
      ||assembly.identifier!==verifiedNativeBinary.identifier||!isDeepStrictEqual(assembly.source,candidate.source)||!isDeepStrictEqual(assembly.readbackRun,run)||!sha.test(assembly.layoutInventorySha256)||!Number.isSafeInteger(assembly.files)||assembly.files<trace.files.length+2
      ||!Number.isSafeInteger(assembly.bytes)||assembly.bytes<trace.bytes+verifiedNativeBinary.binary.bytes+verifiedNodeBinary.binary.bytes||assembly.nativeProbeSha256!==native.binarySha256||assembly.nodeSha256!==verifiedNodeBinary.binary.sha256
      ||assembly.standaloneManifestSha256!==verifiedStandalone.manifestSha256||assembly.staticPublicManifestSha256!==verifiedAssets.manifestSha256)return invalid("actual-partial-development-assembly-proof-missing");
    const overlay=assembly.runtimeOverlay,modules=assembly.dynamicModules;
    const owned=verifiedStandalone.ownedSdkStartup,sources=verifiedStandalone.ownedSdkSourcePrerequisites;
    const dependencies=verifiedStandalone.ownedSdkDependencyClosure;
    if(dependencies?.schemaVersion!==1||dependencies.scope!=="locked-owned-sdk-package-closure-not-execution"||
      !Array.isArray(dependencies.roots)||!dependencies.roots.includes("@earendil-works/pi-coding-agent")||!dependencies.roots.includes("@earendil-works/pi-ai")||
      !Number.isSafeInteger(dependencies.packages)||dependencies.packages<dependencies.roots.length||dependencies.packages>1000||!Number.isSafeInteger(dependencies.files)||dependencies.files<dependencies.packages||dependencies.files>40000||
      !Number.isSafeInteger(dependencies.bytes)||dependencies.bytes<1||dependencies.bytes>512*1024*1024||
      !sha.test(dependencies.packageInventorySha256)||!sha.test(dependencies.edgeInventorySha256)||!sha.test(dependencies.sourceInventorySha256)||!Array.isArray(dependencies.absentOptional)||dependencies.absentOptional.length>20000||
      dependencies.missingRequired!==0||dependencies.completeFutureDynamicClosure!==false||dependencies.productionExecutionAuthorized!==false||
      !isDeepStrictEqual(runtime.ownedSdkDependencyClosure,dependencies)||!isDeepStrictEqual(verifiedSdkPackages.ownedSdkDependencyClosure,dependencies))return invalid("actual-owned-sdk-dependency-closure-missing");

    const coding="node_modules/@earendil-works/pi-coding-agent/",core="node_modules/@earendil-works/pi-agent-core/",ai="node_modules/@earendil-works/pi-ai/",prefix="resources/server/";
    const required=[coding+"dist/index.js",coding+"dist/core/sdk.js",coding+"dist/core/agent-session.js",coding+"dist/core/agent-session-services.js",core+"dist/index.js",core+"dist/agent.js",ai+"dist/index.js"];
    const transformPaths=[coding+"package.json",coding+"dist/core/agent-session.js",core+"dist/agent.js"].map(p=>prefix+p);
    const closure=owned?.observedClosure,outputs=owned?.generatedOutputs,changed=owned?.changed;
    if(sources?.scope!=="owned-sdk-unbundled-source-prerequisites-not-executable"||sources.sdkVersion!=="1.10.0"||sources.defaultEntry!=="compatible-bundle"||sources.rawFiles!==1077||sources.rawBytes!==10204552||sources.rawInventorySha256!=="b96591e37b1cdeb1cb8d35acb992815a4e6eee619dbb9861c2066246375d87d7"||
      sources.distFiles!==1170||sources.distBytes!==20474945||sources.distInventorySha256!=="6493599d44ee4ebe24da2952c4ec834573e6410ebfc3794985e01b01f6e2c6b8"||!isDeepStrictEqual(sources.resources,ownedSdkResourceExpectation)||sources.ownedSdkExecutionVerified!==false||sources.productionExecutionAuthorized!==false||!isDeepStrictEqual(runtime.ownedSdkSourcePrerequisites,sources)||!isDeepStrictEqual(verifiedSdkPackages.ownedSdkSourcePrerequisites,sources)||
      owned?.schemaVersion!==1||owned.status!=="verified-private-owned-sdk-app-startup"||owned.baseLayoutSha256!==overlay?.overlayLayoutSha256||owned.restoredLayoutSha256!==owned.baseLayoutSha256||!sha.test(owned.ownedLayoutSha256)||owned.ownedLayoutSha256===owned.baseLayoutSha256||
      !isDeepStrictEqual(owned.appSessionStartup,{...expectedAppStartup,status:"verified-real-owned-app-session-startup",factory:"owned-pinned-unbundled-sdk",ownedSdkFactoryVerified:true})||owned.ownedCloneRestored!==true||owned.immutableSourceUnchanged!==true||owned.productionExecutionAuthorized!==false||
      !Number.isSafeInteger(closure?.resolvedFiles)||closure.resolvedFiles<1||closure.resolvedFiles>100000||!Number.isSafeInteger(closure.loadedFiles)||closure.loadedFiles<required.length||closure.loadedFiles>100000||!isDeepStrictEqual(closure.requiredLoaded,required)||!sha.test(closure.inventorySha256)||closure.rejected!==0||closure.completeFutureDynamicClosure!==false||
      !Number.isSafeInteger(outputs?.files)||outputs.files<0||outputs.files>2048||!Number.isSafeInteger(outputs.bytes)||outputs.bytes<0||outputs.bytes>128*1024*1024||!sha.test(outputs.inventorySha256)||outputs.removedAfterReap!==true||
      !Array.isArray(changed)||!isDeepStrictEqual(changed.map(row=>row.path),transformPaths)||changed.some(row=>!ordinary(row.before)||!ordinary(row.owned)||row.before.bytes<1||row.owned.bytes<1||row.before.mode!==row.owned.mode||!Number.isSafeInteger(row.before.mode)||row.before.mode<0||row.before.mode>0o777)||
      !sameBytes(changed[0].before,runtime.files.find(row=>row.path===transformPaths[0])?.staged)||changed[0].owned.sha256!=="ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f"||
      changed[1].before.sha256!==PINNED_AGENT_SESSION_SHA256||changed[1].owned.sha256!==OVERLAY_NATIVE_AGENT_SESSION_SHA256||changed[2].before.sha256!==PINNED_CORE_SHA256||changed[2].owned.sha256!==OVERLAY_CORE_SHA256)return invalid("actual-owned-sdk-startup-proof-missing");
    const promptRun=owned.ownedPromptExecution,appPrompt=promptRun?.appPrompt,runClosure=promptRun?.observedClosure,runOutputs=promptRun?.generatedOutputs;
    if(promptRun?.schemaVersion!==1||promptRun.status!=="verified-private-owned-sdk-loopback-run"||promptRun.ownedLayoutSha256!==owned.ownedLayoutSha256||promptRun.separateFreshProfile!==true||promptRun.productionExecutionAuthorized!==false||
      appPrompt?.schemaVersion!==1||appPrompt.status!=="verified-real-owned-app-loopback-prompt"||appPrompt.factory!=="owned-pinned-unbundled-sdk"||appPrompt.fixedPromptSha256!=="a22dc011e0f2248b36a18e7ee50061c229c9864b150b1209d1697198f084e0a4"||appPrompt.fixedReplySha256!=="d2e5ae1be7e5eab1d235745f1f4a30ae0d848f09d69cfd590c3d70e41e81c022"||
      appPrompt.providerRequests!==1||appPrompt.providerConnections!==1||appPrompt.providerResponseFinished!==1||appPrompt.toolCalls!==0||!Number.isSafeInteger(appPrompt.streamedTextDeltas)||appPrompt.streamedTextDeltas<2||appPrompt.streamedTextDeltas>512||appPrompt.assistantStopReason!=="stop"||!isDeepStrictEqual(appPrompt.usage,{input:11,output:3,totalTokens:14})||
      appPrompt.agentSettled!==true||appPrompt.promptDone!==true||appPrompt.idleStateVerified!==true||appPrompt.persistedTranscripts!==1||!sha.test(appPrompt.transcriptSha256)||appPrompt.productionExecutionAuthorized!==false||appPrompt.externalProviderCalls!==0||
      !Number.isSafeInteger(runClosure?.resolvedFiles)||runClosure.resolvedFiles<1||runClosure.resolvedFiles>100000||!Number.isSafeInteger(runClosure.loadedFiles)||runClosure.loadedFiles<required.length+2||runClosure.loadedFiles>100000||!isDeepStrictEqual(runClosure.requiredLoaded,[...required,ai+"dist/api/openai-completions.js","node_modules/openai/index.mjs"])||!sha.test(runClosure.inventorySha256)||runClosure.rejected!==0||runClosure.completeFutureDynamicClosure!==false||
      !Number.isSafeInteger(runOutputs?.files)||runOutputs.files<0||runOutputs.files>2048||!Number.isSafeInteger(runOutputs.bytes)||runOutputs.bytes<0||runOutputs.bytes>128*1024*1024||!sha.test(runOutputs.inventorySha256)||runOutputs.removedAfterReap!==true)return invalid("actual-owned-sdk-loopback-prompt-proof-missing");


    const restart=promptRun.coldReadback,restartClosure=promptRun.coldReadbackClosure;
    if(restart?.schemaVersion!==1||restart.status!=="verified-real-owned-app-cold-readback"||restart.readOnly!==true||restart.verifiedMessages!==2||restart.persistedTranscripts!==1||
      restart.transcriptSha256!==appPrompt.transcriptSha256||!sha.test(restart.entryIdsSha256)||!sha.test(restart.leafIdSha256)||restart.noLiveWrapper!==true||restart.noPendingInputs!==true||
      restart.noAdditionalProviderCalls!==true||restart.providerRequests!==1||restart.providerConnections!==1||restart.settingsUnchanged!==true||restart.modelsUnchanged!==true||
      restart.productionExecutionAuthorized!==false||restart.firstChildReaped!==true||restart.secondChildReaped!==true||restart.freshInstanceVerified!==true||
      !Number.isSafeInteger(restartClosure?.resolvedFiles)||restartClosure.resolvedFiles<1||restartClosure.resolvedFiles>100000||
      !Number.isSafeInteger(restartClosure.loadedFiles)||restartClosure.loadedFiles<1||restartClosure.loadedFiles>100000||!sha.test(restartClosure.inventorySha256)||
      restartClosure.rejected!==0||restartClosure.completeFutureDynamicClosure!==false)return invalid("actual-owned-sdk-cold-readback-proof-missing");

    const overlapIdentical=overlaps.filter(x=>x.classification==="identical-source-and-bytes"||x.classification==="distinct-source-identical-bytes").length;
    const overlapRewrite=overlaps.filter(x=>x.classification==="verified-sdk-rewrite-requires-overlay").length;
    const overlapUnresolved=overlaps.length-overlapIdentical-overlapRewrite;
    const overlapPaths=new Set(overlaps.map(x=>x.destination));
    const expectedAdded=runtime.files.filter(row=>row.path!=="resources/node/node"&&!overlapPaths.has(row.path));
    const expectedOverlayBytes=assembly.bytes+expectedAdded.reduce((n,row)=>n+row.staged.bytes,0)+overlaps.reduce((n,row)=>n+row.runtimeStagedBytes-row.traceBytes,0);

    if(overlay?.schemaVersion!==1||overlay.status!=="verified-runtime-package-overlay-before-execution"||overlay.baseLayoutSha256!==assembly.layoutInventorySha256||
      overlay.runtimePackageManifestSha256!==verifiedSdkPackages.manifestSha256||overlay.runtimePackageInventorySha256!==verifiedSdkPackages.inventorySha256||!sha.test(overlay.overlayLayoutSha256)||
      ![overlay.added,overlay.deduplicated,overlay.rewritten,overlay.files,overlay.bytes].every(n=>Number.isSafeInteger(n)&&n>=0)||overlay.rewritten>1||overlay.added+overlay.deduplicated+overlay.rewritten!==verifiedSdkPackages.files||
      overlay.files!==assembly.files+overlay.added||overlay.bytes!==expectedOverlayBytes||overlay.bytes>1536*1024*1024||overlapUnresolved!==0||overlay.added!==expectedAdded.length||overlay.deduplicated!==overlapIdentical||overlay.rewritten!==overlapRewrite||overlay.unknownConflicts!==0||overlay.baseUnchanged!==true||overlay.artifactUnchangedAfterExecution!==true||overlay.packagedPayloadVerified!==false||overlay.releaseStatus!=="blocked")return invalid("actual-runtime-overlay-proof-missing");
    const pkg=assembly.developmentPackage;
    if(pkg?.schemaVersion!==1||pkg.status!=="verified-actual-development-package-directory"||pkg.scope!=="development-directory-not-installer"||
      pkg.identifier!==assembly.identifier||!isDeepStrictEqual(pkg.source,candidate.source)||!isDeepStrictEqual(pkg.readbackRun,run)||pkg.baseLayoutSha256!==assembly.layoutInventorySha256||pkg.overlayLayoutSha256!==overlay.overlayLayoutSha256||
      !sha.test(pkg.manifestSha256)||!sha.test(pkg.inventorySha256)||pkg.files!==overlay.files||pkg.resourceFiles!==overlay.files-1||
      pkg.resourceBytes!==overlay.bytes-verifiedNativeBinary.binary.bytes||pkg.bytes!==pkg.resourceBytes+verifiedNonprobeNative.binary.bytes||
      pkg.nonprobeManifestSha256!==verifiedNonprobeNative.manifestSha256||pkg.nonprobeBinarySha256!==verifiedNonprobeNative.binary.sha256||pkg.nodeSha256!==assembly.nodeSha256||
      pkg.resourcesTransferredWithoutCopy!==true||pkg.prohibitedResourceFindings!==0||pkg.probeBinaryIncluded!==false||pkg.distributionMode!=="external-local-development-server-only"||
      pkg.resourcesReturnedToExecutionClone!==true||pkg.immutableSourceUnchanged!==true||pkg.nonprobeArtifactUnchanged!==true||pkg.temporaryPackageRemoved!==true||
      pkg.relocatedNativeAclDenialVerified!==true||pkg.relocatedNativeCleanExit!==true||pkg.actualInstallationPerformed!==false||pkg.installerVerified!==false||pkg.signedVerified!==false||
      pkg.updateFeedConfigured!==false||pkg.packagedLauncherVerified!==false||pkg.releaseStatus!=="blocked"||pkg.licenseStatus!=="unverified")return invalid("actual-development-package-proof-missing");
    if(modules?.schemaVersion!==1||modules.status!=="verified-actual-local-runtime-module-imports"||modules.overlayLayoutSha256!==overlay.overlayLayoutSha256||
      !isDeepStrictEqual(modules.checks,runtimeModuleChecks)||modules.providerCalls!==false||modules.modelCalls!==false||modules.wasmExecution!==false||modules.cleanExit!==true||modules.payloadVerified!==false||modules.releaseStatus!=="blocked")return invalid("actual-runtime-module-import-proof-missing");
    const executionClone=assembly.executionClone;
    if(executionClone?.schemaVersion!==1||executionClone.scope!=="disposable-execution-copy-not-admitted-payload"||executionClone.preLaunchLayoutSha256!==overlay.overlayLayoutSha256||
      executionClone.admittedSourceUnchanged!==true||executionClone.admittedExecutionFilesUnchanged!==true||executionClone.generatedOutputAdmittedAsPayload!==false||executionClone.prohibitedContentFindings!==0||
      !Number.isSafeInteger(executionClone.generatedFiles)||executionClone.generatedFiles<0||executionClone.generatedFiles>2048||!Number.isSafeInteger(executionClone.generatedBytes)||executionClone.generatedBytes<0||executionClone.generatedBytes>128*1024*1024||
      !sha.test(executionClone.outputInventorySha256)||!isDeepStrictEqual(Object.keys(executionClone.categories||{}).sort(),["dependency-cache","next-cache","other-isolated-server-output"])||
      Object.values(executionClone.categories).some(n=>!Number.isSafeInteger(n)||n<0)||Object.values(executionClone.categories).reduce((a,b)=>a+b,0)!==executionClone.generatedFiles)return invalid("actual-disposable-execution-copy-proof-missing");
    const combined=assembly.combinedWorkbench;
    if(combined?.schemaVersion!==1||combined.status!=="verified-real-independent-debug-workbench"||combined.identifier!==assembly.identifier||combined.port!==30142
      ||combined.nativeSha256!==assembly.nativeProbeSha256||combined.nodeSha256!==assembly.nodeSha256||combined.ownLoopbackIdentity!==true||combined.actualProductionAssets!==true
      ||combined.actualNativeSidebarComposerHistory!==true||combined.syntheticReadOnlySession!==true||combined.updateDenied!==true||combined.cleanExit!==true
      ||combined.packagedNativeServerLaunchVerified!==false||combined.installerVerified!==false||combined.releaseStatus!=="blocked")return invalid("actual-combined-workbench-proof-missing");
    const launcher=assembly.packagedLauncher,launcherAudit=launcher?.byteAudit;
    if(verifiedPackagedNative?.status!=="verified-actual-packaged-launcher-byte-readback"||!isDeepStrictEqual(verifiedPackagedNative.source,candidate.source)||
      !sameCandidateRun(verifiedPackagedNative.candidateRun,run)||verifiedPackagedNative.identifier!==assembly.identifier||!sha.test(verifiedPackagedNative.manifestSha256)||
      !sha.test(verifiedPackagedNative.binary?.sha256)||[native.binarySha256,verifiedNonprobeNative.binary.sha256].includes(verifiedPackagedNative.binary.sha256)||
      !isDeepStrictEqual(verifiedPackagedNative.capabilities,packagedCapabilities)||!isDeepStrictEqual(verifiedPackagedNative.graph?.buildFeatures,["independent-packaged-launch-rehearsal"])||verifiedPackagedNative.graph.teamStoreResolved!==false||
      verifiedPackagedNative.graph.launcherResolved!==true||verifiedPackagedNative.graph.actualBinaryCompilerArtifact!==true||
      verifiedPackagedNative.installerVerified!==false||verifiedPackagedNative.signedVerified!==false||verifiedPackagedNative.releaseStatus!=="blocked"||
      launcher?.schemaVersion!==1||launcher.status!=="verified-real-app-owned-independent-development-workbench"||
      !isDeepStrictEqual(launcher.source,candidate.source)||!isDeepStrictEqual(launcher.readbackRun,run)||launcher.identifier!==assembly.identifier||launcher.port!==30142||
      launcher.overlayLayoutSha256!==overlay.overlayLayoutSha256||launcher.launcherManifestSha256!==verifiedPackagedNative.manifestSha256||
      launcher.launcherBinarySha256!==verifiedPackagedNative.binary.sha256||launcher.nodeSha256!==assembly.nodeSha256||!sha.test(launcher.packageManifestSha256)||
      launcher.receiptObserver!=="dedicated-packaged-read-only-ipc"||launcher.observerAdmitted!==true||launcher.idleSessionVerified!==true||launcher.ownedSdkRuntimeObserved!==false||
      !["actualOwnedChild","ownLoopbackIdentity","actualProductionAssets","actualNativeSidebarComposerHistory","syntheticReadOnlySession","updateDenied","cleanNativeExit","ownedChildReaped","portReleased","lockReleased","immutableSourceUnchanged"].every(key=>launcher[key]===true)||
      !["probeBinaryIncluded","actualInstallationPerformed","signedVerified","installerVerified"].every(key=>launcher[key]===false)||launcher.releaseStatus!=="blocked"||
      launcherAudit?.schemaVersion!==1||launcherAudit.scope!=="disposable-execution-copy-not-admitted-payload"||launcherAudit.preLaunchLayoutSha256!==launcher.packageManifestSha256||
      launcherAudit.admittedSourceUnchanged!==true||launcherAudit.admittedExecutionFilesUnchanged!==true||launcherAudit.generatedOutputAdmittedAsPayload!==false||launcherAudit.prohibitedContentFindings!==0||
      !Number.isSafeInteger(launcherAudit.generatedFiles)||launcherAudit.generatedFiles<0||launcherAudit.generatedFiles>2048||
      !Number.isSafeInteger(launcherAudit.generatedBytes)||launcherAudit.generatedBytes<0||launcherAudit.generatedBytes>128*1024*1024||!sha.test(launcherAudit.outputInventorySha256)||
      !isDeepStrictEqual(Object.keys(launcherAudit.categories||{}).sort(),["dependency-cache","next-cache","other-isolated-server-output"])||
      Object.values(launcherAudit.categories).some(n=>!Number.isSafeInteger(n)||n<0)||Object.values(launcherAudit.categories).reduce((a,b)=>a+b,0)!==launcherAudit.generatedFiles)return invalid("actual-packaged-launcher-workbench-proof-missing");
    if(!verifyPixhStageReceipt({stage:assembly.pixhResourceStage,source:candidate.source,run,overlay,nativeProbe:verifiedNativeBinary,verifiedNode:verifiedNodeBinary,
      attribution,verifiedAttribution,runtime,trace,readCommitted,verifiedNpmRuntime}))return invalid("actual-pixh-resource-stage-proof-missing");
    if(!verifyOwnedResourceStageReceipt({compatibleStage:assembly.pixhResourceStage,overlayEvidence:overlay,verifiedNative:verifiedNativeBinary,owned}))return invalid("actual-owned-resource-stage-proof-missing");
    const materializer=launcher.materializer,committedGuard=readCommitted("scripts/independent-standalone-network.cjs");
    if(materializer?.schemaVersion!==1||materializer.scope!=="private-development-materializer-not-system-install"||
      materializer.sourceManifestSha256!==launcher.packageManifestSha256||materializer.sourceBinarySha256!==launcher.launcherBinarySha256||
      !Buffer.isBuffer(committedGuard)||committedGuard.length<1||committedGuard.length>1024*1024||
      materializer.guardBytes!==committedGuard.length||materializer.guardSha256!==digest(committedGuard)||
      !Number.isSafeInteger(materializer.manifestBytes)||materializer.manifestBytes<1||materializer.manifestBytes>32*1024*1024||
      materializer.installedFiles!==overlay.files+2+assembly.pixhResourceStage.attributionTextFiles+1+verifiedNpmRuntime.files||
      materializer.installedBytes!==overlay.bytes-verifiedNativeBinary.binary.bytes+verifiedPackagedNative.binary.bytes+materializer.guardBytes+materializer.manifestBytes+assembly.pixhResourceStage.attributionTextBytes+assembly.pixhResourceStage.attributionManifestBytes+verifiedNpmRuntime.bytes||
      materializer.installedBytes>1568*1024*1024||materializer.installCount!==2||
      !["successfulPreLaunchRemoval","reinstallVerified","optOutRefused","arbitraryTargetRefused","occupiedTargetRefused","syntheticProfilePreservedBeforeLaunch","syntheticProfilePreservedAfterLaunch","sourceUnchanged","scratchCleanupIsNotInstaller","actualPrivateDevelopmentMaterializationVerified"].every(k=>materializer[k]===true)||
      materializer.systemInstallationPerformed!==false||materializer.runtimeOutputDeletedToPass!==false||
      materializer.syntheticProfileSha256!==digest(privateMaterializerSentinel)||!sha.test(materializer.syntheticTranscriptBeforeSha256)||!sha.test(materializer.syntheticTranscriptAfterSha256)||
      materializer.originalTranscriptPrefixPreserved!==true||
      !((materializer.runtimeTranscriptEvolution==="unchanged"&&materializer.runtimeTranscriptAddedRecords===0&&materializer.syntheticTranscriptBeforeSha256===materializer.syntheticTranscriptAfterSha256)||
        (materializer.runtimeTranscriptEvolution==="sdk-initial-thinking-metadata-appended"&&materializer.runtimeTranscriptAddedRecords===1&&materializer.syntheticTranscriptBeforeSha256!==materializer.syntheticTranscriptAfterSha256))||
      materializer.postLaunchRemoval!==(launcherAudit.generatedFiles===0?"verified-exact-removal":"refused-unadmitted-runtime-output"))return invalid("actual-private-materializer-proof-missing");
    const stage=assembly.pixhResourceStage;
    // Independently reconstruct the exact manifest admitted by the native
    // private materializer from the physically staged, non-executable rows.
    // Exact original attribution notices are included at 0600; no public identity admitted.
    const stagedRows=new Map(stage.inventory.map(row=>[row.destinationPath,{bytes:row.bytes,sha256:row.sha256,mode:row.category==="verified-runtime"?row.sourceMode:0o600}]));
    if(stagedRows.has("resources/server/independent-standalone-network.cjs")||stagedRows.has("bin/pi-agent-independent-dev"))return invalid("actual-pixh-stage-consumption-proof-missing");
    stagedRows.set("bin/pi-agent-independent-dev",{...verifiedPackagedNative.binary,mode:0o700});
    stagedRows.set("resources/server/independent-standalone-network.cjs",{bytes:committedGuard.length,sha256:digest(committedGuard),mode:0o600});
    const stagedManifest=launcherManifest(stagedRows);
    if(!isDeepStrictEqual(launcher.resourceSource,{scope:"physical-pixh-linux-stage-with-npm-and-notices",resourceInventorySha256:stage.resourceInventorySha256,
      linuxLayoutSha256:stage.linuxLayoutSha256,runtimeFiles:stage.runtimeFiles,runtimeBytes:stage.runtimeBytes,npmFiles:stage.npmFiles,npmBytes:stage.npmBytes,npmArtifactManifestSha256:stage.npmArtifactManifestSha256,npmInventorySha256:stage.npmInventorySha256,noticeFiles:stage.attributionTextFiles+1,
      noticeBytes:stage.attributionTextBytes+stage.attributionManifestBytes,attributionManifestSha256:stage.attributionManifestSha256,stagedMode:0o600,
      noticesInstalled:true,publicIdentityActivated:false})||digest(stagedManifest)!==launcher.packageManifestSha256||
      stagedManifest.length!==materializer.manifestBytes)return invalid("actual-pixh-stage-consumption-proof-missing");
    if(launcher.observedManifestSha256!==launcher.packageManifestSha256)return invalid("actual-packaged-launcher-workbench-proof-missing");
    const deb=launcher.privateDeb,debRows=privateDebInventory(stagedRows,stagedManifest);
    if(deb?.schemaVersion!==1||deb.status!=="verified-actual-private-linux-deb-extraction"||deb.scope!=="private-deb-format-not-system-installer"||
      deb.package!==privateDebIdentity||deb.version!==privateDebVersion||deb.architecture!=="amd64"||deb.dataPath!==privateDebDataPath||
      typeof deb.toolVersion!=="string"||!/^\d+(?:\.\d+)+$/.test(deb.toolVersion)||
      !sha.test(deb.archive?.sha256)||!Number.isSafeInteger(deb.archive?.bytes)||deb.archive.bytes<1||deb.archive.bytes>1664*1024*1024||
      deb.packageManifestSha256!==launcher.packageManifestSha256||deb.files!==materializer.installedFiles||deb.bytes!==materializer.installedBytes||
      deb.directories!==debRows.filter(r=>r.type==="directory").length||deb.dataInventorySha256!==digest(JSON.stringify(debRows))||
      deb.controlSha256!==digest(privateDebControl(deb.bytes))||
      !["actualArchiveBuilt","rootOwnedArchiveEntriesVerified","noMaintainerScripts","exactExtractedBytesVerified","extractionConsumedByMaterializer","originalSourceMovedWithoutCopy","privateArchiveRemoved"].every(k=>deb[k]===true)||
      !["systemInstallationPerformed","publicIdentityActivated","signedVerified"].every(k=>deb[k]===false)||deb.releaseStatus!=="blocked")return invalid("actual-private-deb-extraction-proof-missing");
    const bundle=launcher.privateTauriBundle,bundleRows=privateTauriRows(stagedRows,stagedManifest),
      bundleBytes=bundleRows.reduce((n,r)=>n+r.bytes,0),cliLock=createPrivateTauriCliLock(JSON.parse(readCommitted("package-lock.json"))).lock;
    let directoryMetadata;
    try{directoryMetadata=privateTauriDirectoryProof(bundleRows,bundle?.directoryMetadata?.rows);}catch{return invalid("actual-private-tauri-bundle-proof-missing");}
    if(bundle?.schemaVersion!==1||bundle.status!=="verified-actual-private-tauri-deb-bundle"||bundle.scope!=="tauri-bundle-only-private-development-not-system-install"||
      bundle.package!==tauriPrivatePackage||bundle.product!==tauriPrivateProduct||bundle.version!==tauriPrivateVersion||bundle.identifier!==tauriPrivateIdentifier||
      bundle.architecture!=="amd64"||bundle.toolVersion!=="2.12.1"||bundle.cliLockSha256!==digest(JSON.stringify(cliLock,null,2)+"\n")||
      !sha.test(bundle.cliSha256)||!sha.test(bundle.cliNativeSha256)||!sha.test(bundle.cliTree?.sha256)||!Number.isSafeInteger(bundle.cliTree.files)||bundle.cliTree.files<2||bundle.cliTree.files>2000||!Number.isSafeInteger(bundle.cliTree.bytes)||bundle.cliTree.bytes<1||bundle.cliTree.bytes>128*1024*1024||bundle.configSha256!==digest(JSON.stringify(privateTauriConfig,null,2)+"\n")||
      !sha.test(bundle.archive?.sha256)||!Number.isSafeInteger(bundle.archive?.bytes)||bundle.archive.bytes<1||bundle.archive.bytes>1696*1024*1024||
      !isDeepStrictEqual(bundle.directoryMetadata,directoryMetadata)||bundle.installedSizeKiB!==Math.floor((bundleBytes+directoryMetadata.bytes)/1024)||
      bundle.controlSha256!==digest(privateTauriControl(bundleBytes,directoryMetadata.bytes))||bundle.archiveRowsSha256!==digest(JSON.stringify(bundleRows))||
      bundle.desktopSha256!==digest(privateTauriDesktop)||bundle.iconSha256!==digest(privateTauriIcon)||bundle.files!==bundleRows.filter(r=>r.type==="file").length||
      bundle.bytes!==bundleBytes||bundle.packageManifestSha256!==launcher.packageManifestSha256||
      !["actualTauriBundleBuilt","noNativeRebuild","noBinaryPatching","exactExtractedBytesVerified","archiveModeNormalizationVerified","privateModesRestored","desktopNotRegistered","noMaintainerScripts","extractionConsumedByMaterializer","temporaryBundleRemoved"].every(k=>bundle[k]===true)||
      !["systemInstallationPerformed","publicIdentityActivated","signedVerified"].every(k=>bundle[k]===false)||bundle.releaseStatus!=="blocked")return invalid("actual-private-tauri-bundle-proof-missing");
    const installedNpmProbe={schemaVersion:1,scope:"actual-private-native-installed-npm-offline-cli",packageManifestSha256:launcher.packageManifestSha256,
      npmArtifactManifestSha256:verifiedNpmRuntime.manifestSha256,npmInventorySha256:verifiedNpmRuntime.inventorySha256,npmVersion:verifiedNpmRuntime.npmVersion,
      files:verifiedNpmRuntime.files,bytes:verifiedNpmRuntime.bytes,nodeSha256:verifiedNodeBinary.binary.sha256,installedBytesVerified:true,npmVersionExecuted:true,
      npxVersionExecuted:true,installedFilesUnchanged:true,privateProbeConfigRemoved:true,packageInstallPerformed:false};
    if(!isDeepStrictEqual(installedNpmProbe,launcher.installedNpmProbe)||!isDeepStrictEqual(installedNpmProbe,verifiedNpmRuntime.installedProbe))return invalid("actual-installed-npm-proof-missing");
    if(!verifyOwnedDirectoryMaterializationReceipt({owned,proof:verifiedPackagedNative,source:candidate.source,run,compatibleManifestSha256:launcher.packageManifestSha256,guardBytes:committedGuard}))return invalid("actual-owned-directory-materialization-proof-missing");
    if(!verifyOwnedDirectoryMaterializationReceipt({owned,proof:verifiedPackagedNative,source:candidate.source,run,compatibleManifestSha256:launcher.packageManifestSha256,guardBytes:committedGuard,installedPrompt:true}))return invalid("actual-owned-installed-prompt-proof-missing");
    return {schemaVersion:1,status:"verified-preassembly-relationships-payload-unavailable",scope:"preassembly-gaps-not-payload",source:candidate.source,run,
      producerAttempts:candidate.producerAttempts,platform:candidate.platform,architecture:candidate.architecture,receiptSha256,
      components:{
        nodeExecutable:{transport:"actual-binary-bytes",actualPayloadReadback:true,verifiedOfflineExecution:true,manifestSha256:verifiedNodeBinary.manifestSha256,version:verifiedNodeBinary.version,abi:verifiedNodeBinary.abi,binary:verifiedNodeBinary.binary},
        npmRuntime:{transport:"actual-pinned-node-npm-tree-bytes",actualPayloadReadback:true,proof:verifiedNpmRuntime},
        runtime:{transport:"actual-locked-runtime-package-bytes-and-separate-Node",files:runtime.files.length,bytes:runtime.bytes,node:{bytes:node.staged.bytes,sha256:node.staged.sha256},actualPayloadReadback:true,sdkPackages:verifiedSdkPackages},
        standalone:{transport:"actual-standalone-bytes",files:trace.files.length,bytes:trace.bytes,entry:{bytes:server.bytes,sha256:server.sha256},actualPayloadReadback:true,verifiedLoopbackStartup:true,manifestSha256:verifiedStandalone.manifestSha256,servedAssets:verifiedStandalone.servedAssets,appSessionStartup:appStartup,ownedSdkStartup:owned,ownedSdkSourcePrerequisites:sources,ownedSdkDependencyClosure:dependencies},
        native:{transport:"actual-native-debug-probe-bytes",binarySha256:native.binarySha256,kind:"synthetic-development-debug-probe",actualPayloadReadback:true,manifestSha256:verifiedNativeBinary.manifestSha256,previousRealWebViewProbeVerified:true,nativeExecutionInAssembly:false},
        nonprobeNative:{transport:"actual-independent-nonprobe-development-binary",actualPayloadReadback:true,proof:verifiedNonprobeNative},
        packagedLauncherNative:{transport:"actual-independent-packaged-launcher-rehearsal-binary",actualPayloadReadback:true,proof:verifiedPackagedNative},
        staticPublic:{transport:"actual-partial-asset-bytes",actualPayloadReadback:true,manifestSha256:verifiedAssets.manifestSha256,buildId:verifiedAssets.buildId,static:verifiedAssets.static,public:verifiedAssets.public},
        attribution:{linuxRuntimeNoticeCoverage:linuxRuntimeNoticeCoverage(runtime.files,attribution.sourceAudit?.npm??[],stagedRows),transport:"original-text-bytes",files:verifiedAttribution.textFiles,bytes:verifiedAttribution.totalBytes,actualTextReadback:true,manifestSha256:verifiedAttribution.manifestSha256},
      },
      developmentAssembly:assembly,
      relationships:{sharedOriginalLockedFiles:summarize(shared),committedTraceSources:summarize(tracked),destinationCollisions:{count:collisions.length,unresolved:collisions.filter(x=>x.classification==="unresolved-assembly-order").length,inventorySha256:digest(Buffer.from(JSON.stringify(collisions)))},
        actualByteDestinationOverlap:{count:overlaps.length,identical:overlaps.filter(x=>x.classification.endsWith("and-bytes")||x.classification==="distinct-source-identical-bytes").length,
          sdkRewriteRequiresOverlay:overlaps.filter(x=>x.classification==="verified-sdk-rewrite-requires-overlay").length,
          unresolved:overlaps.filter(x=>x.classification==="unresolved-assembly-order").length,inventorySha256:digest(Buffer.from(JSON.stringify(overlaps))),overlayExecuted:false},
        sameDistributionMetadata:true},
      requiredMissingPayload:[
        "verify-complete-platform-runtime-closure-beyond-admitted-input-recipe","verify-production-runtime-assembly-platform-pruning-and-launcher","release-grade-native-binary-and-transitive-platform-linked-library-audit",
        "complete-production-platform-pruning-and-nested-package-dedupe","verify-release-grade-cross-platform-npm-runtime-and-install-command-policy","integrate-verified-static-public-assets-and-builtin-optional-skills",
        "node-pty-platform-prebuilds-and-native-dependency-inventory","release-grade-packaged-launcher-cross-platform-runtime-integration",
        "assembled-payload-credential-scan-and-app-launch","final-platform-notices-license-review","owner-approved-independent-brand-signing-update-feed","actual-signed-installer-coexistence-updater"],
      payloadVerified:false,installerVerified:false,signingVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  }catch{return invalid("unreadable-preassembly-proof");}
}
