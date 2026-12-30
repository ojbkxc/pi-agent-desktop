import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp,readFile,readdir,rm,stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diagnoseCombinedApi,combinedDiagnosticPhases,seedCombinedSession } from "./independent-combined-workbench.mjs";

test("combined workbench seeds only a fixed private synthetic transcript; never overwrites",async()=>{
  const root=await mkdtemp(join(tmpdir(),"combined-workbench-test-"));
  try{
    const agent=join(root,"agent");
    await seedCombinedSession(agent);
    const dir=join(agent,"sessions","combined-workbench-fixture");
    const files=await readdir(dir);assert.equal(files.length,1);
    const path=join(dir,files[0]),rows=(await readFile(path,"utf8")).trim().split("\n").map(JSON.parse);
    assert.equal(rows[0].id,"independent-combined-workbench-fixture");
    assert.equal(rows[0].cwd,join(agent,"chats","fixed-combined-fixture"));
    assert.equal(rows[1].message.role,"user");
    assert.equal(rows[2].parentId,rows[1].id);
    assert.equal(rows[2].message.provider,"synthetic");
    assert.equal(rows[2].message.content[0].text,"combined-workbench-fixed-synthetic-reply");
    if(process.platform!=="win32")assert.equal((await stat(path)).mode&0o777,0o600);
    await assert.rejects(seedCombinedSession(agent),{code:"EEXIST"});
    assert.deepEqual((await readdir(agent)).sort(),["chats","sessions"]);
  }finally{await rm(root,{recursive:true,force:true});}
});
test("combined observer only navigates a fixed synthetic row and checks actual rendered production workbench",async()=>{
  const js=await readFile(new URL("../src-tauri/src/combined_workbench_probe.js",import.meta.url),"utf8");
  for(const check of ["native-desktop","/_next/static/",".sidebar-project-tree",".chat-input-textarea","data-entry-id","/api/sessions","/api/updates?refresh=1","report_independent_combined_workbench_probe","quit_app"])assert.ok(js.includes(check),check);
  assert.doesNotMatch(js,/document\.createElement|innerHTML\s*=|method:\s*["']POST/);
  const native=await readFile(new URL("../src-tauri/src/combined_workbench_probe.rs",import.meta.url),"utf8");
  for(const check of ["PI_INDEPENDENT_COMBINED_WORKBENCH_PROBE","pi-independent-native-smoke-combined-","independent_runtime_configured","independent_probe_temp_root","read_lock_pid","Some(30142)","custom-protocol"])assert.ok(native.includes(check),check);
});

test("combined failure diagnostics expose only exact fixed checkpoints, never response text or paths",async()=>{
  const token="synthetic-secret-never-logged",fixture="independent-combined-workbench-fixture";
  const urls=[];
  const fetcher=async(url,opts)=>{
    urls.push(url);assert.equal(opts.headers["x-pi-desktop-token"],token);
    const path=new URL(url).pathname;
    if(path==="/api/sessions")return Response.json({sessions:[{id:fixture,firstMessage:"combined-workbench-fixed-synthetic-session",path:"private-synthetic-path"}],runningSessionIds:[]});
    if(path==="/api/sessions/"+fixture)return Response.json({sessionId:fixture,leafId:"combined-assistant",context:{entryIds:["combined-user","combined-assistant"]},filePath:"private-synthetic-path"});
    return Response.json({error:"Independent development has no configured release feed"},{status:403});
  };
  const result=await diagnoseCombinedApi(token,fetcher);
  assert.equal(result.list.exactlyOneFixture,true);assert.equal(result.detail.expectedHistoryIds,true);assert.equal(result.update.denied,true);
  assert.ok(urls.every(url=>url.startsWith("http://127.0.0.1:30142/")));
  assert.doesNotMatch(JSON.stringify(result),/synthetic-secret|private-synthetic-path/);
  const errorResult=await diagnoseCombinedApi(token,async()=>Response.json({error:"TypeError: secret path abc is not a function"},{status:500}));
  assert.equal(errorResult.detail.status,500);assert.equal(errorResult.detail.errorKind,"missing-function");assert.doesNotMatch(JSON.stringify(errorResult),/secret path/);
  const source=await readFile(new URL("../src-tauri/src/combined_workbench_probe.rs",import.meta.url),"utf8");
  const observer=await readFile(new URL("../src-tauri/src/combined_workbench_probe.js",import.meta.url),"utf8");
  for(const phase of combinedDiagnosticPhases){assert.ok(source.includes('"'+phase+'"'));assert.ok(observer.includes('checkpoint("'+phase+'")'));}
  assert.equal(new Set(combinedDiagnosticPhases).size,combinedDiagnosticPhases.length);
  assert.deepEqual([...new Set([...observer.matchAll(/checkpoint\("([^"]+)"\)/g)].map(m=>m[1]))].sort(),[...combinedDiagnosticPhases].sort());
});
