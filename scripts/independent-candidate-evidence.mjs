/** Same-run candidate evidence contract. Receipts are not signatures, artifact
 * payload bytes (except attribution texts), an SBOM, or permission to release. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { createLicenseAudit } from "./independent-license-audit.mjs";
import { verifyIndependentAttribution } from "./independent-attribution-verify.mjs";
import { candidateRun, sameCandidateRun } from "./independent-evidence-run.mjs";
import { nativeInputEvidence, nativeSmokeChecks, nativeProbeFeatures } from "./independent-native-evidence.mjs";
import { verifyIndependentWebAssets } from "./independent-web-assets.mjs";
import { verifyIndependentNpmRuntime } from "./independent-npm-runtime.mjs";
import { verifyIndependentNodeBinary } from "./independent-node-binary.mjs";
import { verifyStandalonePayloadReadback } from "./independent-standalone-payload.mjs";
import { verifyRuntimePackagePayload } from "./independent-runtime-package-payload.mjs";
import { verifyPackagedNative } from "./independent-packaged-native.mjs";
import { verifyNonprobeNative } from "./independent-native-nonprobe.mjs";
import { verifyNativeProbeBinary } from "./independent-native-binary.mjs";
import { createPreassemblyEvidence, createCommittedBlobReader } from "./independent-preassembly-evidence.mjs";
export { candidateRun };

const sha = /^[a-f0-9]{64}$/;
const commit = /^[a-f0-9]{40,64}$/;
const digest = data => createHash("sha256").update(data).digest("hex");
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sameAnchor = (a, b) => a?.status === "clean" && b?.status === "clean" && commit.test(a.commitSha) && commit.test(a.treeSha) && a.commitSha === b.commitSha && a.treeSha === b.treeSha;
const invalid = code => ({ schemaVersion: 1, evidenceStatus: "invalid", releaseStatus: "blocked", licenseStatus: "unverified", code });
const safePath = path => typeof path === "string" && path.length <= 4096 && path.split("/").every(part => part && part !== "." && part !== ".." && !/[\\\p{Cc}]/u.test(part));
const isBytes = n => Number.isSafeInteger(n) && n >= 0 && n <= 1536 * 1024 * 1024;
const fileEvidence = row => !!row && sha.test(row.sha256) && isBytes(row.bytes);

export function verifyCandidateReceipts({ source, run, attribution, runtime, trace, native, nativeInputs, lock }) {
  try {
    const expected = [[attribution, "candidate-original-attribution-texts-not-built-payload"], [runtime, "verified-partial-runtime-input-staging-not-app-payload"], [trace, "verified-next-standalone-trace-not-final-payload"], [native, "verified-linux-native-development-webview-not-installer"]];
    for (const [receipt, scope] of expected) {
      if (receipt?.schemaVersion !== 1 || receipt.scope !== scope || receipt.releaseStatus !== "blocked" || receipt.licenseStatus !== "unverified") return invalid("candidate-scope-or-gate-mismatch");
      if (!sameAnchor(receipt.source ?? receipt.sourceAudit?.source, source)) return invalid("candidate-source-anchor-mismatch");
      if (!sameCandidateRun(receipt.candidateRun, run)) return invalid("candidate-run-mismatch");
    }
    if (native.platform !== "linux" || native.platform !== runtime.platform || native.architecture !== runtime.architecture
      || native.identifier !== "com.ojbkxc.pi-agent-independent-dev" || native.v2Verified !== true || native.capabilityVerified !== true || native.sessionUiVerified !== true || native.packagedPayloadVerified !== false || native.signedVerified !== false
      || !sha.test(native.binarySha256) || !native.binaryPayload || !sha.test(native.binaryPayload.manifestSha256) || native.binaryPayload.binarySha256!==native.binarySha256 || !Number.isSafeInteger(native.binaryPayload.bytes) || native.binaryPayload.bytes<1 || native.binaryPayload.bytes>512*1024*1024 || JSON.stringify(native.buildFeatures) !== JSON.stringify(nativeProbeFeatures)
      || !native.nonprobePayload || !sha.test(native.nonprobePayload.manifestSha256)||!sha.test(native.nonprobePayload.binarySha256)||native.nonprobePayload.binarySha256===native.binarySha256||!Number.isSafeInteger(native.nonprobePayload.bytes)||native.nonprobePayload.bytes<1||native.nonprobePayload.bytes>512*1024*1024
      || JSON.stringify(native.checks) !== JSON.stringify(nativeSmokeChecks) || JSON.stringify(native.evidenceInputs) !== JSON.stringify(nativeInputs)) return invalid("native-smoke-evidence-mismatch");
    if (runtime.reproductionStatus !== "verified-two-source-stages" || runtime.recipe !== "actual-desktop-runtime-inputs") return invalid("runtime-reproduction-not-verified");
    if (trace.runtimePreflight?.status !== "verified" || trace.runtimePreflight.identity !== "verified-own-child" || trace.runtimePreflight.compiledIndependentUpdate !== "denied-stable-feed") return invalid("standalone-preflight-not-verified");
    if (runtime.platform !== trace.platform || runtime.architecture !== trace.architecture || runtime.platform !== "linux"
      || attribution.sourceAudit.platform !== runtime.platform || attribution.sourceAudit.architecture !== runtime.architecture) return invalid("candidate-platform-mismatch");
    if (runtime.runtime?.node?.version !== attribution.runtime?.node?.version || runtime.runtime?.node?.status !== attribution.runtime?.node?.status) return invalid("candidate-runtime-source-mismatch");
    const checkFiles = (receipt, verifier) => {
      if (!Array.isArray(receipt.files) || receipt.files.length === 0 || receipt.files.length > 40000 || receipt.scan?.files !== receipt.files.length || receipt.scan?.prohibited !== 0) return false;
      const paths = new Set(); let bytes = 0;
      for (const file of receipt.files) {
        if (!safePath(file.path) || paths.has(file.path) || !verifier(file)) return false;
        paths.add(file.path); bytes += (file.staged ?? file).bytes;
      }
      return Array.isArray(receipt.packages) && receipt.packages.length > 0 && receipt.bytes === bytes && isBytes(bytes);
    };
    if (!checkFiles(runtime, file => {
      if (!fileEvidence(file.original) || !fileEvidence(file.staged) || !safePath(file.sourcePath)) return false;
      if (file.transform === "sdk-bundle-entry-rewrite") return file.path === "resources/server/node_modules/@earendil-works/pi-coding-agent/package.json";
      if (file.transform !== null || file.original.sha256 !== file.staged.sha256 || file.original.bytes !== file.staged.bytes) return false;
      return file.path.startsWith("resources/server/node_modules/") && file.sourcePath.startsWith("node_modules/") || file.path === "resources/node/node" && file.sourcePath === "node-distribution/executable";
    })) return invalid("runtime-file-receipt-invalid");
    if (!checkFiles(trace, file => {
      if (!fileEvidence(file)) return false;
      if (file.origin === "next-generated-standalone-entry") return file.path === "server.js" && file.sourcePath === null;
      if (file.sourcePath !== file.path) return false;
      if (file.origin === "locked-local-package-copy") return file.path.startsWith("node_modules/");
      if (file.origin === "next-generated-build-copy") return file.path.startsWith(".next-desktop/") && !file.path.startsWith(".next-desktop/standalone/");
      return file.origin === "tracked-project-source-copy";
    })) return invalid("trace-file-receipt-invalid");
    const runtimePackages = new Map();
    for (const pkg of runtime.packages) {
      if (!safePath(pkg.path) || runtimePackages.has(pkg.path) || !safePath(pkg.sourcePath) || !pkg.sourcePath.startsWith("node_modules/") || pkg.version !== lock.packages[pkg.sourcePath]?.version) return invalid("runtime-lock-identity-mismatch");
      runtimePackages.set(pkg.path, pkg.sourcePath);
    }
    const tracePackages = new Set();
    for (const pkg of trace.packages) {
      if (!safePath(pkg.path) || tracePackages.has(pkg.path) || !pkg.path.startsWith("node_modules/") || pkg.version !== lock.packages[pkg.path]?.version || pkg.name !== (lock.packages[pkg.path].name || pkg.path.split("node_modules/").at(-1))) return invalid("trace-lock-identity-mismatch");
      tracePackages.add(pkg.path);
    }
    const runtimePaths = [...runtimePackages.keys()].sort((a, b) => b.length - a.length);
    const tracePaths = [...tracePackages].sort((a, b) => b.length - a.length);
    const usedRuntime = new Set(), usedTrace = new Set();
    for (const file of runtime.files) {
      if (file.path === "resources/node/node") continue;
      const relative = file.path.slice("resources/server/node_modules/".length);
      const pkg = runtimePaths.find(path => relative.startsWith(`${path}/`));
      if (!pkg || file.sourcePath !== `${runtimePackages.get(pkg)}/${relative.slice(pkg.length + 1)}`) return invalid("runtime-file-package-provenance-mismatch");
      usedRuntime.add(pkg);
    }
    for (const file of trace.files) if (file.origin === "locked-local-package-copy") {
      const pkg = tracePaths.find(path => file.path.startsWith(`${path}/`));
      if (!pkg) return invalid("trace-file-package-provenance-mismatch");
      usedTrace.add(pkg);
    }
    if (usedRuntime.size !== runtimePackages.size || usedTrace.size !== tracePackages.size || runtime.files.filter(file => file.transform === "sdk-bundle-entry-rewrite").length !== 1
      || !runtime.files.some(file => file.path === "resources/node/node") || !trace.files.some(file => file.path === "server.js")) return invalid("candidate-essential-file-evidence-missing");
    return { schemaVersion: 1, evidenceStatus: "verified-same-run-development-receipts", source, runId: run.runId,
      producerAttempts: expected.map(([receipt, scope]) => ({ scope, attempt: receipt.candidateRun.attempt })), platform: runtime.platform, architecture: runtime.architecture,
      runtimeFiles: runtime.files.length, runtimeBytes: runtime.bytes, traceFiles: trace.files.length, traceBytes: trace.bytes,
      nativeV2Verified: true, nativeCapabilityVerified: true, nativeSessionUiVerified: true, nativeBinarySha256: native.binarySha256,
      nodeLicenseObserved: attribution.runtime?.node?.status === "local-runtime-license-observed" && attribution.runtime.node.notices?.length > 0,
      releaseStatus: "blocked", licenseStatus: "unverified", requiredBeforeRelease: ["owner-approved-identity-and-brand-rights", "assembled-platform-payload-and-installer-inspected", "complete-license-and-notice-audit", "separate-signed-update-feed-and-publication", "true-install-and-updater-acceptance"] };
  } catch { return invalid("malformed-candidate-receipt"); }
}
function readEvidence(root, file) {
  const path = resolve(root, file);
  if (!path.startsWith(root + sep) || realpathSync(path) !== path) throw new Error("redirected candidate evidence");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 32 * 1024 * 1024) throw new Error("invalid candidate receipt file");
  const bytes = readFileSync(path);
  return { value: JSON.parse(bytes), sha256: digest(bytes) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let result;
  try {
    if (process.argv.length !== 2 || process.env.GITHUB_ACTIONS !== "true" || !process.env.RUNNER_TEMP) throw new Error("same-run CI only");
    const root = resolve(process.env.RUNNER_TEMP, "independent-candidate-evidence");
    if (realpathSync(root) !== root || readdirSync(root).sort(compare).join("|") !== "assets|attribution|native|native-binary|native-nonprobe|node|npm-runtime|packaged-launcher|runtime|sdk-packages|standalone|trace") throw new Error("invalid candidate readback layout");
    for (const [dir, name] of [["runtime", "independent-runtime-inputs.json"], ["trace", "independent-standalone-trace.json"], ["native", "independent-native-smoke-evidence.json"]]) {
      if (realpathSync(resolve(root, dir)) !== resolve(root, dir) || readdirSync(resolve(root, dir)).join("|") !== name) throw new Error("unexpected candidate receipt files");
    }
    const a = readEvidence(root, "attribution/manifest.json"), r = readEvidence(root, "runtime/independent-runtime-inputs.json"), t = readEvidence(root, "trace/independent-standalone-trace.json"), n = readEvidence(root, "native/independent-native-smoke-evidence.json");
    const expectedAudit = createLicenseAudit();
    const verifiedAttribution = verifyIndependentAttribution({ directory: resolve(root, "attribution"), expectedAudit });
    if (verifiedAttribution.artifactStatus !== "verified-source-candidate" || verifiedAttribution.manifestSha256 !== a.sha256) result = invalid("attribution-byte-readback-failed");
    else {
      const inventory = createIndependentInventory();
      const lock=JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
      result = verifyCandidateReceipts({ source: inventory.source, run: candidateRun(), attribution: a.value, runtime: r.value, trace: t.value, native: n.value, nativeInputs: nativeInputEvidence(inventory.inputs),lock });
      if (result.evidenceStatus === "verified-same-run-development-receipts") {
        result.receiptSha256 = { attribution: a.sha256, runtime: r.sha256, trace: t.sha256, native: n.sha256 };
        const sdkPackages=await verifyRuntimePackagePayload({directory:resolve(root,"sdk-packages"),runtime:r.value,source:inventory.source,run:candidateRun(),lock});
        if(sdkPackages.status!=="verified-actual-sdk-runtime-package-byte-readback")result=invalid(sdkPackages.code);
        const assets = result.evidenceStatus==="verified-same-run-development-receipts"?await verifyIndependentWebAssets({directory:resolve(root,"assets"),trace:t.value,source:inventory.source,run:candidateRun()}):null;
        if (assets&&assets.status!=="verified-actual-static-public-byte-readback") result=invalid(assets.code);
        const nativeBinary=result.evidenceStatus==="verified-same-run-development-receipts"?await verifyNativeProbeBinary({directory:resolve(root,"native-binary"),native:n.value,source:inventory.source,run:candidateRun()}):null;
        if(nativeBinary&&nativeBinary.status!=="verified-actual-native-development-probe-bytes")result=invalid(nativeBinary.code);
        const nonprobe=result.evidenceStatus==="verified-same-run-development-receipts"?await verifyNonprobeNative({directory:resolve(root,"native-nonprobe"),native:n.value,source:inventory.source,run:candidateRun()}):null;
        if(nonprobe&&nonprobe.status!=="verified-actual-independent-nonprobe-native-byte-readback")result=invalid(nonprobe.code);
        const packagedNative=result.evidenceStatus==="verified-same-run-development-receipts"?await verifyPackagedNative({directory:resolve(root,"packaged-launcher"),source:inventory.source,run:candidateRun(),otherBinaries:[nativeBinary.binary.sha256,nonprobe.binary.sha256]}):null;
        let standalone,npmRuntime;
        const nodeBinary = result.evidenceStatus==="verified-same-run-development-receipts"?await verifyIndependentNodeBinary({directory:resolve(root,"node"),runtime:r.value,source:inventory.source,run:candidateRun(),
          onVerifiedExecutable:async(executable,verifiedNode)=>{
            npmRuntime=await verifyIndependentNpmRuntime({directory:resolve(root,"npm-runtime"),runtime:r.value,source:inventory.source,run:candidateRun(),executable,verifiedNode,
              consumeRuntime:async npmSourceHandle=>{
            standalone=await verifyStandalonePayloadReadback({directory:resolve(root,"standalone"),assetsDirectory:resolve(root,"assets"),trace:t.value,source:inventory.source,run:candidateRun(),lock,runtimeReceipt:r.value,verifiedAssets:assets,verifiedNode,verifiedNative:nativeBinary,nativeDirectory:resolve(root,"native-binary"),executable,verifiedSdkPackages:sdkPackages,sdkDirectory:resolve(root,"sdk-packages"),verifiedNonprobeNative:nonprobe,nonprobeDirectory:resolve(root,"native-nonprobe"),verifiedPackagedNative:packagedNative,packagedDirectory:resolve(root,"packaged-launcher"),attributionDirectory:resolve(root,"attribution"),verifiedAttribution,readCommitted:createCommittedBlobReader(inventory.source),npmSourceHandle});
              }});
          }}):null;
        if(nodeBinary&&nodeBinary.status!=="verified-actual-node-binary-offline-execution")result=invalid(nodeBinary.code);
        if(result.evidenceStatus==="verified-same-run-development-receipts"&&npmRuntime?.status!=="verified-actual-pinned-npm-runtime-offline-cli")result=invalid(standalone?.code||npmRuntime?.code||"npm-runtime-proof-missing");
        if(result.evidenceStatus==="verified-same-run-development-receipts"&&standalone?.status!=="verified-actual-standalone-bytes-loopback-runtime")result=invalid(standalone?.code||"standalone-payload-proof-missing");
        const preassembly = result.evidenceStatus==="verified-same-run-development-receipts"?createPreassemblyEvidence({candidate:result,run:candidateRun(),attribution:a.value,runtime:r.value,trace:t.value,native:n.value,verifiedAttribution,
          receiptSha256:result.receiptSha256,verifiedAssets:assets,verifiedNodeBinary:nodeBinary,verifiedNativeBinary:nativeBinary,verifiedStandalone:standalone,verifiedSdkPackages:sdkPackages,verifiedNonprobeNative:nonprobe,verifiedPackagedNative:packagedNative,verifiedNpmRuntime:npmRuntime,readCommitted:createCommittedBlobReader(inventory.source)}):{status:"invalid",code:result.code};
        if (preassembly.status !== "verified-preassembly-relationships-payload-unavailable") result = invalid(preassembly.code);
        else {
          const bytes=Buffer.from(`${JSON.stringify(preassembly,null,2)}\n`);
          writeFileSync(resolve(process.env.RUNNER_TEMP,"independent-preassembly-evidence.json"),bytes,{flag:"wx"});
          result.preassembly={status:preassembly.status,manifestSha256:digest(bytes),relationships:preassembly.relationships,payloadVerified:false};
        }
      }
    }
  } catch(error) { result = invalid(/^packaged-native-[a-z-]{1,40}$/.test(error?.message)?error.message:"unreadable-same-run-evidence"); }
  console.log(JSON.stringify(result));
  process.exitCode = result.evidenceStatus === "verified-same-run-development-receipts" ? 0 : 1;
}
