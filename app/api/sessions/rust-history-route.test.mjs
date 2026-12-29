// Actual context route with synthetic persisted v3 file only; real Rust
// artifact on explicit opt-in. No SDK model session, user history or network.
import assert from "node:assert/strict";
import {mkdtemp,mkdir,readFile,writeFile,appendFile,rm,symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test,{after} from "node:test";
import {createJiti} from "jiti";

const root=await mkdtemp(join(tmpdir(),"pi-rust-history-route-"));
const home=join(root,"home"),agent=join(home,".pi","agent"),sessions=join(agent,"sessions");
await mkdir(sessions,{recursive:true,mode:0o700});
Object.assign(process.env,{NODE_ENV:"test",PI_AGENT_INDEPENDENT_DEV:"1",NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV:"1",
  PI_INDEPENDENT_DATA_ROOT:root,PI_AGENT_HOME:home,PI_CODING_AGENT_DIR:agent,HOME:home});
after(async()=>rm(root,{recursive:true,force:true}));
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true,moduleCache:false});
const {GET:getContext}=await jiti.import("./[id]/context/route.ts");
const {cacheSessionPath,invalidateSessionPathCache,invalidateSessionManagerCache}=await jiti.import("../../../lib/session-reader.ts");
const {readPersistedRustHistory,buildRustHistoryLens}=await jiti.import("../../../lib/session-history-rust-adapter.ts");
const {independentEnvironment}=await import("../../../scripts/independent-dev.mjs");
const fixture=JSON.parse(await readFile(new URL("../../../tests/fixtures/session-history-rust-v1.json",import.meta.url),"utf8"));
const real={skip:!(process.platform==="linux"&&process.env.PI_RUST_SESSION_HISTORY_ROUTE_TEST==="1")&&"explicit pinned native artifact required"};
const stamp=fileURLToPath(new URL("../../../src-tauri/crates/session-history/target/debug/session-history.sha256",import.meta.url));
let next=0;
const req=(id,query="",signal)=>new Request("http://127.0.0.1:30142/api/sessions/"+id+"/context?"+query,{signal});
async function get(id,query="",signal){return getContext(req(id,query,signal),{params:Promise.resolve({id})});}
async function source(t,{version=3,entries=fixture.entries,foreign=false,malformed="",linked=false}={}){
  const suffix=String(++next).padStart(12,"0"),id="01a20ab5-38e4-745c-810b-"+suffix;
  const dir=join(sessions,"project-"+suffix),path=join(dir,"session.jsonl");
  await mkdir(dir,{mode:0o700});
  const bytes=Buffer.from(JSON.stringify({type:"session",version,id:foreign?"foreign":id,timestamp:"2026-01-01T00:00:00.000Z",cwd:dir})+"\n"+
    entries.map(e=>JSON.stringify(e)).join("\n")+"\n"+malformed);
  if(linked){const outside=join(root,"outside-"+suffix);await writeFile(outside,bytes);await symlink(outside,path);}
  else await writeFile(path,bytes);
  cacheSessionPath(id,path);t.after(()=>{invalidateSessionPathCache(id);invalidateSessionManagerCache(path);});
  return {id,path,bytes};
}
function enable(t){
  const old=process.env.PI_INDEPENDENT_RUST_SESSION_HISTORY;
  process.env.PI_INDEPENDENT_RUST_SESSION_HISTORY="1";
  t.after(()=>{if(old===undefined)delete process.env.PI_INDEPENDENT_RUST_SESSION_HISTORY;else process.env.PI_INDEPENDENT_RUST_SESSION_HISTORY=old;});
}
test("independent builder passes explicit opt-in only; ordinary context unchanged and disabled request denied before source",async t=>{
  for(const input of [{},{PI_INDEPENDENT_RUST_SESSION_HISTORY:"0"}]){
    assert.equal(independentEnvironment(input,root,{server:true}).PI_INDEPENDENT_RUST_SESSION_HISTORY,undefined);
  }
  assert.equal(independentEnvironment({PI_INDEPENDENT_RUST_SESSION_HISTORY:"1"},root,{server:true}).PI_INDEPENDENT_RUST_SESSION_HISTORY,"1");
  delete process.env.PI_INDEPENDENT_RUST_SESSION_HISTORY;
  const s=await source(t);
  const denied=await get("absent","rustHistory=1");assert.equal(denied.status,403);assert.equal((await denied.json()).code,"disabled");
  const ordinary=await get(s.id,"tail=1&leafId=main-leaf");assert.equal(ordinary.status,200);
  const body=await ordinary.json();assert.equal("historySource"in body,false);
  enable(t);
  const marker=process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV;process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV="0";
  try{assert.equal((await get(s.id,"rustHistory=1")).status,403);}finally{process.env.NEXT_PUBLIC_PI_AGENT_INDEPENDENT_DEV=marker;}
  const nodeEnv=process.env.NODE_ENV;process.env.NODE_ENV="production";
  try{assert.equal((await get(s.id,"rustHistory=1")).status,403);}finally{process.env.NODE_ENV=nodeEnv;}
  assert.deepEqual(await readFile(s.path),s.bytes);
});
test("real route selected native v3 page matches ordinary TS display; lens no private text or path; snapshot pins older pages",real,async t=>{
  enable(t);
  const entries=structuredClone(fixture.entries);
  entries[0].message.content=[{type:"text",text:"SYNTHETIC PRIVATE PROMPT"}];
  entries.find(e=>e.id==="extension").payload.secret="SYNTHETIC PRIVATE EXTENSION";
  const {id,path,bytes}=await source(t,{entries});
  const persisted=await readPersistedRustHistory(path,id);
  const projection=buildRustHistoryLens(persisted),serialized=JSON.stringify({lens:projection.lens,sessionToken:projection.sessionToken});
  for(const secret of ["SYNTHETIC PRIVATE PROMPT","SYNTHETIC PRIVATE EXTENSION","synthetic-provider","synthetic-model",id,path,root]) assert.ok(!serialized.includes(secret));
  const q="tail=1&leafId=main-leaf&deferThinking=1&deferMedia=1&wholeTurns=1";
  const native=await get(id,q+"&rustHistory=1");assert.equal(native.status,200,await native.clone().text());
  const result=await native.json();assert.equal(result.historySource,"rust-independent-v3");
  assert.match(result.historySnapshot,/^[0-9a-f]{64}$/);
  assert.equal(native.headers.get("cache-control"),"no-store");
  const legacy=await get(id,q);assert.equal(legacy.status,200);
  assert.deepEqual(result.context,(await legacy.json()).context);
  const before=result.context.oldestEntryId;
  const noPin=await get(id,q+"&rustHistory=1&before="+before);assert.equal(noPin.status,400);
  const duplicateQuery=await get(id,q+"&rustHistory=1&historySnapshot="+result.historySnapshot+"&historySnapshot="+"0".repeat(64));
  assert.equal(duplicateQuery.status,400);assert.equal((await duplicateQuery.json()).code,"invalid_request");
  const olderQ=q+"&before="+before;
  const older=await get(id,olderQ+"&rustHistory=1&historySnapshot="+result.historySnapshot);assert.equal(older.status,200,await older.clone().text());
  const olderLegacy=await get(id,olderQ);assert.deepEqual((await older.json()).context,(await olderLegacy.json()).context);
  assert.deepEqual(await readFile(path),bytes);
  // Inactive appended entry changes snapshot even though selected branch is unchanged.
  await appendFile(path,JSON.stringify({...entries.at(-1),id:"fresh-inactive"})+"\n");
  const stale=await get(id,olderQ+"&rustHistory=1&historySnapshot="+result.historySnapshot);
  assert.equal(stale.status,409);assert.equal((await stale.json()).code,"snapshot_changed");
});
test("native route refuses foreign/legacy/malformed/linked source, abort and missing/tampered artifact without fallback",real,async t=>{
  enable(t);
  for(const [opts,status,code] of [[{foreign:true},404,"source_unavailable"],[{version:2},409,"source_unsupported"],
    [{malformed:'{"type":"message",'},503,"source_invalid"],[{linked:true},404,"source_unavailable"],
    [{malformed:'{"type":"future","id":"dup","parentId":null,"timestamp":"t","opaque":1,"opaque":2}\n'},503,"source_invalid"],
    [{entries:[...fixture.entries,{type:"future",id:"unsafe-number",parentId:null,timestamp:"t",value:9007199254740992}]},503,"source_invalid"]]){
    const s=await source(t,opts);const r=await get(s.id,"rustHistory=1");assert.equal(r.status,status,await r.clone().text());
    assert.equal((await r.json()).code,code);assert.deepEqual(await readFile(s.path),s.bytes);
  }
  const s=await source(t),ctl=new AbortController();ctl.abort();
  assert.equal((await get(s.id,"rustHistory=1",ctl.signal)).status,499);
  const original=await readFile(stamp);
  try{
    await writeFile(stamp,"0".repeat(64)+"\n");
    const r=await get(s.id,"rustHistory=1");assert.equal(r.status,503);assert.equal((await r.json()).code,"artifact_unavailable");
    assert.deepEqual(await readFile(s.path),s.bytes);
  }finally{await writeFile(stamp,original);}
});
