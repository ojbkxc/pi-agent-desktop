import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fork } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { GET } = await jiti.import("./route.ts");
const { decodeMailboxEvidence } = await jiti.import("@/lib/team-contract/mailbox-evidence.ts");
const { readDeliverableMessages } = await jiti.import("@/lib/team-engine/teammateMailbox.ts");

async function setup(t, placeholder = false) {
  const root = await mkdtemp(join(tmpdir(), "mailbox-readback-"));
  const previous = process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_TEAM_DIR;
    else process.env.PI_TEAM_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  const dir = join(root, "alpha"), inbox = join(dir, "inboxes");
  await mkdir(inbox, { recursive: true });
  const config = {
    name: "alpha", createdAt: 100, leadAgentId: "team-lead", leadSessionId: placeholder ? "unknown-session" : "lead-session",
    members: [
      { agentId: "team-lead", name: "team-lead", joinedAt: 100, cwd: "/fake", subscriptions: [] },
      { agentId: "worker-a", name: "alice", joinedAt: 100, cwd: "/fake", subscriptions: [], prompt: "private-config" },
    ],
  };
  const incarnationId = createHash("sha256").update(JSON.stringify([config.name, config.leadSessionId, config.createdAt])).digest("hex");
  const plan = {
    schemaVersion: 1, planId: "plan-1", sessionId: "lead-session", teamName: "alpha", incarnationId,
    revision: 2, state: "running", workDir: "/fake", leaderRuntime: { providerId: "test", modelId: "test" },
    members: [{ id: "plan-a", name: "alice", agentType: "worker", prompt: "private-plan", runtime: { providerId: "test", modelId: "test" } }],
    tasks: [{ id: "task-1", subject: "private-plan", ownerId: "plan-a", dependencies: [] }], createdAt: 100, updatedAt: 102,
  };
  const json = (path, value) => writeFile(path, JSON.stringify(value));
  await json(join(dir, "config.json"), config);
  await json(join(dir, "plan.json"), plan);
  if (placeholder) await json(join(dir,"desktop-lead.json"), {leadSessionId:"lead-session"});
  const request = (options={}) => {
    const team=options.team??"alpha";
    const url = new URL(`http://localhost/api/teams/${encodeURIComponent(team)}/mailbox-evidence`);
    url.searchParams.set("incarnationId",options.incarnationId??incarnationId);
    url.searchParams.set("leadSessionId",options.lead??"lead-session");
    return GET(new Request(url,{headers:options.headers??{host:"localhost"}}),{params:Promise.resolve({team})});
  };
  const hold = (i=1) => ({id:`private-id-${i}`,from:"private-sender",text:"private-message",timestamp:new Date(1700000000000+i*1000).toISOString(),read:false,wakeAttemptId:"private-token"});
  return { root,dir,inbox,config,plan,incarnationId,request,json,hold };
}
async function tree(path) {
  const entries=[];
  for (const name of (await readdir(path)).sort()) {
    const full=join(path,name), stat=await lstat(full);
    entries.push([name,stat.mtimeMs,stat.size,stat.isDirectory()?await tree(full):await readFile(full,"utf8")]);
  }
  return entries;
}

