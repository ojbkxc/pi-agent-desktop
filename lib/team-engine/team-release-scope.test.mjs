import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {TeamLifecycle,MemberReleaseScopeChanged}=await jiti.import("./teamLifecycle.ts");
test("host stop of a retired session cannot park its same-name replacement",async t=>{
 const prior=process.env.PI_TEAM_PERSIST_LIFECYCLE;
 process.env.PI_TEAM_PERSIST_LIFECYCLE="0";
 let entered, finish;
 const seen=new Promise(resolve=>{entered=resolve;});
 const held=new Promise(resolve=>{finish=resolve;});
 const stops=[];
 const lifecycle=new TeamLifecycle("fixture-release-scope",{stop:async id=>{stops.push(id);entered();await held;}});
 t.after(()=>{lifecycle.dispose();if(prior===undefined)delete process.env.PI_TEAM_PERSIST_LIFECYCLE;else process.env.PI_TEAM_PERSIST_LIFECYCLE=prior;});
 const initial=await lifecycle.adopt("qa",{sessionId:"old"});
 const release=lifecycle.release("qa",{strictStop:true,expected:{generation:initial.generation,sessionId:"old"}});
 await seen;
 const replacement=await lifecycle.adopt("qa",{sessionId:"replacement"});
 finish();
 await assert.rejects(release,MemberReleaseScopeChanged);
 assert.deepEqual(stops,["old"]);
 assert.deepEqual(await lifecycle.get("qa"),replacement);
 assert.equal(replacement.status,"idle");
});
test("stale expected identity is refused before host.stop",async t=>{
 const prior=process.env.PI_TEAM_PERSIST_LIFECYCLE;process.env.PI_TEAM_PERSIST_LIFECYCLE="0";
 const stops=[],lifecycle=new TeamLifecycle("fixture-release-stale",{stop:async id=>{stops.push(id);}});
 t.after(()=>{lifecycle.dispose();if(prior===undefined)delete process.env.PI_TEAM_PERSIST_LIFECYCLE;else process.env.PI_TEAM_PERSIST_LIFECYCLE=prior;});
 const initial=await lifecycle.adopt("qa",{sessionId:"current"});
 await assert.rejects(lifecycle.release("qa",{expected:{generation:initial.generation,sessionId:"stale"}}),MemberReleaseScopeChanged);
 assert.deepEqual(stops,[]);assert.equal((await lifecycle.get("qa")).status,"idle");
});
test("guard lost immediately before durable stop receipt rename preserves original lifecycle bytes",async t=>{
 const {mkdtemp,readFile,rm}=await import("node:fs/promises");
 const {tmpdir}=await import("node:os");const {join}=await import("node:path");
 const root=await mkdtemp(join(tmpdir(),"pi-release-guard-"));
 const prior={persist:process.env.PI_TEAM_PERSIST_LIFECYCLE,dir:process.env.PI_TEAM_DIR};
 process.env.PI_TEAM_PERSIST_LIFECYCLE="1";process.env.PI_TEAM_DIR=root;
 const stops=[],lifecycle=new TeamLifecycle("guarded",{stop:async id=>{stops.push(id);}});
 t.after(async()=>{lifecycle.dispose();for(const [key,value] of [["PI_TEAM_PERSIST_LIFECYCLE",prior.persist],["PI_TEAM_DIR",prior.dir]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}await rm(root,{recursive:true,force:true});});
 const initial=await lifecycle.adopt("qa",{sessionId:"old"});
 const path=join(root,"guarded","lifecycle.json"), before=await readFile(path);
 let checks=0;
 await assert.rejects(lifecycle.release("qa",{strictStop:true,expected:{generation:initial.generation,sessionId:"old"},
   stillCurrent:()=>++checks<4}),MemberReleaseScopeChanged);
 assert.deepEqual(stops,["old"]);assert.ok(checks>=4);
 assert.deepEqual(await readFile(path),before);
 assert.deepEqual(await lifecycle.get("qa"),initial);
});
