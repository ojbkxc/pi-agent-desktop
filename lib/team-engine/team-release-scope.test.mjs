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
   stillCurrent:()=>++checks<5}),MemberReleaseScopeChanged);
 assert.deepEqual(stops,["old"]);assert.ok(checks>=5);
 assert.deepEqual(await readFile(path),before);
 assert.deepEqual(await lifecycle.get("qa"),initial);
});

test("an old lifecycle cannot overwrite a same-name replacement or a newer sibling snapshot",async t=>{
 const {mkdtemp,readFile,writeFile,mkdir,rename,rm}=await import("node:fs/promises");
 const {tmpdir}=await import("node:os");const {join}=await import("node:path");
 const root=await mkdtemp(join(tmpdir(),"pi-stale-lifecycle-"));
 const prior={persist:process.env.PI_TEAM_PERSIST_LIFECYCLE,dir:process.env.PI_TEAM_DIR};
 process.env.PI_TEAM_PERSIST_LIFECYCLE="1";process.env.PI_TEAM_DIR=root;
 const stops=[],lifecycle=new TeamLifecycle("team",{stop:async id=>{stops.push(id);}});
 t.after(async()=>{lifecycle.dispose();for(const [key,value] of [["PI_TEAM_PERSIST_LIFECYCLE",prior.persist],["PI_TEAM_DIR",prior.dir]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}await rm(root,{recursive:true,force:true});});
 const initial=await lifecycle.adopt("qa",{sessionId:"old"});
 await lifecycle.adopt("other",{sessionId:"old-other"});
 const dir=join(root,"team"), path=join(dir,"lifecycle.json");
 const original=await readFile(path);
 const newer=JSON.parse(original.toString("utf8"));
 newer.members.other={...newer.members.other,sessionId:"new-other",generation:2};
 await writeFile(path,JSON.stringify(newer));
 const bytes=await readFile(path);
 await assert.rejects(lifecycle.markRunning("qa"));
 await assert.rejects(lifecycle.release("qa"),MemberReleaseScopeChanged);
 assert.deepEqual(stops,[]);
 assert.deepEqual(await readFile(path),bytes);
 assert.deepEqual(await lifecycle.get("qa"),initial);
 assert.equal(await lifecycle.hasReadFailure(),true);
 await writeFile(path,original);
 await assert.rejects(lifecycle.markIdle("qa"));
 assert.deepEqual(await readFile(path),original);
 await writeFile(path,bytes);
 // Fresh lifecycle can operate on the actual snapshot; later name reuse cannot
 // authorize a retired registry's asynchronous mutation.
 const reopened=new TeamLifecycle("team",{stop:async()=>{}});
 t.after(()=>reopened.dispose());
 await reopened.markRunning("qa");
 const retired=join(root,"retired");
 await rename(dir,retired);await mkdir(dir);
 const replacement={version:1,members:{qa:{name:"qa",sessionId:"replacement",status:"running",generation:1,updatedAt:1}}};
 await writeFile(path,JSON.stringify(replacement));
 const replacementBytes=await readFile(path);
 await assert.rejects(reopened.markIdle("qa"));
 assert.deepEqual(await readFile(path),replacementBytes);
});

test("idle timer from a retired lifecycle never recreates or parks its replacement",async t=>{
 const {mkdtemp,readFile,writeFile,mkdir,rename,rm}=await import("node:fs/promises");
 const {tmpdir}=await import("node:os");const {join}=await import("node:path");
 const root=await mkdtemp(join(tmpdir(),"pi-idle-lifecycle-"));
 const keys=["PI_TEAM_PERSIST_LIFECYCLE","PI_TEAM_DIR","PI_TEAM_IDLE_TTL_MS"];
 const prior=keys.map(key=>[key,process.env[key]]);
 process.env.PI_TEAM_PERSIST_LIFECYCLE="1";process.env.PI_TEAM_DIR=root;process.env.PI_TEAM_IDLE_TTL_MS="100";
 const lifecycle=new TeamLifecycle("team",{stop:async()=>{}});
 t.after(async()=>{lifecycle.dispose();for(const [key,value] of prior){if(value===undefined)delete process.env[key];else process.env[key]=value;}await rm(root,{recursive:true,force:true});});
 const initial=await lifecycle.adopt("qa",{sessionId:"old"});
 const dir=join(root,"team"),path=join(dir,"lifecycle.json"),retired=join(root,"retired");
 await rename(dir,retired);await mkdir(dir);
 const replacement={version:1,members:{qa:{name:"qa",sessionId:"new",status:"running",generation:1,updatedAt:1}}};
 await writeFile(path,JSON.stringify(replacement));
 const bytes=await readFile(path);
 await new Promise(resolve=>setTimeout(resolve,250));
 assert.deepEqual(await readFile(path),bytes);
 assert.deepEqual(await lifecycle.get("qa"),initial);
});
