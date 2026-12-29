import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,mkdir,writeFile,rm } from "node:fs/promises";
import { dirname,join } from "node:path";
import { tmpdir } from "node:os";
import { verifyOverlayDynamicModules,runtimeModuleChecks } from "./independent-runtime-module-probe.mjs";

test("fixed actual Node import process requires every local module and exact bundle selection (synthetic module fixtures, not real SDK/native support)",{skip:process.platform!=="linux"},async t=>{
  const root=await mkdtemp(join(tmpdir(),"module-import-fixture-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const runtime=join(root,"runtime"),put=async(path,bytes)=>{
    const full=join(runtime,path);await mkdir(dirname(full),{recursive:true});await writeFile(full,bytes);
  };
  async function pkg(name,exports,entry="index.js"){
    await put("node_modules/"+name+"/package.json",JSON.stringify({name,type:"module",main:entry}));
    await put("node_modules/"+name+"/"+entry,exports);
  }
  await pkg("@earendil-works/pi-coding-agent","export function getAgentDir(){}","dist/bundle/index.js");
  await pkg("jiti","export function createJiti(){}");
  await pkg("quickjs-wasi","export class QuickJS{}");
  await put("node_modules/quickjs-wasi/quickjs.wasm",Buffer.from("0061736d01000000","hex"));
  await pkg("koffi","export function load(){}");
  await pkg("@earendil-works/pi-ai","export function stream(){}; export function streamSimple(){}","dist/api/bedrock-converse-stream.js");
  for(const name of ["@aws-sdk/client-bedrock-runtime","@smithy/node-http-handler","http-proxy-agent","https-proxy-agent"])await pkg(name,"export const fixture=1;");
  const opts={runtime,nodePath:process.execPath,isolated:join(root,"isolated"),overlayLayoutSha256:"a".repeat(64)};
  const result=await verifyOverlayDynamicModules(opts);
  assert.deepEqual(result.checks,runtimeModuleChecks);
  assert.equal(result.status,"verified-actual-local-runtime-module-imports");
  assert.equal(result.modelCalls,false);
  assert.equal(result.payloadVerified,false);
  await rm(join(runtime,"node_modules/http-proxy-agent"),{recursive:true});
  await assert.rejects(verifyOverlayDynamicModules({...opts,isolated:join(root,"isolated2")}),/module-load-failed/);
});
