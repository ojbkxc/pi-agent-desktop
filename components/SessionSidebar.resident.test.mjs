import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

const source=await readFile(new URL("./SessionSidebar.tsx",import.meta.url),"utf8");
function extract(start,end){
  const a=source.indexOf(start),b=source.indexOf(end,a+1);
  assert.ok(a>=0&&b>a);
  return source.slice(a,b);
}
const load=extract("  const reloadResident = useCallback","\n  // 与运行态同一节奏");
const remove=extract("  const unpinResident = useCallback","\n  const renderChatFamily");
const resident={sessionId:"resident-a",mode:"fixture",pinnedAt:"2026-01-01"};
const other={sessionId:"resident-b",mode:"fixture",pinnedAt:"2026-01-02"};
const turn=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(){
  const reads=[],deletes=[];
  const context=vm.createContext({
    residentSessions:[resident,other],residentLoadIdRef:{current:0},pendingResidentUnpinsRef:{current:new Set()},
    useCallback:fn=>fn,
    setResidentSessions(value){context.residentSessions=typeof value==="function"?value(context.residentSessions):value;},
    fetch(url,options){
      const gate=Promise.withResolvers();
      if(options?.method==="DELETE"){
        assert.match(url,/^\/api\/pinned-sessions\?id=resident-[ab]$/);
        deletes.push(gate);
      }else{
        assert.equal(url,"/api/pinned-sessions");
        reads.push(gate);
      }
      return gate.promise;
    },
  });
  vm.runInContext(stripTypeScriptTypes(load+remove+"\nglobalThis.reload=reloadResident;globalThis.unpin=unpinResident;"),context);
  async function finishRead(index,rows){
    assert.ok(reads[index],"expected actual list read");
    reads[index].resolve({ok:true,json:async()=>({sessions:rows})});
    await turn();
  }
  return {context,reads,deletes,finishRead,ids:()=>context.residentSessions.map(row=>row.sessionId)};
}

test("old resident GET cannot reinsert a successfully unpinned row after a newer refresh",async()=>{
  const f=fixture();
  const old=f.context.reload();
  const deleting=f.context.unpin(resident.sessionId);
  assert.deepEqual([...f.ids()],[other.sessionId]);
  f.deletes[0].resolve({ok:true});
  await deleting;
  await f.finishRead(1,[{...other,mode:"updated"}]);
  assert.deepEqual([...f.ids()],[other.sessionId]);
  await f.finishRead(0,[resident,other]);
  await old;
  assert.deepEqual([...f.ids()],[other.sessionId],"an older poll must not resurrect the removed row");
  assert.equal(f.context.residentSessions[0].mode,"updated","latest unrelated row remains");
  const later=f.context.reload();
  await f.finishRead(2,[resident,other]);
  await later;
  assert.deepEqual([...f.ids()],[resident.sessionId,other.sessionId],"a new server-side pin is visible in a future poll");
});

test("polls during pending unpin preserve other rows without showing pending row or issuing duplicate delete",async()=>{
  const f=fixture();
  const deleting=f.context.unpin(resident.sessionId);
  const poll=f.context.reload();
  const additional={sessionId:"new-resident",mode:"fixture",pinnedAt:"2026-01-03"};
  await f.finishRead(0,[resident,other,additional]);
  await poll;
  assert.deepEqual([...f.ids()],[other.sessionId,additional.sessionId],"only exact pending unpin row is hidden");
  await f.context.unpin(resident.sessionId);
  assert.equal(f.deletes.length,1,"same in-flight item cannot send a second DELETE");
  // An unsuccessful server response is reconciled, not falsely reported as removed.
  f.deletes[0].resolve({ok:false,status:503});
  await deleting;
  await f.finishRead(1,[resident,other,additional]);
  assert.deepEqual([...f.ids()],[resident.sessionId,other.sessionId,additional.sessionId]);
  assert.equal(f.context.pendingResidentUnpinsRef.current.size,0);
});


test("concurrent distinct unpins reconcile each row independently, including an uncertain transport failure",async()=>{
  const f=fixture();
  const a=f.context.unpin(resident.sessionId);
  const b=f.context.unpin(other.sessionId);
  assert.equal(f.deletes.length,2);
  assert.deepEqual([...f.ids()],[]);
  f.deletes[0].resolve({ok:true});
  await a;
  // B is still pending. The new server list can keep other pins visible,
  // including a re-pin of A, but may not reveal B yet.
  const additional={sessionId:"resident-c",mode:"fixture",pinnedAt:"2026-01-03"};
  await f.finishRead(0,[resident,other,additional]);
  assert.deepEqual([...f.ids()],[resident.sessionId,additional.sessionId]);
  f.deletes[1].reject(new Error("synthetic offline"));
  await b;
  await f.finishRead(1,[resident,other,additional]);
  assert.deepEqual([...f.ids()],[resident.sessionId,other.sessionId,additional.sessionId]);
  assert.equal(f.context.pendingResidentUnpinsRef.current.size,0);
});
