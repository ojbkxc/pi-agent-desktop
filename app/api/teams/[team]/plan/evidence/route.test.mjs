import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,writeFile,readFile,readdir,lstat,rm,symlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createJiti} from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()},interopDefault:true});
const {GET}=await jiti.import("./route.ts");
const {admitApproval,approvalRecordName}=await jiti.import("@/lib/agent-teams-plan-approval.ts");
const {readTeamWorkbench}=await jiti.import("@/lib/agent-teams-swimlane-store.ts");
const {decodePlanApprovalObservation}=await jiti.import("@/lib/team-contract/plan-approval-observation.ts");
const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function fixture(t,placeholder=true){
  const root=await mkdtemp(join(tmpdir(),"plan-evidence-"));
  const prior=process.env.PI_TEAM_DIR;
  process.env.PI_TEAM_DIR=root;
  t.after(async()=>{if(prior===undefined)delete process.env.PI_TEAM_DIR;else process.env.PI_TEAM_DIR=prior;await rm(root,{recursive:true,force:true});});
  const teamId="alpha",dir=join(root,teamId);
  await mkdir(dir);
  const config={name:teamId,createdAt:10,leadSessionId:placeholder?"unknown-session":"real-lead",leadAgentId:"lead",
    members:[{agentId:"lead",name:"team-lead",joinedAt:10,cwd:"/fixture"},{agentId:"w",name:"worker",joinedAt:10,cwd:"/fixture"}]};
  const incarnationId=digest([config.name,config.leadSessionId,config.createdAt]);
  const expected={teamId,incarnationId,recordedLeadSessionId:config.leadSessionId};
  const plan={schemaVersion:1,planId:"p1",sessionId:config.leadSessionId,teamName:teamId,incarnationId,revision:3,state:"review_pending",workDir:"/private-fixture",
    leaderRuntime:{providerId:"fixture",modelId:"fixture"},members:[{id:"p-worker",name:"worker",agentType:"general-purpose",prompt:"secret-fixture",runtime:{providerId:"fixture",modelId:"fixture"}}],
    tasks:[{id:"t1",subject:"private-task",ownerId:"p-worker",dependencies:[]}],createdAt:10,updatedAt:11};
  const put=(name,value)=>writeFile(join(dir,name),JSON.stringify(value));
  await put("config.json",config);await put("plan.json",plan);
  if(placeholder)await put("desktop-lead.json",{leadSessionId:"real-lead",updatedAt:11});
  const query=(over={},headers={host:"localhost"})=>{
    const e={...expected,...over};
    return GET(new Request(`http://localhost/api/teams/${e.teamId}/plan/evidence?${new URLSearchParams({incarnationId:e.incarnationId,recordedLeadSessionId:e.recordedLeadSessionId??""})}`,{headers}),{params:Promise.resolve({team:e.teamId})});
  };
  const review=revision=>({planId:plan.planId,sessionId:plan.sessionId,incarnationId,expectedRevision:revision});
  const requestId=revision=>`desktop-approve-${plan.planId}-r${revision}`;
  const admit=revision=>admitApproval(teamId,review(revision),"real-lead",requestId(revision));
  const approved={revision:3,members:plan.members,tasks:plan.tasks,leaderRuntime:plan.leaderRuntime,approvedAt:12,requestId:requestId(3)};
  return {root,dir,teamId,config,expected,plan,put,query,review,requestId,admit,approved};
}
async function tree(path){
 const entries=[];
 for(const name of (await readdir(path)).sort()){
   const full=join(path,name),stat=await lstat(full);
   entries.push([name,stat.mtimeMs,stat.size,stat.isDirectory()?await tree(full):await readFile(full,"utf8")]);
 }
 return entries;
}
async function observed(f){
 const response=await f.query();assert.equal(response.status,200);
 assert.equal(response.headers.get("cache-control"),"no-store");
 const json=await response.text();assert.doesNotMatch(json,/secret-fixture|private-task|\/private-fixture|requestId/);
 const data=decodePlanApprovalObservation(JSON.parse(json),f.expected);
 assert.ok(data);return data;
}
test("actual exclusive desktop admission receipt is distinct from committed plan review and stored launch",async t=>{
 const f=await fixture(t);
 let state=await observed(f);
 assert.equal(state.leadSessionId,"real-lead","verified desktop marker resolves placeholder for navigation only");
 assert.equal(state.approved,null);assert.equal(state.delivery.state,"missing");
 const pending=await f.admit(3);assert.ok(pending.admitted);
 const before=await tree(f.root);
 state=await observed(f);assert.equal(state.delivery.state,"pending");assert.equal(state.approved,null);
 assert.deepEqual(await tree(f.root),before);
 await pending.finish("delivered");
 state=await observed(f);assert.equal(state.delivery.state,"delivered");assert.equal(state.approved,null);assert.equal(state.state,"review_pending");
 const beforeFrame=await readTeamWorkbench(f.teamId);
 assert.equal(beforeFrame.planLifecycle.revision,3);assert.equal(beforeFrame.planLifecycle.approved,null);
 await f.put("plan.json",{...f.plan,revision:4,state:"launching",approvedSnapshot:f.approved,launch:{status:"pending"}});
 state=await observed(f);assert.equal(state.revision,4);assert.equal(state.approved.revision,3);
 assert.deepEqual(state.delivery,{reviewRevision:3,state:"delivered"});assert.equal(state.launch,"pending");
 const afterFrame=await readTeamWorkbench(f.teamId);
 assert.equal(afterFrame.planLifecycle.approved.revision,3);assert.equal(afterFrame.planLifecycle.launch,"pending");
 assert.notEqual(beforeFrame.contentHash,afterFrame.contentHash);
 assert.equal(afterFrame.planLifecycle.delivery,undefined,"frame must not fake a captured sidecar");
 await f.put("plan.json",{...f.plan,revision:5,state:"launch_failed",approvedSnapshot:f.approved,launch:{status:"failed",error:"secret-fixture"}});
 state=await observed(f);assert.equal(state.launch,"failed");assert.equal(state.approved.revision,3);
 await f.put("plan.json",{...f.plan,revision:6,state:"running",approvedSnapshot:{...f.approved,requestId:"other-review"},launch:{status:"running"}});
 state=await observed(f);assert.equal(state.delivery.state,"other-request");assert.equal(state.approved.revision,3);
});
test("unconfirmed, failed/no-delivery and torn approval records cannot become committed evidence",async t=>{
 const f=await fixture(t,false);
 const record=await f.admit(3);assert.ok(record.admitted);await record.finish("unknown");
 let state=await observed(f);assert.equal(state.delivery.state,"unknown");assert.equal(state.approved,null);
 await f.put("plan.json",{...f.plan,revision:4});
 const next=await f.admit(4);assert.ok(next.admitted);await next.finish("not-delivered");
 state=await observed(f);assert.equal(state.delivery.state,"not-delivered");assert.equal(state.approved,null);
 const filename=approvalRecordName(f.review(4));
 await writeFile(join(f.dir,filename),"{torn");
 state=await observed(f);assert.equal(state.delivery.state,"unreadable");assert.equal(state.approved,null);
 await rm(join(f.dir,filename));
 if(process.platform!=="win32"){
   const outside=join(f.root,"foreign-record.json");await writeFile(outside,"{}");await symlink(outside,join(f.dir,filename));
   assert.equal((await f.query()).status,503);
 }
});
test("unverified lead, wrong team incarnation, stale plan and foreign request origin fail closed",async t=>{
 const f=await fixture(t);
 await rm(join(f.dir,"desktop-lead.json"));
 const state=await observed(f);assert.equal(state.leadSessionId,null);assert.equal(state.delivery.state,"unverified-lead");
 assert.equal((await f.query({incarnationId:"f".repeat(64)})).status,409);
 assert.equal((await f.query({recordedLeadSessionId:"foreign"})).status,409);
 assert.equal((await f.query({}, {host:"localhost",origin:"https://attacker.invalid"})).status,403);
 await f.put("config.json",{...f.config,createdAt:20});
 assert.equal((await f.query()).status,409);
 const frame=await readTeamWorkbench(f.teamId);
 assert.equal(frame.planLifecycle,undefined,"stale plan is not projected as captured approval");
});
