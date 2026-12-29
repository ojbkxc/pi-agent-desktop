import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createIndependentInventory } from "./independent-release-inventory.mjs";
import { confirmedWindowsRefusal, windowsRefusalInputPaths, windowsRefusalTest } from "./independent-windows-v2-refusal.mjs";
import { verifyWindowsRefusalReadback } from "./independent-windows-refusal-readback.mjs";
const source={status:"clean",commitSha:"a".repeat(40),treeSha:"b".repeat(40)};
const run={runId:"123",attempt:"2"},producer={runId:"123",attempt:"1"};
const digest=b=>createHash("sha256").update(b).digest("hex");
const read=p=>readFileSync(new URL(`../${p}`,import.meta.url));
const windowsRead=p=>windowsRefusalInputPaths.includes(p)?Buffer.from(read(p).toString("utf8").replace(/\r?\n/g,"\r\n")):read(p);
const inventory=createIndependentInventory({source,read:windowsRead});
const receipt=confirmedWindowsRefusal({platform:"win32",architecture:"x64",exitCode:0,stdout:`running 1 test\r\ntest ${windowsRefusalTest} ... ok\r\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 72 filtered out; finished in 0.01s\r\n`,inventory,run:producer});
const check=(value=receipt,overrides={})=>{
  const bytes=Buffer.from(JSON.stringify(value));
  return verifyWindowsRefusalReadback({bytes,expectedDigest:digest(bytes),source,run,producerAttempt:"1",read,...overrides});
};
test("Windows receipt readback binds exact digest, source tree, run/attempt and CRLF source bytes without native V2 claim",()=>{
  const r=check();
  assert.equal(r.evidenceStatus,"verified-same-domain-run-windows-refusal");
  assert.equal(r.producerRun.attempt,"1");assert.equal(r.readbackRun.attempt,"2");
  assert.equal(r.nativeV2Supported,false);assert.equal(r.pathFallback,false);assert.equal(r.desktopVerified,false);
  assert.equal(r.releaseStatus,"blocked");assert.equal(r.licenseStatus,"unverified");
  assert.equal(r.evidenceInputs.length,windowsRefusalInputPaths.length);
  assert.equal(check(receipt,{expectedDigest:"0".repeat(64)}).code,"windows-receipt-digest-mismatch");
  assert.equal(check(receipt,{source:{...source,treeSha:"c".repeat(40)}}).code,"windows-source-anchor-mismatch");
  assert.equal(check(receipt,{run:{...run,runId:"456"}}).code,"windows-producer-run-mismatch");
  assert.equal(check(receipt,{producerAttempt:"2"}).code,"windows-producer-run-mismatch");
  assert.equal(check(receipt,{run:{...run,attempt:"0"}}).code,"windows-producer-run-mismatch");
});
test("Windows receipt rejects platform/schema/readback scope and exact source mismatches even with matching digest",()=>{
  for(const patch of [{platform:"linux"},{architecture:"arm64"},{executed:0},{passed:0},{failed:1},{ignored:1},{measured:1},{nativeV2Supported:true},{desktopVerified:true},{pathFallback:true},{unsupportedPlatform:false},{releaseStatus:"ready"},{licenseStatus:"verified"},{extra:1}]){
    assert.equal(check({...receipt,...patch}).code,"windows-receipt-contract-mismatch");
  }
  for(const inputs of [receipt.evidenceInputs.slice(1),[...receipt.evidenceInputs,receipt.evidenceInputs[0]],[...receipt.evidenceInputs].reverse(),receipt.evidenceInputs.map((row,i)=>i?row:{...row,sha256:"a".repeat(64)})]){
    assert.equal(check({...receipt,evidenceInputs:inputs}).code,"windows-input-evidence-mismatch");
  }
  assert.equal(check(receipt,{read:p=>Buffer.concat([read(p),Buffer.from("unapproved")])}).code,"windows-input-evidence-mismatch");
  assert.equal(check(receipt,{bytes:Buffer.alloc(65537)}).code,"windows-receipt-digest-mismatch");
});
