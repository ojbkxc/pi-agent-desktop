import assert from "node:assert/strict";
import test from "node:test";
import {fork} from "node:child_process";
import {mkdtemp,mkdir,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{interopDefault:true});
const {DurableAdmissionPrototype}=await jiti.import("./durable-admission.ts");
const childFile=fileURLToPath(new URL("./fixtures/durable-admission-child.mjs",import.meta.url));
const fixtureTest=(name,fn)=>test(name,{skip:process.platform==="win32",timeout:30000},fn);
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),"durable-admission-fixture-"));
  const children=new Set();
  t.after(async()=>{
    await Promise.all([...children].map(async c=>{if(c.exitCode===null&&c.signalCode===null){c.kill("SIGKILL");await c.exited;} }));
    await rm(root,{recursive:true,force:true});
  });
  const team=async name=>{
    const dir=join(root,name),id={teamId:name,incarnationId:name+"-inc-1"};
    await mkdir(dir);
    const admission=new DurableAdmissionPrototype(dir,id,500);
    await admission.initialize();
    return {dir,id,admission};
  };
  const spawn=(team,command,args)=>{
    const c=fork(childFile,[team.dir,JSON.stringify(team.id),command,JSON.stringify(args)],{stdio:["ignore","ignore","pipe","ipc"],execArgv:[]});
    children.add(c);
    const messages=[],waiters=[];
    let errors="";
    c.stderr.on("data",chunk=>{errors+=String(chunk);});
    c.on("message",message=>{const waiter=waiters.shift();if(waiter)waiter.resolve(message);else messages.push(message);});
    c.exited=new Promise(resolve=>c.once("exit",(code,signal)=>{
      const error=Error("Fixture child exited before message: "+code+"/"+signal+" "+errors);
      for(const w of waiters.splice(0))w.reject(error);
      children.delete(c);resolve({code,signal});
    }));
    c.next=()=>{
      if(messages.length)return Promise.resolve(messages.shift());
      if(c.exitCode!==null||c.signalCode!==null)return Promise.reject(Error("Child already exited: "+errors));
      const waiter=Promise.withResolvers();waiters.push(waiter);return waiter.promise;
    };
    return c;
  };
  const run=async(team,command,args)=>{
    const c=spawn(team,command,args),message=await c.next();
    assert.equal((await c.exited).code,0);
    return message;
  };
  return {team,spawn,run};
}
const effectCount=async f=>{
  try{return (await readFile(join(f.dir,"fixture-effects.jsonl"),"utf8")).trim().split("\n").filter(Boolean).length;}
  catch(error){if(error.code==="ENOENT")return 0;throw error;}
};
const empty={drained:true,pending:0,uncertain:0};

fixtureTest("two real processes race same operation; close atomically invalidates reserved preflight across reopen",async t=>{
  const {team,run}=await fixture(t),f=await team("alpha");
  const replies=await Promise.all([run(f,"reserve",{operationId:"same-operation",epoch:1}),run(f,"reserve",{operationId:"same-operation",epoch:1})]);
  assert.equal(replies.filter(x=>x.ok).length,1);
  assert.equal(replies.find(x=>!x.ok).code,"duplicate");
  const token=replies.find(x=>x.ok).result;
  const closed=await run(f,"close",{epoch:1});
  assert.equal(closed.ok,true);assert.equal(closed.result.epoch,2);
  assert.equal(closed.result.intents[0].status,"never-started");
  assert.deepEqual(await f.admission.drain(2,0),empty);
  assert.equal((await run(f,"reopen",{epoch:2})).result.epoch,3);
  assert.equal((await run(f,"begin",{token})).code,"blocked");
  assert.equal((await run(f,"reserve",{operationId:"same-operation",epoch:3})).code,"duplicate");
  assert.equal(await effectCount(f),0);
});

