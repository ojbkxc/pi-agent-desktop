/** Independent readback of a Windows Rust refusal development receipt. Not an
 * installer, native V2 support, cross-workflow attestation or release gate. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { candidateRun, sameCandidateRun } from "./independent-evidence-run.mjs";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { windowsRefusalInputPaths, windowsRefusalTest } from "./independent-windows-v2-refusal.mjs";

const root=fileURLToPath(new URL("../", import.meta.url));
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");
const sha=/^[a-f0-9]{64}$/;
const commit=/^[a-f0-9]{40,64}$/;
const invalid=code=>({schemaVersion:1,evidenceStatus:"invalid",code,desktopVerified:false,nativeV2Supported:false,releaseStatus:"blocked",licenseStatus:"unverified"});
const fields=["schemaVersion","scope","source","candidateRun","platform","architecture","test","executed","passed","failed","ignored","measured","unsupportedPlatform","pathFallback","desktopVerified","nativeV2Supported","releaseStatus","licenseStatus","evidenceInputs"].sort();
const sameFields=(obj,keys)=>obj && typeof obj==="object" && !Array.isArray(obj) && isDeepStrictEqual(Object.keys(obj).sort(),keys);
const fixedFile=path=>{
  const full=resolve(root,path);
  if(!windowsRefusalInputPaths.includes(path)||realpathSync(full)!==full||!lstatSync(full).isFile()) throw new Error("unsafe source input");
  return readFileSync(full);
};

// Windows checkout may CRLF-normalize text, but may not change a single
// non-line-ending byte. The Linux clean source fixes the canonical bytes.
function matchesWindowsFile(row,path,read) {
  if(!sameFields(row,["bytes","path","sha256"])||row.path!==path||!sha.test(row.sha256)||!Number.isSafeInteger(row.bytes)||row.bytes<1) return false;
  const original=read(path), text=original.toString("utf8");
  if(!Buffer.from(text,"utf8").equals(original)) return false;
  const crlf=Buffer.from(text.replace(/\r?\n/g,"\r\n"));
  return [original,crlf].some(bytes=>bytes.length===row.bytes&&digest(bytes)===row.sha256);
}

export function verifyWindowsRefusalReadback({bytes,expectedDigest,source,run,producerAttempt,read=fixedFile}){
  try {
    if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>65536||!sha.test(expectedDigest)||digest(bytes)!==expectedDigest) return invalid("windows-receipt-digest-mismatch");
    const receipt=JSON.parse(bytes.toString("utf8"));
    if(!sameFields(receipt,fields)||receipt.schemaVersion!==1||receipt.scope!=="verified-windows-rust-native-v2-refusal-not-desktop"
      ||receipt.platform!=="win32"||receipt.architecture!=="x64"||receipt.test!==windowsRefusalTest
      ||receipt.executed!==1||receipt.passed!==1||receipt.failed!==0||receipt.ignored!==0||receipt.measured!==0
      ||receipt.unsupportedPlatform!==true||receipt.pathFallback!==false||receipt.desktopVerified!==false||receipt.nativeV2Supported!==false
      ||receipt.releaseStatus!=="blocked"||receipt.licenseStatus!=="unverified") return invalid("windows-receipt-contract-mismatch");
    if(source?.status!=="clean"||!commit.test(source.commitSha)||!commit.test(source.treeSha)||!isDeepStrictEqual(receipt.source,source)) return invalid("windows-source-anchor-mismatch");
    if(!sameFields(receipt.candidateRun,["attempt","runId"])||!sameCandidateRun(receipt.candidateRun,run)||receipt.candidateRun.attempt!==producerAttempt) return invalid("windows-producer-run-mismatch");
    if(!Array.isArray(receipt.evidenceInputs)||receipt.evidenceInputs.length!==windowsRefusalInputPaths.length
      ||windowsRefusalInputPaths.some((path,index)=>!matchesWindowsFile(receipt.evidenceInputs[index],path,read))) return invalid("windows-input-evidence-mismatch");
    return {schemaVersion:1,evidenceStatus:"verified-same-domain-run-windows-refusal",scope:"development-negative-proof-not-desktop",source,
      producerRun:receipt.candidateRun,readbackRun:run,receiptSha256:expectedDigest,platform:receipt.platform,architecture:receipt.architecture,
      test:windowsRefusalTest,executed:1,passed:1,failed:0,ignored:0,measured:0,evidenceInputs:receipt.evidenceInputs,
      unsupportedPlatform:true,pathFallback:false,desktopVerified:false,nativeV2Supported:false,releaseStatus:"blocked",licenseStatus:"unverified"};
  }catch{return invalid("malformed-windows-receipt");}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  let result;
  try {
    if(process.argv.length!==2||process.env.GITHUB_ACTIONS!=="true"||!process.env.RUNNER_TEMP||process.platform!=="linux") throw new Error("same-domain Linux readback required");
    const dir=resolve(process.env.RUNNER_TEMP,"independent-windows-refusal-readback");
    const path=resolve(dir,"independent-windows-v2-refusal.json");
    if(realpathSync(dir)!==dir||realpathSync(path)!==path||readdirSync(dir).join("|")!=="independent-windows-v2-refusal.json") throw new Error("unexpected receipt layout");
    const stat=lstatSync(path);
    if(!stat.isFile()||stat.size<1||stat.size>65536) throw new Error("unexpected receipt size");
    const inventory=createIndependentInventory();
    if(inventory.sourceStatus!=="recorded") throw new Error("source inventory unavailable");
    result=verifyWindowsRefusalReadback({bytes:readFileSync(path),expectedDigest:process.env.WINDOWS_RECEIPT_SHA256,source:inventory.source,run:candidateRun(),producerAttempt:process.env.WINDOWS_RECEIPT_ATTEMPT});
    if(result.evidenceStatus==="verified-same-domain-run-windows-refusal") writeFileSync(resolve(process.env.RUNNER_TEMP,"independent-windows-refusal-verified.json"),`${JSON.stringify(result,null,2)}\n`,{flag:"wx"});
  }catch{result=invalid("unreadable-windows-receipt");}
  console.log(JSON.stringify(result));
  process.exitCode=result.evidenceStatus==="verified-same-domain-run-windows-refusal"?0:1;
}
