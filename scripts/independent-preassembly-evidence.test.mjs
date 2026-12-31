import {ownedSdkResourceExpectation} from "./owned-sdk-resource-prerequisites.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {deniedProbeCommands,nonprobeCapabilities} from "./independent-native-nonprobe.mjs";
import {packagedCapabilities} from "./independent-packaged-native.mjs";
import {privateMaterializerSentinel,launcherManifest,ownedDirectoryManifest,packagedLaunchProof,packagedPromptLaunchProof,packagedColdLaunchProof} from "./independent-packaged-workbench.mjs";
import {runtimeModuleChecks} from "./independent-runtime-module-probe.mjs";
import {createPrivateTauriCliLock,privateTauriConfig,privateTauriControl,privateTauriDirectoryProof,privateTauriDesktop,privateTauriIcon,privateTauriRows,tauriPrivatePackage,tauriPrivateProduct,tauriPrivateVersion,tauriPrivateIdentifier} from "./pixh-private-tauri-bundle.mjs";
import {privateDebControl,privateDebIdentity,privateDebInventory,privateDebDataPath,privateDebVersion} from "./pixh-private-deb.mjs";
import {deriveOwnedResourceStageInventory,reconstructOwnedStagePlan} from "./independent-development-assembly.mjs";
import {mappedResourcePath,projectPixhHelperMetadata} from "./pixh-resource-stage.mjs";
import {pixhPlatformResources,pixhResourceLayoutSha256} from "./pixh-resource-layout.mjs";
import { createCommittedBlobReader,createPreassemblyEvidence } from "./independent-preassembly-evidence.mjs";
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
const file=b=>({bytes:b.length,sha256:sha(b)});
const helperTemplate=readFileSync(new URL("../desktop/server-helper-Info.plist",import.meta.url));
const helperProjection=projectPixhHelperMetadata(helperTemplate);
const componentEvidence=readFileSync(new URL("../src-tauri/resources/component-versions.json",import.meta.url));
function fixture(){
  const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)},run={runId:"123",attempt:"2"};
  const common={source,candidateRun:{runId:"123",attempt:"1"},licenseStatus:"unverified",releaseStatus:"blocked"};
  const digest=file(Buffer.from("same locked bytes")),changed={bytes:4127,sha256:"016810de9087074b501a5b843ba13920e1cf966633672095d136944a26b100f5"},committed=Buffer.from("exact committed blob"),guard=Buffer.from("exact committed network guard");
  const sdk="node_modules/@earendil-works/pi-coding-agent/package.json",jiti="node_modules/jiti/index.js";
  const runtimeMetadata={node:{version:"22.19.0",notices:[]},npm:{packages:[{version:"10.9.3"}],omitted:[]}};
  const receipts={attribution:"c".repeat(64),runtime:"d".repeat(64),trace:"e".repeat(64),native:"f".repeat(64)};
  const native={...common,binarySha256:"9".repeat(64),binaryPayload:{manifestSha256:"3".repeat(64),binarySha256:"9".repeat(64),bytes:128},nonprobePayload:{manifestSha256:"a".repeat(64),binarySha256:"b".repeat(64),bytes:100},packagedPayloadVerified:false,signedVerified:false};
  const runtime={...common,runtime:runtimeMetadata,nodeBinaryPayload:{manifestSha256:"6".repeat(64),binarySha256:digest.sha256,bytes:digest.bytes,version:"22.19.0"},packages:[{path:"@earendil-works/pi-coding-agent"},{path:"jiti"}],bytes:changed.bytes+2*digest.bytes,files:[{path:`resources/server/${sdk}`,sourcePath:sdk,original:digest,staged:changed,transform:"sdk-bundle-entry-rewrite"},{path:`resources/server/${jiti}`,sourcePath:jiti,original:digest,staged:digest,transform:null},{path:"resources/node/node",sourcePath:"node-distribution/executable",original:digest,staged:digest,transform:null}]};
  runtime.sdkPackagePayload={manifestSha256:"1".repeat(64),inventorySha256:"0".repeat(64),files:2,bytes:changed.bytes+digest.bytes};
  const npmInventory=["bin/npm-cli.js","bin/npx-cli.js","package.json"].map(path=>({path,...digest}));
  runtime.npmRuntimePayload={manifestSha256:"a".repeat(64),inventorySha256:sha(JSON.stringify(npmInventory)),npmVersion:"10.9.3",files:npmInventory.length,bytes:npmInventory.reduce((n,r)=>n+r.bytes,0)};
  const verifiedNpmRuntime={schemaVersion:1,status:"verified-actual-pinned-npm-runtime-offline-cli",scope:"actual-pinned-node-npm-runtime-bytes-not-installer",
    ...common,...runtime.npmRuntimePayload,inventory:npmInventory,nodeVersion:"22.19.0",packageCount:1,npmAuditSha256:sha(JSON.stringify(runtimeMetadata.npm)),actualBytesVerified:true,
    trustedPinnedDistributionMatched:true,npmVersionExecuted:true,npxVersionExecuted:true,privateCopyRemoved:true,packageInstallPerformed:false,materializedInNativePackage:true};
  const verifiedSdkPackages={status:"verified-actual-sdk-runtime-package-byte-readback",...common,...runtime.sdkPackagePayload,
    platform:"linux",architecture:"x64",packages:2,originalSdkManifestVerified:true,exactSdkRewriteVerified:true,prohibitedContentFindings:0,
    mergedIntoExecutableAssembly:false,payloadVerified:false};
  const trace={...common,bytes:3*digest.bytes+committed.length,standalonePayload:{manifestSha256:"5".repeat(64),traceInventorySha256:"4".repeat(64)},webAssets:{buildId:"fixture",manifestSha256:"7".repeat(64),files:3,bytes:30},files:[{path:"server.js",sourcePath:null,origin:"next-generated-standalone-entry",...digest},{path:sdk,sourcePath:sdk,origin:"locked-local-package-copy",...digest},{path:jiti,sourcePath:jiti,origin:"locked-local-package-copy",...digest},{path:"package.json",sourcePath:"package.json",origin:"tracked-project-source-copy",...file(committed)}]};
  for(const [path,hash] of [["node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js","a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f"],["node_modules/@earendil-works/pi-agent-core/dist/agent.js","f45ae001e2b14fced8ae151f0a00303b5fbdb5fc4b25418d45de6a5546f48a8c"]]){
    trace.files.push({path,sourcePath:path,origin:"locked-local-package-copy",bytes:100,sha256:hash});trace.bytes+=100;
  }
  const attribution={...common,runtime:runtimeMetadata,files:[{path:`texts/${digest.sha256}.txt`,...digest}]};
  const candidate={evidenceStatus:"verified-same-run-development-receipts",source,runId:run.runId,platform:"linux",architecture:"x64",producerAttempts:[],nativeBinarySha256:native.binarySha256,licenseStatus:"unverified",releaseStatus:"blocked"};
  const verifiedAttribution={artifactStatus:"verified-source-candidate",source,manifestSha256:receipts.attribution,textFiles:1,totalBytes:digest.bytes};
  const verifiedAssets={status:"verified-actual-static-public-byte-readback",source,candidateRun:trace.candidateRun,manifestSha256:trace.webAssets.manifestSha256,buildId:"fixture",static:{files:2,bytes:20},public:{files:1,bytes:10},partialAssetPayloadVerified:true,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const verifiedNodeBinary={status:"verified-actual-node-binary-offline-execution",source,candidateRun:runtime.candidateRun,manifestSha256:runtime.nodeBinaryPayload.manifestSha256,platform:"linux",architecture:"x64",version:"22.19.0",abi:"127",binary:digest,
    trustedPinnedDistributionMatched:true,actualNodeExecutableVerified:true,offlineBuiltinProbeVerified:true,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const verifiedNativeBinary={status:"verified-actual-native-development-probe-bytes",source,candidateRun:native.candidateRun,identifier:"com.ojbkxc.pi-agent-independent-dev",manifestSha256:native.binaryPayload.manifestSha256,binary:{bytes:128,sha256:native.binarySha256},
    nativeProbeBytesVerified:true,previousRealWebViewProbeVerified:true,nativeExecutionInAssembly:false,packagedPayloadVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const verifiedNonprobeNative={status:"verified-actual-independent-nonprobe-native-byte-readback",source,candidateRun:native.candidateRun,identifier:"com.ojbkxc.pi-agent-independent-dev",
    manifestSha256:native.nonprobePayload.manifestSha256,binary:{bytes:100,sha256:native.nonprobePayload.binarySha256},actualNonprobeBytesVerified:true,executedInCombinedLayout:false,
    capabilities:nonprobeCapabilities,graph:{buildFeatures:[],teamStoreResolved:false,teamStoreCompilerArtifact:false},ipc:{deniedCommands:deniedProbeCommands,explicitOptInsSet:true,actualWebView:true,cleanExit:true},
    packagedPayloadVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const developmentAssembly={status:"verified-partial-development-assembly-byte-boundary",source,readbackRun:run,identifier:verifiedNativeBinary.identifier,files:trace.files.length+2,bytes:trace.bytes+128+digest.bytes,layoutInventorySha256:"2".repeat(64),nativeProbeSha256:native.binarySha256,nodeSha256:digest.sha256,standaloneManifestSha256:trace.standalonePayload.manifestSha256,staticPublicManifestSha256:verifiedAssets.manifestSha256,
    verifiedLoopbackStartup:true,verifiedUnchangedAfterStartup:true,nativeProbeNonExecutable:true,nodeOwnerExecutable:true,nativeExecutionInAssembly:false,payloadVerified:false,installerVerified:false,signedVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const overlayRows=trace.files.map(row=>({path:"resources/server/"+row.path,bytes:row.path===sdk?changed.bytes:row.bytes,sha256:row.path===sdk?changed.sha256:row.sha256,mode:0o600}));
  overlayRows.push({path:"development-only/native-probe/pi-agent-desktop",...verifiedNativeBinary.binary,mode:0o600},{path:"resources/node/node",...digest,mode:0o700});
  overlayRows.sort((a,b)=>a.path<b.path?-1:1);
  developmentAssembly.runtimeOverlay={schemaVersion:1,status:"verified-runtime-package-overlay-before-execution",baseLayoutSha256:developmentAssembly.layoutInventorySha256,
    runtimePackageManifestSha256:verifiedSdkPackages.manifestSha256,runtimePackageInventorySha256:verifiedSdkPackages.inventorySha256,overlayLayoutSha256:sha(JSON.stringify(overlayRows)),
    files:developmentAssembly.files,bytes:developmentAssembly.bytes+changed.bytes-digest.bytes,added:0,deduplicated:1,rewritten:1,unknownConflicts:0,baseUnchanged:true,artifactUnchangedAfterExecution:true,packagedPayloadVerified:false,releaseStatus:"blocked"};
  developmentAssembly.developmentPackage={schemaVersion:1,status:"verified-actual-development-package-directory",scope:"development-directory-not-installer",identifier:developmentAssembly.identifier,source,readbackRun:run,
    baseLayoutSha256:developmentAssembly.layoutInventorySha256,overlayLayoutSha256:developmentAssembly.runtimeOverlay.overlayLayoutSha256,manifestSha256:"a".repeat(64),inventorySha256:"b".repeat(64),
    files:developmentAssembly.runtimeOverlay.files,resourceFiles:developmentAssembly.runtimeOverlay.files-1,resourceBytes:developmentAssembly.runtimeOverlay.bytes-verifiedNativeBinary.binary.bytes,
    bytes:developmentAssembly.runtimeOverlay.bytes-verifiedNativeBinary.binary.bytes+verifiedNonprobeNative.binary.bytes,
    nonprobeManifestSha256:verifiedNonprobeNative.manifestSha256,nonprobeBinarySha256:verifiedNonprobeNative.binary.sha256,nodeSha256:developmentAssembly.nodeSha256,
    resourcesTransferredWithoutCopy:true,prohibitedResourceFindings:0,probeBinaryIncluded:false,distributionMode:"external-local-development-server-only",
    resourcesReturnedToExecutionClone:true,immutableSourceUnchanged:true,nonprobeArtifactUnchanged:true,temporaryPackageRemoved:true,relocatedNativeAclDenialVerified:true,relocatedNativeCleanExit:true,
    actualInstallationPerformed:false,installerVerified:false,signedVerified:false,updateFeedConfigured:false,packagedLauncherVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  developmentAssembly.dynamicModules={schemaVersion:1,status:"verified-actual-local-runtime-module-imports",overlayLayoutSha256:developmentAssembly.runtimeOverlay.overlayLayoutSha256,
    checks:runtimeModuleChecks,providerCalls:false,modelCalls:false,wasmExecution:false,cleanExit:true,payloadVerified:false,releaseStatus:"blocked"};
  developmentAssembly.executionClone={schemaVersion:1,scope:"disposable-execution-copy-not-admitted-payload",preLaunchLayoutSha256:developmentAssembly.runtimeOverlay.overlayLayoutSha256,
    admittedSourceUnchanged:true,admittedExecutionFilesUnchanged:true,generatedFiles:1,generatedBytes:2,outputInventorySha256:"c".repeat(64),
    categories:{"next-cache":1,"dependency-cache":0,"other-isolated-server-output":0},prohibitedContentFindings:0,generatedOutputAdmittedAsPayload:false};
  developmentAssembly.combinedWorkbench={schemaVersion:1,status:"verified-real-independent-debug-workbench",identifier:developmentAssembly.identifier,port:30142,
    nativeSha256:developmentAssembly.nativeProbeSha256,nodeSha256:developmentAssembly.nodeSha256,ownLoopbackIdentity:true,actualProductionAssets:true,
    actualNativeSidebarComposerHistory:true,syntheticReadOnlySession:true,updateDenied:true,cleanExit:true,packagedNativeServerLaunchVerified:false,installerVerified:false,releaseStatus:"blocked"};
  const verifiedPackagedNative={status:"verified-actual-packaged-launcher-byte-readback",source,candidateRun:native.candidateRun,identifier:developmentAssembly.identifier,
    manifestSha256:"e".repeat(64),binary:{bytes:192,sha256:"f".repeat(64)},capabilities:packagedCapabilities,graph:{buildFeatures:["independent-packaged-launch-rehearsal"],teamStoreResolved:false,launcherResolved:true,actualBinaryCompilerArtifact:true},
    installerVerified:false,signedVerified:false,releaseStatus:"blocked"};
  developmentAssembly.packagedLauncher={schemaVersion:1,status:"verified-real-app-owned-independent-development-workbench",source,readbackRun:run,identifier:developmentAssembly.identifier,port:30142,
    overlayLayoutSha256:developmentAssembly.runtimeOverlay.overlayLayoutSha256,launcherManifestSha256:verifiedPackagedNative.manifestSha256,launcherBinarySha256:verifiedPackagedNative.binary.sha256,
    nodeSha256:developmentAssembly.nodeSha256,packageManifestSha256:"9".repeat(64),receiptObserver:"dedicated-packaged-read-only-ipc",observerAdmitted:true,actualOwnedChild:true,ownLoopbackIdentity:true,actualProductionAssets:true,actualNativeSidebarComposerHistory:true,
    syntheticReadOnlySession:true,updateDenied:true,cleanNativeExit:true,ownedChildReaped:true,portReleased:true,lockReleased:true,immutableSourceUnchanged:true,
    probeBinaryIncluded:false,actualInstallationPerformed:false,signedVerified:false,installerVerified:false,releaseStatus:"blocked",
    byteAudit:{...developmentAssembly.executionClone,preLaunchLayoutSha256:"9".repeat(64)}};
  developmentAssembly.packagedLauncher.materializer={schemaVersion:1,scope:"private-development-materializer-not-system-install",
    sourceManifestSha256:developmentAssembly.packagedLauncher.packageManifestSha256,sourceBinarySha256:verifiedPackagedNative.binary.sha256,
    guardBytes:guard.length,guardSha256:sha(guard),manifestBytes:123,installedFiles:developmentAssembly.runtimeOverlay.files+2,
    installedBytes:developmentAssembly.runtimeOverlay.bytes-verifiedNativeBinary.binary.bytes+verifiedPackagedNative.binary.bytes+guard.length+123,
    installCount:2,successfulPreLaunchRemoval:true,reinstallVerified:true,optOutRefused:true,arbitraryTargetRefused:true,occupiedTargetRefused:true,
    syntheticProfileSha256:sha(privateMaterializerSentinel),syntheticTranscriptBeforeSha256:"7".repeat(64),syntheticTranscriptAfterSha256:"8".repeat(64),
    runtimeTranscriptEvolution:"sdk-initial-thinking-metadata-appended",runtimeTranscriptAddedRecords:1,originalTranscriptPrefixPreserved:true,syntheticProfilePreservedBeforeLaunch:true,syntheticProfilePreservedAfterLaunch:true,
    postLaunchRemoval:"refused-unadmitted-runtime-output",runtimeOutputDeletedToPass:false,sourceUnchanged:true,scratchCleanupIsNotInstaller:true,
    actualPrivateDevelopmentMaterializationVerified:true,systemInstallationPerformed:false};
  const resources=pixhPlatformResources("linux"),stagedRuntime=new Map(runtime.files.map(row=>[row.path,row.staged]));
  const inventory=trace.files.map(row=>{
    const path="resources/server/"+row.path;
    return {category:"verified-runtime",sourcePath:path,stagePath:mappedResourcePath(path,resources),destinationPath:path,
      ...(stagedRuntime.get(path)??{bytes:row.bytes,sha256:row.sha256}),sourceMode:0o600,stagedMode:0o600};
  });
  inventory.push({category:"verified-runtime",sourcePath:"resources/node/node",stagePath:mappedResourcePath("resources/node/node",resources),destinationPath:"resources/node/node",...digest,sourceMode:0o700,stagedMode:0o600});
  for(const row of npmInventory){
    const path="resources/node/node_modules/npm/"+row.path;
    inventory.push({category:"verified-npm-runtime",sourcePath:path,stagePath:mappedResourcePath(path,resources),destinationPath:path,
      bytes:row.bytes,sha256:row.sha256,sourceMode:0o600,stagedMode:0o600});
  }
  inventory.push({category:"verified-attribution",sourcePath:"attribution/manifest.json",stagePath:mappedResourcePath("resources/notices/source-attribution-manifest.json",resources),destinationPath:"resources/notices/source-attribution-manifest.json",
    bytes:93,sha256:verifiedAttribution.manifestSha256,sourceMode:0o600,stagedMode:0o600});
  inventory.push({category:"verified-attribution",sourcePath:`attribution/texts/${digest.sha256}.txt`,stagePath:mappedResourcePath(`resources/notices/texts/${digest.sha256}.txt`,resources),destinationPath:`resources/notices/texts/${digest.sha256}.txt`,...digest,sourceMode:0o600,stagedMode:0o600});
  inventory.sort((a,b)=>a.stagePath<b.stagePath?-1:a.stagePath>b.stagePath?1:0);
  const inventoryBytes=Buffer.from(JSON.stringify(inventory)+"\n");
  developmentAssembly.pixhResourceStage={schemaVersion:1,status:"verified-actual-pixh-private-resource-stage",scope:"linux-x64-resources-and-macos-plist-only-not-installer",
    source,readbackRun:run,overlayLayoutSha256:developmentAssembly.runtimeOverlay.overlayLayoutSha256,linuxLayoutSha256:pixhResourceLayoutSha256("linux"),macLayoutSha256:pixhResourceLayoutSha256("macos"),
    resourceInventorySha256:sha(inventoryBytes),resourceInventoryBytes:inventoryBytes.length,inventory,resourceFiles:inventory.length,resourceBytes:inventory.reduce((n,r)=>n+r.bytes,0),
    runtimeFiles:developmentAssembly.runtimeOverlay.files-1,runtimeBytes:developmentAssembly.runtimeOverlay.bytes-verifiedNativeBinary.binary.bytes,npmFiles:verifiedNpmRuntime.files,npmBytes:verifiedNpmRuntime.bytes,npmArtifactManifestSha256:verifiedNpmRuntime.manifestSha256,npmInventorySha256:verifiedNpmRuntime.inventorySha256,actualNodeSha256:digest.sha256,
    attributionManifestSha256:verifiedAttribution.manifestSha256,attributionManifestBytes:93,attributionTextFiles:1,attributionTextBytes:digest.bytes,
    compatibleComponentEvidence:{path:"rehearsal-evidence/compatible-component-versions.json",...file(componentEvidence),mode:0o600,sourcePath:"src-tauri/resources/component-versions.json",sourceSha256:sha(componentEvidence),publicComponentManifestProduced:false},
    macHelperMetadata:{path:"macos-metadata-only/resources/pixh-candidate/PIXH Server.app/Contents/Info.plist",...file(helperProjection),mode:0o600,templatePath:"desktop/server-helper-Info.plist",templateSha256:sha(helperTemplate),identifier:"com.ojbkxc.pixh",bundleName:"PIXH Server",executableField:"node",versionPlaceholder:"0.0.0",actualPlistParsed:true,executablePresent:false,npmPresent:false},
    stagedNonExecutable:true,ownershipVerified:true,privateDirectoryModesVerified:true,noAliasedFiles:true,exactStageReadbackVerified:true,runtimeResourceScanVerified:true,immutableSourceUnchanged:true,
    attributionArtifactUnchanged:true,temporaryStageRemoved:true,nativePublicBinaryPresent:false,npmRuntimeStaged:true,publicVersionSelected:false,windowsPayloadStaged:false,macosPayloadStaged:false,
    publicPayloadVerified:false,installerVerified:false,signedVerified:false,updateFeedConfigured:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  const stage=developmentAssembly.pixhResourceStage,launcher=developmentAssembly.packagedLauncher;
  launcher.resourceSource={scope:"physical-pixh-linux-stage-with-npm-and-notices",resourceInventorySha256:stage.resourceInventorySha256,
    linuxLayoutSha256:stage.linuxLayoutSha256,runtimeFiles:stage.runtimeFiles,runtimeBytes:stage.runtimeBytes,npmFiles:stage.npmFiles,npmBytes:stage.npmBytes,npmArtifactManifestSha256:stage.npmArtifactManifestSha256,npmInventorySha256:stage.npmInventorySha256,noticeFiles:stage.attributionTextFiles+1,noticeBytes:stage.attributionTextBytes+stage.attributionManifestBytes,attributionManifestSha256:stage.attributionManifestSha256,stagedMode:0o600,noticesInstalled:true,publicIdentityActivated:false};
  const mapped=new Map(stage.inventory.map(r=>[r.destinationPath,{bytes:r.bytes,sha256:r.sha256,mode:r.category==="verified-runtime"?r.sourceMode:0o600}]));
  mapped.set("bin/pi-agent-independent-dev",{...verifiedPackagedNative.binary,mode:0o700});
  mapped.set("resources/server/independent-standalone-network.cjs",{...file(guard),mode:0o600});
  const physicalManifest=launcherManifest(mapped);
  launcher.packageManifestSha256=sha(physicalManifest);launcher.byteAudit.preLaunchLayoutSha256=launcher.packageManifestSha256;
  launcher.materializer.sourceManifestSha256=launcher.packageManifestSha256;
  launcher.materializer.installedFiles+=stage.attributionTextFiles+1+stage.npmFiles;
  launcher.materializer.installedBytes+=physicalManifest.length-launcher.materializer.manifestBytes+stage.attributionTextBytes+stage.attributionManifestBytes+stage.npmBytes;
  launcher.materializer.manifestBytes=physicalManifest.length;
  const debRows=privateDebInventory(mapped,physicalManifest);
  launcher.privateDeb={schemaVersion:1,status:"verified-actual-private-linux-deb-extraction",scope:"private-deb-format-not-system-installer",
    package:privateDebIdentity,version:privateDebVersion,architecture:"amd64",dataPath:privateDebDataPath,toolVersion:"1.22.22",
    archive:{bytes:1000,sha256:"c".repeat(64)},controlSha256:sha(privateDebControl(launcher.materializer.installedBytes)),
    dataInventorySha256:sha(JSON.stringify(debRows)),files:launcher.materializer.installedFiles,directories:debRows.filter(r=>r.type==="directory").length,
    bytes:launcher.materializer.installedBytes,packageManifestSha256:launcher.packageManifestSha256,actualArchiveBuilt:true,rootOwnedArchiveEntriesVerified:true,
    noMaintainerScripts:true,exactExtractedBytesVerified:true,extractionConsumedByMaterializer:true,originalSourceMovedWithoutCopy:true,privateArchiveRemoved:true,
    systemInstallationPerformed:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked"};
  const bundleRows=privateTauriRows(mapped,physicalManifest),bundleBytes=bundleRows.reduce((n,r)=>n+r.bytes,0),
    cliLock=createPrivateTauriCliLock(JSON.parse(readFileSync(new URL("../package-lock.json",import.meta.url)))).lock,
    directoryMetadata=privateTauriDirectoryProof(bundleRows,[{path:".",bytes:4096},...bundleRows.filter(r=>r.type==="directory").map(r=>({path:r.path,bytes:4096}))]);
  launcher.privateTauriBundle={schemaVersion:1,status:"verified-actual-private-tauri-deb-bundle",scope:"tauri-bundle-only-private-development-not-system-install",package:tauriPrivatePackage,product:tauriPrivateProduct,
    version:tauriPrivateVersion,identifier:tauriPrivateIdentifier,architecture:"amd64",toolVersion:"2.12.1",cliLockSha256:sha(JSON.stringify(cliLock,null,2)+"\n"),cliSha256:"a".repeat(64),cliNativeSha256:"b".repeat(64),cliTree:{files:10,bytes:1000,sha256:"c".repeat(64)},
    configSha256:sha(JSON.stringify(privateTauriConfig,null,2)+"\n"),archive:{bytes:1000,sha256:"c".repeat(64)},controlSha256:sha(privateTauriControl(bundleBytes,directoryMetadata.bytes)),directoryMetadata,installedSizeKiB:Math.floor((bundleBytes+directoryMetadata.bytes)/1024),
    archiveRowsSha256:sha(JSON.stringify(bundleRows)),desktopSha256:sha(privateTauriDesktop),iconSha256:sha(privateTauriIcon),files:bundleRows.filter(r=>r.type==="file").length,bytes:bundleBytes,
    packageManifestSha256:launcher.packageManifestSha256,actualTauriBundleBuilt:true,noNativeRebuild:true,noBinaryPatching:true,exactExtractedBytesVerified:true,archiveModeNormalizationVerified:true,
    privateModesRestored:true,desktopNotRegistered:true,noMaintainerScripts:true,extractionConsumedByMaterializer:true,temporaryBundleRemoved:true,systemInstallationPerformed:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked"};
  launcher.installedNpmProbe={schemaVersion:1,scope:"actual-private-native-installed-npm-offline-cli",packageManifestSha256:launcher.packageManifestSha256,
    npmArtifactManifestSha256:verifiedNpmRuntime.manifestSha256,npmInventorySha256:verifiedNpmRuntime.inventorySha256,npmVersion:verifiedNpmRuntime.npmVersion,
    files:verifiedNpmRuntime.files,bytes:verifiedNpmRuntime.bytes,nodeSha256:verifiedNodeBinary.binary.sha256,installedBytesVerified:true,npmVersionExecuted:true,
    npxVersionExecuted:true,installedFilesUnchanged:true,privateProbeConfigRemoved:true,packageInstallPerformed:false};
  verifiedNpmRuntime.installedProbe=structuredClone(launcher.installedNpmProbe);
  const verifiedStandalone={developmentAssembly,status:"verified-actual-standalone-bytes-loopback-runtime",source,candidateRun:trace.candidateRun,platform:"linux",architecture:"x64",actualStandaloneBytesVerified:true,runtimeStartupVerified:true,payloadVerified:false,releaseStatus:"blocked",licenseStatus:"unverified",
    manifestSha256:trace.standalonePayload.manifestSha256,traceInventorySha256:trace.standalonePayload.traceInventorySha256,bytes:trace.bytes,files:trace.files.length,nodeManifestSha256:verifiedNodeBinary.manifestSha256,nodeSha256:verifiedNodeBinary.binary.sha256,staticPublicManifestSha256:verifiedAssets.manifestSha256,
    identity:"verified-own-child",compiledIndependentUpdate:"denied-stable-feed",servedAssets:[{kind:"static",...digest},{kind:"public",...digest}],appSessionStartup:{schemaVersion:1,status:"verified-real-compatible-app-session-startup",factory:"pi-compatible-packaged-sdk",freshSessions:2,defaultScopePinVerified:true,explicitModelClampVerified:true,liveStateVerified:true,noActiveTools:true,providerTrapConnections:0,providerTrapRequests:0,persistedTranscripts:0,settingsUnchanged:true,modelsUnchanged:true,ownedSdkFactoryVerified:false,productionExecutionAuthorized:false}};
  // Explicit synthetic aggregate-evidence shapes: no real startup claim.
  const sources={scope:"owned-sdk-unbundled-source-prerequisites-not-executable",sdkVersion:"1.10.0",defaultEntry:"compatible-bundle",rawFiles:1077,rawBytes:10204552,rawInventorySha256:"b96591e37b1cdeb1cb8d35acb992815a4e6eee619dbb9861c2066246375d87d7",distFiles:1170,distBytes:20474945,distInventorySha256:"6493599d44ee4ebe24da2952c4ec834573e6410ebfc3794985e01b01f6e2c6b8",resources:structuredClone(ownedSdkResourceExpectation),ownedSdkExecutionVerified:false,productionExecutionAuthorized:false};
  runtime.ownedSdkSourcePrerequisites=sources;verifiedSdkPackages.ownedSdkSourcePrerequisites=sources;verifiedStandalone.ownedSdkSourcePrerequisites=sources;
  const deps={schemaVersion:1,scope:"locked-owned-sdk-package-closure-not-execution",roots:["@earendil-works/pi-ai","@earendil-works/pi-coding-agent"],packages:2,files:2,bytes:20,packageInventorySha256:"a".repeat(64),edgeInventorySha256:"b".repeat(64),sourceInventorySha256:"c".repeat(64),absentOptional:[],missingRequired:0,completeFutureDynamicClosure:false,productionExecutionAuthorized:false};
  runtime.ownedSdkDependencyClosure=deps;verifiedSdkPackages.ownedSdkDependencyClosure=deps;verifiedStandalone.ownedSdkDependencyClosure=deps;

  const coding="node_modules/@earendil-works/pi-coding-agent/",core="node_modules/@earendil-works/pi-agent-core/",ai="node_modules/@earendil-works/pi-ai/",prefix="resources/server/";
  const row=(path,before,owned)=>({path:prefix+path,before:{bytes:100,sha256:before,mode:0o600},owned:{bytes:110,sha256:owned,mode:0o600}});
  verifiedStandalone.ownedSdkStartup={schemaVersion:1,status:"verified-private-owned-sdk-app-startup",baseLayoutSha256:developmentAssembly.runtimeOverlay.overlayLayoutSha256,ownedLayoutSha256:"a".repeat(64),restoredLayoutSha256:developmentAssembly.runtimeOverlay.overlayLayoutSha256,
    changed:[{path:prefix+coding+"package.json",before:{...changed,mode:0o600},owned:{bytes:100,sha256:"ab92bd8e2927d7e19cae49ab1193430cf8482f924b08aa6f2b670f9d79bfdd7f",mode:0o600}},
      row(coding+"dist/core/agent-session.js","a0468f1cd0ac56c235df4b88d57771c24b44f0088aca2b4c5c1ba7ec1a30496f","3012e5881365d858c7df32953b8cd2e39aa5557bf75fb296b411082c73bbde8a"),
      row(core+"dist/agent.js","f45ae001e2b14fced8ae151f0a00303b5fbdb5fc4b25418d45de6a5546f48a8c","8508f8537b61ac010abda5c136a01350f9d1c6e09715afb1f813007e78c65242")],
    appSessionStartup:{...verifiedStandalone.appSessionStartup,status:"verified-real-owned-app-session-startup",factory:"owned-pinned-unbundled-sdk",ownedSdkFactoryVerified:true},
    observedClosure:{resolvedFiles:10,loadedFiles:8,requiredLoaded:[coding+"dist/index.js",coding+"dist/core/sdk.js",coding+"dist/core/agent-session.js",coding+"dist/core/agent-session-services.js",core+"dist/index.js",core+"dist/agent.js",ai+"dist/index.js"],inventorySha256:"b".repeat(64),rejected:0,completeFutureDynamicClosure:false},
    generatedOutputs:{files:0,bytes:0,inventorySha256:"c".repeat(64),removedAfterReap:true},ownedCloneRestored:true,immutableSourceUnchanged:true,productionExecutionAuthorized:false};
  verifiedStandalone.ownedSdkStartup.ownedPromptExecution={schemaVersion:1,status:"verified-private-owned-sdk-loopback-run",ownedLayoutSha256:verifiedStandalone.ownedSdkStartup.ownedLayoutSha256,
    appPrompt:{schemaVersion:1,status:"verified-real-owned-app-loopback-prompt",factory:"owned-pinned-unbundled-sdk",fixedPromptSha256:"a22dc011e0f2248b36a18e7ee50061c229c9864b150b1209d1697198f084e0a4",fixedReplySha256:"d2e5ae1be7e5eab1d235745f1f4a30ae0d848f09d69cfd590c3d70e41e81c022",providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,streamedTextDeltas:2,assistantStopReason:"stop",usage:{input:11,output:3,totalTokens:14},agentSettled:true,promptDone:true,idleStateVerified:true,persistedTranscripts:1,transcriptSha256:"d".repeat(64),productionExecutionAuthorized:false,externalProviderCalls:0},
    coldReadback:{schemaVersion:1,status:"verified-real-owned-app-cold-readback",readOnly:true,verifiedMessages:2,persistedTranscripts:1,transcriptSha256:"d".repeat(64),entryIdsSha256:"e".repeat(64),leafIdSha256:"f".repeat(64),noLiveWrapper:true,noPendingInputs:true,noAdditionalProviderCalls:true,providerRequests:1,providerConnections:1,settingsUnchanged:true,modelsUnchanged:true,productionExecutionAuthorized:false,firstChildReaped:true,secondChildReaped:true,freshInstanceVerified:true},
    coldReadbackClosure:{resolvedFiles:10,loadedFiles:8,inventorySha256:"b".repeat(64),rejected:0,completeFutureDynamicClosure:false},
    observedClosure:{resolvedFiles:11,loadedFiles:10,requiredLoaded:[...verifiedStandalone.ownedSdkStartup.observedClosure.requiredLoaded,ai+"dist/api/openai-completions.js","node_modules/openai/index.mjs"],inventorySha256:"a".repeat(64),rejected:0,completeFutureDynamicClosure:false},generatedOutputs:{files:0,bytes:0,inventorySha256:"c".repeat(64),removedAfterReap:true},separateFreshProfile:true,productionExecutionAuthorized:false};
  Object.assign(launcher,packagedLaunchProof(launcher.packageManifestSha256,false));
  const owned=verifiedStandalone.ownedSdkStartup,ownedRows=overlayRows.map(row=>{const change=owned.changed.find(c=>c.path===row.path);return change?{path:row.path,...change.owned}:row;});
  owned.ownedLayoutSha256=sha(JSON.stringify(ownedRows));owned.ownedPromptExecution.ownedLayoutSha256=owned.ownedLayoutSha256;
  const planArgs={compatibleStage:stage,overlayEvidence:developmentAssembly.runtimeOverlay,verifiedNative:verifiedNativeBinary,owned};
  const plan=reconstructOwnedStagePlan(planArgs),expectedStage=deriveOwnedResourceStageInventory({...planArgs,plan});
  const physicalStage={...structuredClone(stage)};
  for(const key of ["overlayLayoutSha256","resourceInventorySha256","resourceInventoryBytes","inventory","resourceFiles","resourceBytes","runtimeFiles","runtimeBytes"])physicalStage[key]=structuredClone(expectedStage[key]);
  owned.ownedResourceStage={schemaVersion:1,status:"verified-actual-private-owned-resource-stage",scope:"owned-layout-physical-resources-not-installed",baseLayoutSha256:owned.baseLayoutSha256,ownedLayoutSha256:owned.ownedLayoutSha256,
    promptTranscriptSha256:owned.ownedPromptExecution.appPrompt.transcriptSha256,actualLiveStageVerified:true,stagedAfterColdReadback:true,productionExecutionAuthorized:false,materializerInvoked:true,physicalStage};
  const ownedManifest=ownedDirectoryManifest({inventory:physicalStage.inventory,proof:verifiedPackagedNative,guardBytes:guard,compatibleManifestSha256:launcher.packageManifestSha256});
  owned.ownedDirectoryMaterialization={schemaVersion:2,status:"verified-actual-private-owned-directory-launch",scope:"owned-private-directory-install-launch-remove-rehearsal",variant:"owned-pinned-unbundled-sdk",source,readbackRun:run,
    baseLayoutSha256:owned.baseLayoutSha256,ownedLayoutSha256:owned.ownedLayoutSha256,ownedResourceInventorySha256:physicalStage.resourceInventorySha256,promptTranscriptSha256:owned.ownedResourceStage.promptTranscriptSha256,
    compatibleManifestSha256:launcher.packageManifestSha256,ownedManifestSha256:ownedManifest.manifestSha256,manifestBytes:ownedManifest.manifestBytes,installedFiles:ownedManifest.installedFiles,installedBytes:ownedManifest.installedBytes,sourceLauncherSha256:verifiedPackagedNative.binary.sha256,guardSha256:sha(guard),guardBytes:guard.length,
    sourceStageLiveVerified:true,installedExactBytesModesVerified:true,installedNonAliased:true,wrongCompatibleManifestRefused:true,wrongSourceRefused:true,optOutRefused:true,arbitraryTargetRefused:true,occupiedTargetRefused:true,
    syntheticProfileSha256:sha(privateMaterializerSentinel),syntheticProfilePreserved:true,syntheticTranscriptBeforeSha256:"a".repeat(64),syntheticTranscriptAfterSha256:"b".repeat(64),runtimeTranscriptEvolution:"sdk-initial-thinking-metadata-appended",runtimeTranscriptAddedRecords:1,
    originalTranscriptPrefixPreserved:true,postLaunchRemoval:"refused-unadmitted-runtime-output",runtimeOutputDeletedToPass:false,exactRemovalVerified:false,sourceUnchanged:true,
    ownedLaunch:packagedLaunchProof(ownedManifest.manifestSha256,true),launchAudit:{...structuredClone(launcher.byteAudit),preLaunchLayoutSha256:ownedManifest.manifestSha256},actualAppLaunched:true,systemInstallationPerformed:false,productionExecutionAuthorized:false,publicIdentityActivated:false,signedVerified:false,releaseStatus:"blocked",temporaryRootsRemoved:true};
  const ownedDebRows=privateDebInventory(ownedManifest.expected,ownedManifest.manifest);
  const ownedDeb={...structuredClone(launcher.privateDeb),archive:{bytes:1100,sha256:"d".repeat(64)},bytes:ownedManifest.installedBytes,
    files:ownedManifest.installedFiles,directories:ownedDebRows.filter(row=>row.type==="directory").length,
    controlSha256:sha(privateDebControl(ownedManifest.installedBytes)),dataInventorySha256:sha(JSON.stringify(ownedDebRows)),packageManifestSha256:ownedManifest.manifestSha256};
  owned.ownedInstalledPrompt={...structuredClone(owned.ownedDirectoryMaterialization),schemaVersion:4,ownedDeb,status:"verified-actual-private-owned-installed-prompt",scope:"owned-private-directory-composer-prompt-remove-rehearsal",
    syntheticTranscriptBeforeSha256:"c".repeat(64),syntheticTranscriptAfterSha256:"d".repeat(64),runtimeTranscriptEvolution:"fixed-composer-turn-appended",runtimeTranscriptAddedRecords:3,
    launchAudit:{...structuredClone(owned.ownedDirectoryMaterialization.launchAudit),generatedFiles:0,generatedBytes:0,outputInventorySha256:sha("[]"),categories:{"dependency-cache":0,"next-cache":0,"other-isolated-server-output":0}},
    postLaunchRemoval:"verified-exact-removal",exactRemovalVerified:true,
    ownedLaunch:packagedPromptLaunchProof(ownedManifest.manifestSha256,2),installedPromptExecution:{schemaVersion:1,status:"verified-real-installed-owned-composer-loopback-prompt",fixedPromptSha256:sha("fixture PIXH request"),fixedReplySha256:sha("fixture PIXH response"),priorIdleManifestSha256:ownedManifest.manifestSha256,
      providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,streamedTextDeltas:2,usage:{input:11,output:3,totalTokens:14},assistantStopReason:"stop",agentSettled:true,promptDone:true,actualComposerSend:true,actualReplyVisible:true,persistedTranscripts:1,systemMetadataRecords:1,transcriptSha256:"d".repeat(64),productionExecutionAuthorized:false,externalProviderCalls:0}};
  owned.ownedInstalledPrompt.installedColdReadback={schemaVersion:1,status:"verified-real-installed-owned-cold-readback",ownedManifestSha256:ownedManifest.manifestSha256,transcriptSha256:owned.ownedInstalledPrompt.syntheticTranscriptAfterSha256,entryIdsSha256:"a".repeat(64),leafIdSha256:"b".repeat(64),verifiedMessages:4,
    sameInstalledDirectory:true,samePrivateProfile:true,freshTokenAndInstance:true,firstChildReaped:true,secondChildReaped:true,readOnly:true,navigationMode:"observer-selected",noLiveBeforeSelection:true,noComposerSend:true,transcriptBytesUnchanged:true,settingsUnchanged:true,modelsUnchanged:true,sentinelPreserved:true,
    noAdditionalProviderCalls:true,providerRequests:1,providerConnections:1,providerResponseFinished:1,toolCalls:0,externalProviderCalls:0,restartLaunch:packagedColdLaunchProof(ownedManifest.manifestSha256,"observer-selected"),restartAudit:structuredClone(owned.ownedInstalledPrompt.launchAudit),productionExecutionAuthorized:false};
  return {candidate,run,runtime,trace,native,attribution,verifiedAttribution,verifiedAssets,verifiedNodeBinary,verifiedNativeBinary,verifiedStandalone,verifiedSdkPackages,verifiedNonprobeNative,verifiedPackagedNative,verifiedNpmRuntime,receiptSha256:receipts,readCommitted:path=>{if(path==="scripts/independent-standalone-network.cjs")return guard;if(path==="package-lock.json")return readFileSync(new URL("../package-lock.json",import.meta.url));if(path==="desktop/server-helper-Info.plist")return helperTemplate;if(path==="src-tauri/resources/component-versions.json")return componentEvidence;assert.equal(path,"package.json");return committed;}};
}
test("preassembly verifies shared original not rewritten SDK bytes, committed source, actual attribution and explicit payload gaps",()=>{
  const r=createPreassemblyEvidence(fixture());
  assert.equal(r.status,"verified-preassembly-relationships-payload-unavailable");
  assert.equal(r.relationships.sharedOriginalLockedFiles.files,2);
  assert.equal(r.relationships.committedTraceSources.files,1);
  assert.equal(r.relationships.destinationCollisions.count,0);
  assert.deepEqual({...r.relationships.actualByteDestinationOverlap,inventorySha256:"digest"},{count:2,identical:1,sdkRewriteRequiresOverlay:1,unresolved:0,inventorySha256:"digest",overlayExecuted:false});
  assert.equal(r.components.attribution.actualTextReadback,true);
  const f=fixture(),notice=f.attribution.files[0];
  // A root declaration alone, or a nested duplicate of the same name/version,
  // is not evidence of that physical package's original notice.
  f.attribution.sourceAudit={npm:[
    {packagePath:"node_modules/jiti",version:"1.2.3",installed:"matched-identity",notices:[notice]},
    {packagePath:"node_modules/jiti/node_modules/@earendil-works/pi-coding-agent",version:"1.10.0",installed:"matched-identity",notices:[notice]}
  ]};
  const report=()=>createPreassemblyEvidence(f).components.attribution.linuxRuntimeNoticeCoverage;
  const coverage=report();
  assert.equal(coverage.packages,2);assert.equal(coverage.packagesWithOriginalNotices,1);
  assert.equal(coverage.rows.find(p=>p.packagePath==="node_modules/jiti").files,1);
  assert.equal(coverage.rows.find(p=>p.packagePath==="node_modules/@earendil-works/pi-coding-agent").status,"no-lock-entry");
  assert.equal(coverage.completePlatformInventory,false);assert.equal(coverage.licenseStatus,"unverified");
  f.attribution.sourceAudit.npm[0].notices=[{...notice,bytes:notice.bytes+1}];
  assert.equal(report().rows.find(p=>p.packagePath==="node_modules/jiti").status,"notice-bytes-incomplete");
  f.attribution.sourceAudit.npm[0].notices=[];
  assert.equal(report().rows.find(p=>p.packagePath==="node_modules/jiti").status,"no-original-notice-observed");
  assert.equal(r.components.staticPublic.actualPayloadReadback,true);
  assert.equal(r.components.nodeExecutable.verifiedOfflineExecution,true);
  assert.equal(r.components.standalone.verifiedLoopbackStartup,true);
  assert.equal(r.components.standalone.ownedSdkStartup.appSessionStartup.ownedSdkFactoryVerified,true);
  assert.equal(r.components.standalone.ownedSdkStartup.productionExecutionAuthorized,false);
  assert.equal(r.components.standalone.ownedSdkStartup.ownedPromptExecution.appPrompt.providerRequests,1);
  assert.equal(r.components.standalone.ownedSdkDependencyClosure.missingRequired,0);
  assert.deepEqual(r.components.standalone.appSessionStartup,{schemaVersion:1,status:"verified-real-compatible-app-session-startup",factory:"pi-compatible-packaged-sdk",freshSessions:2,defaultScopePinVerified:true,explicitModelClampVerified:true,liveStateVerified:true,noActiveTools:true,providerTrapConnections:0,providerTrapRequests:0,persistedTranscripts:0,settingsUnchanged:true,modelsUnchanged:true,ownedSdkFactoryVerified:false,productionExecutionAuthorized:false});
  assert.equal(r.components.native.actualPayloadReadback,true);
  assert.equal(r.developmentAssembly.verifiedLoopbackStartup,true);
  assert.equal(r.developmentAssembly.nativeExecutionInAssembly,false);
  assert.equal(r.components.runtime.actualPayloadReadback,true);
  assert.equal(r.components.runtime.sdkPackages.mergedIntoExecutableAssembly,false);
  assert.ok(r.requiredMissingPayload.includes("verify-release-grade-cross-platform-npm-runtime-and-install-command-policy"));
  assert.equal(r.payloadVerified,false);assert.equal(r.installerVerified,false);assert.equal(r.releaseStatus,"blocked");
});
test("preassembly accepts actual app-restored navigation without claiming pre-selection no-live observation",()=>{
 const f=fixture(),cold=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.installedColdReadback;
 cold.navigationMode="app-restored";cold.noLiveBeforeSelection=false;cold.restartLaunch=packagedColdLaunchProof(cold.ownedManifestSha256,"app-restored");
 assert.equal(createPreassemblyEvidence(f).status,"verified-preassembly-relationships-payload-unavailable");
 cold.noLiveBeforeSelection=true;assert.equal(createPreassemblyEvidence(f).code,"actual-owned-installed-prompt-proof-missing");
});
test("preassembly refuses mixed receipts, shared-original mismatch, absent attribution/entry and forbidden paths",()=>{
  for(const [code,change] of [
    ["mixed-preassembly-receipts",f=>f.trace.candidateRun={runId:"456",attempt:"1"}],
    ["shared-locked-source-byte-mismatch",f=>f.trace.files[1].sha256="8".repeat(64)],
    ["runtime-distribution-evidence-mismatch",f=>f.runtime.runtime={node:{version:"99"}}],
    ["attribution-byte-proof-missing",f=>f.verifiedAttribution.textFiles=0],
    ["actual-static-public-proof-missing",f=>f.verifiedAssets.partialAssetPayloadVerified=false],
    ["actual-node-binary-proof-missing",f=>f.verifiedNodeBinary.trustedPinnedDistributionMatched=false],
    ["actual-standalone-runtime-proof-missing",f=>f.verifiedStandalone.runtimeStartupVerified=false],
    ["actual-app-session-startup-proof-missing",f=>delete f.verifiedStandalone.appSessionStartup],
    ["actual-app-session-startup-proof-missing",f=>f.verifiedStandalone.appSessionStartup.providerTrapConnections=1],
    ["actual-app-session-startup-proof-missing",f=>f.verifiedStandalone.appSessionStartup.ownedSdkFactoryVerified=true],
    ["actual-app-session-startup-proof-missing",f=>f.verifiedStandalone.appSessionStartup.productionExecutionAuthorized=true],
    ["actual-owned-sdk-dependency-closure-missing",f=>delete f.verifiedStandalone.ownedSdkDependencyClosure],
    ["actual-owned-sdk-dependency-closure-missing",f=>f.verifiedStandalone.ownedSdkDependencyClosure.missingRequired=1],
    ["actual-owned-sdk-dependency-closure-missing",f=>f.verifiedStandalone.ownedSdkDependencyClosure.completeFutureDynamicClosure=true],
    ["actual-owned-sdk-startup-proof-missing",f=>delete f.verifiedStandalone.ownedSdkStartup],
    ["actual-owned-sdk-startup-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.observedClosure.rejected=1],
    ["actual-owned-sdk-startup-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.changed[1].owned.sha256="0".repeat(64)],
    ["actual-owned-sdk-startup-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedCloneRestored=false],
    ["actual-owned-sdk-startup-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.productionExecutionAuthorized=true],
    ["actual-owned-sdk-startup-proof-missing",f=>delete f.runtime.ownedSdkSourcePrerequisites.resources],
    ["actual-owned-sdk-startup-proof-missing",f=>f.runtime.ownedSdkSourcePrerequisites.resources.noticeInventorySha256="0".repeat(64)],
    ["actual-owned-sdk-startup-proof-missing",f=>f.runtime.ownedSdkSourcePrerequisites.resources.licenseClearanceVerified=true],
    ["actual-owned-sdk-loopback-prompt-proof-missing",f=>delete f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution],
    ["actual-owned-resource-stage-proof-missing",f=>delete f.verifiedStandalone.ownedSdkStartup.ownedResourceStage],
    ["actual-owned-resource-stage-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedResourceStage.materializerInvoked=false],
    ["actual-owned-resource-stage-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedResourceStage.physicalStage.inventory[0].sha256="0".repeat(64)],
    ["actual-owned-resource-stage-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedResourceStage.physicalStage.temporaryStageRemoved=false],
    ["actual-owned-resource-stage-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedResourceStage.promptTranscriptSha256="e".repeat(64)],
    ["actual-owned-resource-stage-proof-missing",f=>delete f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.ownedManifestSha256=f.verifiedStandalone.developmentAssembly.packagedLauncher.packageManifestSha256],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.actualAppLaunched=false],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.ownedLaunch.ownedSdkRuntimeObserved=false],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.ownedLaunch.observedManifestSha256="0".repeat(64)],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.ownedLaunch.idleSessionVerified=false],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.runtimeOutputDeletedToPass=true],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.installedBytes++],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.wrongSourceRefused=false],
    ["actual-owned-directory-materialization-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedDirectoryMaterialization.temporaryRootsRemoved=false],
    ["actual-owned-installed-prompt-proof-missing",f=>delete f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt],
    ["actual-owned-installed-prompt-proof-missing",f=>delete f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.ownedDeb],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.ownedDeb=f.verifiedStandalone.developmentAssembly.packagedLauncher.privateDeb],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.ownedDeb.noMaintainerScripts=false],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.ownedDeb.systemInstallationPerformed=true],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;delete r.installedColdReadback;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.ownedManifestSha256="e".repeat(64);}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.transcriptSha256="e".repeat(64);}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.entryIdsSha256="bad";}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.leafIdSha256="bad";}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.noLiveBeforeSelection=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.noComposerSend=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.readOnly=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.providerRequests=2;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.toolCalls=1;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.freshTokenAndInstance=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.restartAudit.generatedFiles=1;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.restartLaunch.ownedSdkRuntimeObserved=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.sameInstalledDirectory=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.settingsUnchanged=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.installedColdReadback.unknown=true;}],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.ownedLaunch.syntheticReadOnlySession=true],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.installedPromptExecution.providerRequests=2],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.installedPromptExecution.systemMetadataRecords=0],
    ["actual-owned-installed-prompt-proof-missing",f=>{const r=f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt;r.launchAudit.generatedFiles=1;r.launchAudit.generatedBytes=1;r.launchAudit.categories["other-isolated-server-output"]=1;r.launchAudit.outputInventorySha256=sha("runtime-output");r.postLaunchRemoval="refused-unadmitted-runtime-output";r.exactRemovalVerified=false;}],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.launchAudit.outputInventorySha256=sha("not-empty")],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.installedPromptExecution.externalProviderCalls=1],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.installedPromptExecution.transcriptSha256="e".repeat(64)],
    ["actual-owned-installed-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedInstalledPrompt.ownedManifestSha256="e".repeat(64)],
    ["actual-owned-sdk-cold-readback-proof-missing",f=>delete f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.coldReadback],
    ["actual-owned-sdk-cold-readback-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.coldReadback.transcriptSha256="e".repeat(64)],
    ["actual-owned-sdk-cold-readback-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.coldReadback.providerRequests=2],
    ["actual-owned-sdk-cold-readback-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.coldReadback.noLiveWrapper=false],
    ["actual-owned-sdk-cold-readback-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.coldReadbackClosure.rejected=1],
    ["actual-owned-sdk-loopback-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.appPrompt.providerRequests=2],
    ["actual-owned-sdk-loopback-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.appPrompt.agentSettled=false],
    ["actual-owned-sdk-loopback-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.appPrompt.transcriptSha256="wrong"],
    ["actual-owned-sdk-loopback-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.separateFreshProfile=false],
    ["actual-owned-sdk-loopback-prompt-proof-missing",f=>f.verifiedStandalone.ownedSdkStartup.ownedPromptExecution.observedClosure.requiredLoaded.pop()],

    ["actual-native-probe-binary-proof-missing",f=>f.verifiedNativeBinary.nativeProbeBytesVerified=false],
    ["actual-nonprobe-native-proof-missing",f=>f.verifiedNonprobeNative.graph.teamStoreResolved=true],
    ["actual-partial-development-assembly-proof-missing",f=>f.verifiedStandalone.developmentAssembly.nativeProbeNonExecutable=false],
    ["actual-runtime-overlay-proof-missing",f=>f.verifiedStandalone.developmentAssembly.runtimeOverlay.unknownConflicts=1],
    ["actual-development-package-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.developmentPackage],
    ["actual-development-package-proof-missing",f=>f.verifiedStandalone.developmentAssembly.developmentPackage.probeBinaryIncluded=true],
    ["actual-development-package-proof-missing",f=>f.verifiedStandalone.developmentAssembly.developmentPackage.relocatedNativeAclDenialVerified=false],
    ["actual-runtime-module-import-proof-missing",f=>f.verifiedStandalone.developmentAssembly.dynamicModules.modelCalls=true],
    ["actual-disposable-execution-copy-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.executionClone],
    ["actual-disposable-execution-copy-proof-missing",f=>f.verifiedStandalone.developmentAssembly.executionClone.generatedOutputAdmittedAsPayload=true],
    ["actual-disposable-execution-copy-proof-missing",f=>f.verifiedStandalone.developmentAssembly.executionClone.generatedFiles=99],
    ["actual-packaged-launcher-workbench-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.packagedLauncher],
    ["actual-packaged-launcher-workbench-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.ownedChildReaped=false],
    ["actual-packaged-launcher-workbench-proof-missing",f=>f.verifiedPackagedNative.graph.teamStoreResolved=true],
    ["actual-packaged-launcher-workbench-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.receiptObserver="title-marker"],
    ["actual-private-materializer-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.packagedLauncher.materializer],
    ["actual-private-materializer-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.materializer.syntheticProfilePreservedAfterLaunch=false],
    ["actual-private-materializer-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.materializer.guardSha256="0".repeat(64)],
    ["actual-private-materializer-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.materializer.postLaunchRemoval="verified-exact-removal"],
    ["actual-private-materializer-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.materializer.runtimeOutputDeletedToPass=true],
    ["actual-private-materializer-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.materializer.originalTranscriptPrefixPreserved=false],
    ["actual-private-materializer-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.materializer.runtimeTranscriptAddedRecords=2],
    ["actual-npm-runtime-proof-missing",f=>delete f.verifiedNpmRuntime],
    ["actual-npm-runtime-proof-missing",f=>f.verifiedNpmRuntime.packageInstallPerformed=true],
    ["actual-npm-runtime-proof-missing",f=>f.verifiedNpmRuntime.manifestSha256="0".repeat(64)],
    ["actual-private-tauri-bundle-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle],
    ["actual-private-tauri-bundle-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.noBinaryPatching=false],
    ["actual-private-tauri-bundle-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.cliLockSha256="0".repeat(64)],
    ["actual-private-tauri-bundle-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.privateModesRestored=false],
    ["actual-private-tauri-bundle-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.directoryMetadata],
    ["actual-private-tauri-bundle-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.directoryMetadata.rows.pop()],
    ["actual-private-tauri-bundle-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.directoryMetadata.rows[0].path="unknown"],
    ["actual-private-tauri-bundle-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.directoryMetadata.rows[0].bytes++],
    ["actual-private-tauri-bundle-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateTauriBundle.installedSizeKiB++],
    ["actual-private-deb-extraction-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.packagedLauncher.privateDeb],
    ["actual-private-deb-extraction-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateDeb.noMaintainerScripts=false],
    ["actual-private-deb-extraction-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateDeb.systemInstallationPerformed=true],
    ["actual-private-deb-extraction-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.privateDeb.packageManifestSha256="0".repeat(64)],
    ["actual-installed-npm-proof-missing",f=>f.verifiedNpmRuntime.installedProbe.npxVersionExecuted=false],
    ["actual-pixh-stage-consumption-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.packagedLauncher.resourceSource],
    ["actual-pixh-stage-consumption-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.resourceSource.resourceInventorySha256="0".repeat(64)],
    ["actual-pixh-stage-consumption-proof-missing",f=>f.verifiedStandalone.developmentAssembly.packagedLauncher.resourceSource.noticesInstalled=false],
    ["actual-pixh-stage-consumption-proof-missing",f=>{const l=f.verifiedStandalone.developmentAssembly.packagedLauncher;l.packageManifestSha256="0".repeat(64);l.byteAudit.preLaunchLayoutSha256=l.packageManifestSha256;l.materializer.sourceManifestSha256=l.packageManifestSha256;}],
    ["actual-pixh-resource-stage-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.pixhResourceStage],
    ["actual-pixh-resource-stage-proof-missing",f=>f.verifiedStandalone.developmentAssembly.pixhResourceStage.inventory[0].sha256="0".repeat(64)],
    ["actual-pixh-resource-stage-proof-missing",f=>f.verifiedStandalone.developmentAssembly.pixhResourceStage.macHelperMetadata.executablePresent=true],
    ["actual-pixh-resource-stage-proof-missing",f=>f.verifiedStandalone.developmentAssembly.pixhResourceStage.nativePublicBinaryPresent=true],
    ["actual-combined-workbench-proof-missing",f=>delete f.verifiedStandalone.developmentAssembly.combinedWorkbench],
    ["actual-combined-workbench-proof-missing",f=>f.verifiedStandalone.developmentAssembly.combinedWorkbench.nativeSha256="0".repeat(64)],
    ["actual-combined-workbench-proof-missing",f=>f.verifiedStandalone.developmentAssembly.combinedWorkbench.cleanExit=false],
    ["actual-sdk-runtime-package-proof-missing",f=>delete f.verifiedSdkPackages],
    ["actual-sdk-runtime-package-proof-missing",f=>f.verifiedSdkPackages.exactSdkRewriteVerified=false],
    ["actual-sdk-runtime-package-proof-missing",f=>f.verifiedSdkPackages.inventorySha256="7".repeat(64)],
    ["committed-source-blob-mismatch",f=>f.readCommitted=()=>Buffer.from("changed")],
    ["invalid-trace-plan-input",f=>f.trace.files[3].sourcePath=".pi/mcp.json"],
    ["essential-payload-receipt-missing",f=>f.trace.files.shift()],
    ["candidate-verification-required",f=>delete f.receiptSha256.runtime],
  ]){const f=fixture();change(f);assert.equal(createPreassemblyEvidence(f).code,code);}
});
test("different source paths for an overlapping destination remain unresolved rather than selecting an overwrite",()=>{
  const f=fixture();
  const row=f.runtime.files[1];
  row.sourcePath="node_modules/other/node_modules/jiti/index.js";
  row.original=row.staged=file(Buffer.from("different locked dependency"));
  f.runtime.bytes=f.runtime.files.reduce((n,x)=>n+x.staged.bytes,0);
  f.verifiedSdkPackages.bytes=f.runtime.sdkPackagePayload.bytes=f.runtime.bytes-f.runtime.files.at(-1).staged.bytes;
  const r=createPreassemblyEvidence(f);
  assert.equal(r.status,"invalid-preassembly-evidence");
  assert.equal(r.code,"actual-runtime-overlay-proof-missing");
  assert.equal(r.payloadVerified,false);
});
test("committed blob reader only reads ordinary tracked blob from exact tree (not receipt path or private filesystem)",()=>{
  const git=args=>spawnSync("git",args,{cwd:new URL("../",import.meta.url),encoding:"utf8"}).stdout.trim();
  const read=createCommittedBlobReader({status:"clean",commitSha:git(["rev-parse","HEAD"]),treeSha:git(["rev-parse","HEAD^{tree}"])});
  assert.deepEqual(read("LICENSE"),readFileSync(new URL("../LICENSE",import.meta.url)));
  for(const p of ["../LICENSE",".pi/mcp.json","/etc/passwd","node_modules","missing-file"])assert.throws(()=>read(p));
});