fixtureTest("held started effect cannot be mistaken for drained; independent team proceeds and exact late receipt settles",async t=>{
  const {team,spawn,run}=await fixture(t),a=await team("alpha"),b=await team("beta");
  const token=await a.admission.reserve("held",1);
  const worker=spawn(a,"begin-hold",{token});
  assert.deepEqual(await worker.next(),{ok:true,phase:"started"});
  assert.equal(await effectCount(a),1);
  assert.equal((await b.admission.reserve("independent",1)).epoch,1);
  const closed=await run(a,"close",{epoch:1});assert.equal(closed.ok,true);
  assert.equal((await run(a,"reserve",{operationId:"new",epoch:2})).code,"blocked");
  assert.deepEqual(await a.admission.drain(2,15),{drained:false,pending:1,uncertain:0});
  await assert.rejects(a.admission.reopen(2),{code:"blocked"});
  // Exact receipt required; foreign token cannot clear a closing team.
  await assert.rejects(a.admission.finish({...token,reservationId:"foreign"},{status:"confirmed",receiptId:"wrong"}),{code:"blocked"});
  worker.send("confirmed");
  assert.deepEqual(await worker.next(),{ok:true,result:{finished:true}});
  assert.equal((await worker.exited).code,0);
  assert.deepEqual(await a.admission.drain(2,50),empty);
  assert.equal((await a.admission.reopen(2)).epoch,3);
  assert.equal(await effectCount(a),1);
  await assert.rejects(a.admission.begin(token),{code:"blocked"});
});

fixtureTest("child crash after durable begin retains unresolved intent across fresh process reads; no automatic reissue",async t=>{
  const {team,spawn,run}=await fixture(t),a=await team("alpha");
  const token=await a.admission.reserve("crash",1);
  const worker=spawn(a,"begin-hold",{token});
  assert.deepEqual(await worker.next(),{ok:true,phase:"started"});
  worker.kill("SIGKILL");assert.equal((await worker.exited).signal,"SIGKILL");
  assert.equal((await run(a,"reserve",{operationId:"crash",epoch:1})).code,"duplicate");
  assert.equal((await run(a,"begin",{token})).code,"blocked");
  assert.equal(await effectCount(a),1);
  await a.admission.close(1);
  assert.deepEqual((await run(a,"drain",{epoch:2,timeout:20})).result,{drained:false,pending:1,uncertain:0});
  assert.equal((await run(a,"reopen",{epoch:2})).code,"blocked");
  assert.equal((await a.admission.inspect()).intents[0].status,"started");
});

fixtureTest("explicit unknown receipt remains durable and abandoned lock cannot be stolen",async t=>{
  const {team,spawn,run}=await fixture(t),a=await team("alpha"),b=await team("beta");
  const token=await a.admission.reserve("uncertain",1),worker=spawn(a,"begin-hold",{token});
  await worker.next();worker.send("uncertain");await worker.next();await worker.exited;
  await a.admission.close(1);
  assert.deepEqual(await a.admission.drain(2,20),{drained:false,pending:0,uncertain:1});
  await assert.rejects(a.admission.reopen(2),{code:"blocked"});
  await assert.rejects(a.admission.finish(token,{status:"confirmed",receiptId:"pretend"}),{code:"blocked"});
  const locked=spawn(b,"abandon-lock",{});
  assert.deepEqual(await locked.next(),{ok:true,phase:"lock-held"});
  locked.kill("SIGKILL");await locked.exited;
  assert.equal((await run(b,"reserve",{operationId:"should-not-run",epoch:1,lockTimeout:30})).code,"busy");
  assert.deepEqual(await b.admission.drain(1,20),{drained:false,pending:null,uncertain:null});
  assert.equal(await effectCount(b),0);
});

fixtureTest("missing, malformed, foreign, and stale journal never initialize implicitly",async t=>{
  const {team,run}=await fixture(t),a=await team("alpha");
  const path=join(a.dir,"durable-admission.prototype.v1.json");
  const original=await readFile(path,"utf8");
  await rm(path);
  assert.equal((await run(a,"reserve",{operationId:"missing",epoch:1})).code,"blocked");
  await writeFile(path,"{");
  assert.equal((await run(a,"reserve",{operationId:"corrupt",epoch:1})).code,"invalid");
  await writeFile(path,JSON.stringify({...JSON.parse(original),schemaVersion:2}));
  await assert.rejects(a.admission.inspect(),{code:"invalid"});
  await writeFile(path,original);
  const foreign=new DurableAdmissionPrototype(a.dir,{...a.id,incarnationId:"different"});
  await assert.rejects(foreign.reserve("foreign",1),{code:"blocked"});
  await a.admission.close(1);
  await assert.rejects(a.admission.close(1),{code:"blocked"});
  assert.equal(await effectCount(a),0);
});
