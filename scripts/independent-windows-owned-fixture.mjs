/** Test-only actual Windows NTFS acceptance. No production profile or V2
 * capability is opened and no secure Windows runtime support is claimed. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { candidateRun } from "./independent-evidence-run.mjs";
import { windowsCompilerEnvironment } from "./independent-windows-v2-refusal.mjs";

const root=realpathSync(fileURLToPath(new URL("../",import.meta.url)));
export const fixtureName="windows_owned_fixture_real";
export const fixtureMarker="windows-owned-fixture-v1: local-ntfs file-id hardlink reparse-leaf fresh-create lease-cross-process crash-release cleanup verified";
export const fixtureArguments=["test","--manifest-path","src-tauri/crates/team-store/Cargo.toml","--locked","--offline","--test","windows_owned_fixture","--","--ignored","--exact",fixtureName,"--nocapture"];
const inputs=["src-tauri/crates/team-store/Cargo.toml","src-tauri/crates/team-store/Cargo.lock","src-tauri/crates/team-store/tests/windows_owned_fixture.rs","scripts/independent-windows-owned-fixture.mjs",".github/workflows/independent-domain.yml"].sort();
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");

function sourceProof(){
  const inv=createIndependentInventory();
  if(inv.sourceStatus!=="recorded"||inv.source.status!=="clean")throw new Error("source-anchor");
  return {source:inv.source,inputs:inputs.map(path=>{
    const file=resolve(root,path);
    if(realpathSync(file)!==file||!lstatSync(file).isFile())throw new Error("fixture-source-input");
    const bytes=readFileSync(file);
    if(!bytes.length||bytes.length>2*1024*1024)throw new Error("fixture-source-size");
    return {path,bytes:bytes.length,sha256:digest(bytes)};
  })};
}
export function verifyFixtureExecution({platform,architecture,exitCode,stdout}){
  if(platform!=="win32"||architecture!=="x64"||exitCode!==0||typeof stdout!=="string")return false;
  const lines=stdout.split(/\r?\n/), markerLine=lines.filter(x=>x===fixtureMarker||x===`test ${fixtureName} ... ${fixtureMarker}`);
  const named=lines.filter(x=>x===`test ${fixtureName} ... ok`||x===`test ${fixtureName} ... ${fixtureMarker}`);
  return lines.filter(x=>x==="running 1 test").length===1&&markerLine.length===1&&named.length===1
    &&(named[0].endsWith(" ... ok")||lines.filter(x=>x==="ok").length===1)
    &&lines.filter(x=>/^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in /.test(x)).length===1;
}
/** Retain bounded, non-sensitive failure categories/codes/known source
 * positions from the isolated fixture. Never echo diagnostics, paths, panic
 * payloads, environment variables or command output. These are diagnostic
 * hints only; no result from this function grants acceptance. */
export function summarizeFixtureFailure(test){
  const stdout=typeof test?.stdout==="string"?test.stdout:"",stderr=typeof test?.stderr==="string"?test.stderr:"";
  const text=(stdout+"\n"+stderr).slice(0,8*1024*1024);
  const rustErrorCodes=[...new Set([...text.matchAll(/\berror\[(E\d{4})\]/g)].map(m=>m[1]))].slice(0,8);
  const locations=new Map();
  for(const match of text.matchAll(/\b(windows_owned_fixture\.rs|owned-team-v2-session-rehearsal\.rs):(\d{1,5}):(\d{1,4})\b/g)){
    const item={file:match[1],line:Number(match[2]),column:Number(match[3])};
    const key=JSON.stringify(item);
    if(!locations.has(key)&&locations.size<8)locations.set(key,item);
  }
  const launched=/^running 1 test\r?$/m.test(stdout);
  const failed=/^test result: FAILED\./m.test(stdout);
  const failureKind=test?.error?"spawn-or-output-error":rustErrorCodes.length||/could not compile/.test(text)?"compile-failed":failed?"fixture-failed":launched?"fixture-evidence-missing":"unclassified";
  return {failureKind,testStarted:launched,testFailed:failed,rustErrorCodes,knownSourcePositions:[...locations.values()]};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  let target,test,phase="runner-context";
  try{
    if(process.argv.length!==2||process.platform!=="win32"||process.arch!=="x64"||process.env.GITHUB_ACTIONS!=="true"||process.env.PI_WINDOWS_OWNED_FIXTURE_TEST!=="1"||!process.env.RUNNER_TEMP)throw new Error("actual-opted-in-Windows-runner-required");
    phase="source-anchor";const before=sourceProof();
    target=mkdtempSync(join(process.env.RUNNER_TEMP,"independent-windows-fixture-target-"));
    phase="exact-fixture-execution";
    test=spawnSync("cargo",fixtureArguments,{cwd:root,encoding:"utf8",maxBuffer:4*1024*1024,env:{...windowsCompilerEnvironment(),CARGO_TERM_COLOR:"never",CARGO_TARGET_DIR:target,PI_WINDOWS_OWNED_FIXTURE_TEST:"1",RUNNER_TEMP:process.env.RUNNER_TEMP}});
    if(!verifyFixtureExecution({platform:process.platform,architecture:process.arch,exitCode:test.status,stdout:test.stdout}))throw new Error("exact-fixture-not-verified");
    phase="source-readback";const after=sourceProof();
    if(!isDeepStrictEqual(before,after))throw new Error("fixture-source-changed");
    const receipt={schemaVersion:1,scope:"actual-Windows-NTFS-fixture-not-production-support",source:after.source,evidenceInputs:after.inputs,run:candidateRun(),platform:"win32",architecture:"x64",test:fixtureName,executed:1,passed:1,failed:0,ignored:0,
      checks:["local-ntfs","file-id","hardlink","reparse-leaf","fresh-create","lease-cross-process","crash-release","cleanup"],nativeV2Supported:false,desktopVerified:false,productionStorageVerified:false,releaseStatus:"blocked",licenseStatus:"unverified"};
    writeFileSync(join(process.env.RUNNER_TEMP,"independent-windows-owned-fixture.json"),`${JSON.stringify(receipt,null,2)}\n`,{flag:"wx"});
    console.log(JSON.stringify(receipt));
  }catch{
    // No arbitrary Rust output or paths. A real privilege/NTFS/fixture failure
    // is an explicit red job, never a skip or silently-accepted result.
    console.error(JSON.stringify({status:"windows-owned-fixture-not-verified",phase,exitCode:Number.isInteger(test?.status)?test.status:null,markerObserved:typeof test?.stdout==="string"&&test.stdout.includes(fixtureMarker),diagnostic:summarizeFixtureFailure(test),nativeV2Supported:false,desktopVerified:false,productionStorageVerified:false}));
    process.exitCode=1;
  }finally{if(target)rmSync(target,{recursive:true,force:true});}
}