test("bounded exact mailbox scope, held-only projection, redaction and observation revision",async t=>{
  const f=await setup(t,true);
  const buffered={...f.hold(200),wakeAttemptId:undefined};
  await f.json(join(f.inbox,"alice.json"),[...Array.from({length:102},(_,i)=>f.hold(i)),buffered]);
  await writeFile(join(f.inbox,"alice.history.jsonl"),"private-history-corruption"); // never read
  await f.json(join(f.inbox,"removed-worker.json"),[f.hold(500)]);
  await mkdir(join(f.root,"beta","inboxes"),{recursive:true});
  await f.json(join(f.root,"beta","inboxes","foreign.json"),[f.hold(999)]);
  const before=await tree(f.root);
  const response=await f.request();
  assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");
  const body=await response.text();
  assert.doesNotMatch(body,/private-|lead-session|foreign|\/fake/);
  const data=decodeMailboxEvidence(JSON.parse(body),"alpha",f.incarnationId);
  assert.equal(data.total,103);assert.equal(data.rows.length,100);
  assert.equal(data.rows[0].recipient,"removed-worker");
  assert.ok(data.rows.every(row=>row.state==="wake-unconfirmed"&&row.origin==="unbound-mailbox"));
  assert.equal((await (await f.request()).json()).revision,data.revision);
  assert.deepEqual(await tree(f.root),before);
  await f.json(join(f.inbox,"removed-worker.json"),[]);
  assert.notEqual((await (await f.request()).json()).revision,data.revision);
});

test("wrong scope, untrusted origin, replaced incarnation, absent and corrupt evidence stay distinct",async t=>{
  const f=await setup(t);
  assert.equal((await f.request({incarnationId:"f".repeat(64)})).status,409);
  assert.equal((await f.request({lead:"other"})).status,409);
  assert.equal((await f.request({team:"../alpha"})).status,409);
  assert.equal((await f.request({headers:{host:"localhost",origin:"https://attacker.invalid"}})).status,403);
  assert.equal((await (await f.request()).json()).total,0);
  await writeFile(join(f.inbox,"alice.json"),"{malformed");
  assert.equal((await f.request()).status,503);
  await f.json(join(f.inbox,"alice.json"),[{...f.hold(),read:true}]);
  assert.equal((await f.request()).status,503);
  await f.json(join(f.inbox,"alice.json"),[f.hold(),f.hold()]);
  assert.equal((await f.request()).status,503);
  await rm(join(f.inbox,"alice.json"));
  await f.json(join(f.dir,"config.json"),{...f.config,createdAt:200});
  assert.equal((await f.request()).status,409);
});

test("nested mailbox link is rejected without reading foreign team contents",{skip:process.platform==="win32"},async t=>{
  const f=await setup(t);
  await f.json(join(f.root,"foreign.json"),[f.hold()]);
  await symlink(join(f.root,"foreign.json"),join(f.inbox,"alice.json"));
  assert.equal((await f.request()).status,503);
});

test("real child crash at admitted host wake is visible but not deliverable after restart",{timeout:30000},async t=>{
  const f=await setup(t);
  await f.json(join(f.dir,"lifecycle.json"),{version:1,members:{alice:{name:"alice",sessionId:"s-worker",generation:1,status:"idle",updatedAt:1}}});
  const child=fork(join(process.cwd(),"lib/team-engine/fixtures/mailbox-wake-child.mjs"),[f.root,"alpha","alice","s-worker"],{stdio:["ignore","ignore","pipe","ipc"],execArgv:[]});
  const exited=new Promise(resolve=>child.once("exit",resolve));
  const ready=new Promise((resolve,reject)=>{child.once("message",resolve);child.once("error",reject);child.once("exit",code=>reject(Error("child exit "+code)));});
  try{
    assert.deepEqual(await ready,{phase:"host-wake-admitted",sessionId:"s-worker"});
    child.kill("SIGKILL");await exited;
    const response=await f.request();
    assert.equal(response.status,200);
    const body=await response.text();assert.doesNotMatch(body,/fixture uncertain crash|wakeAttemptId|s-worker/);
    const result=decodeMailboxEvidence(JSON.parse(body),"alpha",f.incarnationId);
    assert.equal(result.total,1);assert.equal(result.rows[0].recipient,"alice");
    assert.deepEqual(await readDeliverableMessages("alice","alpha"),[]);
    assert.equal((await readFile(join(f.root,"fixture-wake-effects.jsonl"),"utf8")).trim().split("\n").length,1);
  }finally{if(child.exitCode===null&&child.signalCode===null){child.kill("SIGKILL");await exited;}}
});
