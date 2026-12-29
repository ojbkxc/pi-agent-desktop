/** Pure synthetic draft ingress. Never reads files, emits accepted evidence,
 * applies commands or imports users. Matching a supplied SHA is not source
 * authentication. V2 native guards remain unchanged. */
import {decodeSyntheticPlanV2,type SyntheticPlanV2} from "./baseline-v2";
const MAX_INPUT=2*1024*1024;
const MAX_CANDIDATE=4*1024*1024;
const MAX_MEMBERS=256;
const MAX_TASKS=1024;
const MAX_EDGES=8192;
const KIND="synthetic-v2-plan-ingress";
const REPORT_KIND="synthetic-v2-plan-candidate";
const encoder=new TextEncoder();
type Role="lead"|"worker"|"reviewer";
type LegacyStatus="pending"|"completed";
export interface SourceScope {teamId:string;incarnationId:string;revision:number}
export interface TargetScope {teamId:string;incarnationId:string;initialRevision:number;maxConcurrentTasks:number}
export interface ExpectedIngressV2{fixtureId:string;source:SourceScope;target:TargetScope;inputSha256:string}
interface RosterInput{sourceMemberId:string;proposedRole:Role}
interface TaskInput{sourceTaskId:string;ownerSourceMemberId:string;dependencySourceTaskIds:string[];legacyStatus:LegacyStatus}
interface Input{
  schemaVersion:2;kind:typeof KIND;fixtureId:string;source:SourceScope;target:TargetScope;roster:RosterInput[];tasks:TaskInput[];
}
export type IngressError="invalid_wire"|"scope_mismatch"|"limit_exceeded"|"invalid_identity"|"duplicate_member"|"duplicate_task"|
  "invalid_role_roster"|"unknown_owner"|"unknown_dependency"|"duplicate_dependency"|"dependency_cycle"|"invalid_plan"|"crypto_unavailable";
export interface MemberMapping{sourceMemberId:string;targetMemberId:string;proposedRole:Role}
export interface TaskMapping{
  sourceTaskId:string;targetTaskId:string;sourceOwnerId:string;targetOwnerId:string;sourceDependencyIds:string[];
  legacyStatus:LegacyStatus;draftState:"pending";
}
interface Difference{code:"legacy_completion_not_transferred";sourceTaskId:string;targetTaskId:string}
export interface CandidateV2{
  schemaVersion:2;kind:typeof REPORT_KIND;status:"draft-for-review";fixtureId:string;source:SourceScope;inputSha256:string;
  target:TargetScope;plan:SyntheticPlanV2;planSha256:string;memberMappings:MemberMapping[];taskMappings:TaskMapping[];
  differences:Difference[];blockers:string[];requiresUserConfirmation:true;importAuthorized:false;executionAuthorized:false;
}
export interface BlockedIngressV2{
  schemaVersion:2;kind:typeof REPORT_KIND;status:"blocked";blockers:IngressError[];
  requiresUserConfirmation:true;importAuthorized:false;executionAuthorized:false;
}
export type IngressReportV2=CandidateV2|BlockedIngressV2;
class Rejected extends Error{constructor(readonly code:IngressError){super(code);}}
function fail(code:IngressError):never{throw new Rejected(code);}
function record(raw:unknown,keys:readonly string[]):Record<string,unknown>{
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||Reflect.ownKeys(raw).length!==keys.length)return fail("invalid_wire");
  const result:Record<string,unknown>={};
  for(const key of keys){
    const prop=Object.getOwnPropertyDescriptor(raw,key);
    if(!prop||!Object.hasOwn(prop,"value"))return fail("invalid_wire");
    result[key]=prop.value;
  }
  return result;
}
function text(v:unknown):string{
  if(typeof v!=="string"||[...v].some(ch=>{const cp=ch.codePointAt(0)!;return cp>=0xd800&&cp<=0xdfff;}))return fail("invalid_wire");
  return v;
}
function integer(v:unknown):number{
  if(typeof v!=="number"||!Number.isInteger(v)||v<0)return fail("invalid_wire");
  return v;
}
function array(raw:unknown):unknown[]{
  if(!Array.isArray(raw))return fail("invalid_wire");
  return raw;
}
function sourceScope(v:unknown):SourceScope{
  const r=record(v,["teamId","incarnationId","revision"]);
  return {teamId:text(r.teamId),incarnationId:text(r.incarnationId),revision:integer(r.revision)};
}
function targetScope(v:unknown):TargetScope{
  const r=record(v,["teamId","incarnationId","initialRevision","maxConcurrentTasks"]);
  return {teamId:text(r.teamId),incarnationId:text(r.incarnationId),initialRevision:integer(r.initialRevision),maxConcurrentTasks:integer(r.maxConcurrentTasks)};
}
function readExpected(v:unknown):ExpectedIngressV2{
  const r=record(v,["fixtureId","source","target","inputSha256"]);
  return {fixtureId:text(r.fixtureId),source:sourceScope(r.source),target:targetScope(r.target),inputSha256:text(r.inputSha256)};
}
function parse(raw:string):Input{
  let value:unknown;
  try{value=JSON.parse(raw);}catch{return fail("invalid_wire");}
  // Compact canonical JSON is deliberate. Reject duplicate names, alternate
  // escaped keys/numbers and any unknown fields before accepting a candidate.
  if(JSON.stringify(value)!==raw)return fail("invalid_wire");
  const r=record(value,["schemaVersion","kind","fixtureId","source","target","roster","tasks"]);
  if(r.schemaVersion!==2||r.kind!==KIND)return fail("invalid_wire");
  const roster=array(r.roster).map((entry):RosterInput=>{
    const m=record(entry,["sourceMemberId","proposedRole"]);
    if(m.proposedRole!=="lead"&&m.proposedRole!=="worker"&&m.proposedRole!=="reviewer")return fail("invalid_wire");
    return {sourceMemberId:text(m.sourceMemberId),proposedRole:m.proposedRole};
  });
  const tasks=array(r.tasks).map((entry):TaskInput=>{
    const t=record(entry,["sourceTaskId","ownerSourceMemberId","dependencySourceTaskIds","legacyStatus"]);
    if(t.legacyStatus!=="pending"&&t.legacyStatus!=="completed")return fail("invalid_wire");
    return {sourceTaskId:text(t.sourceTaskId),ownerSourceMemberId:text(t.ownerSourceMemberId),
      dependencySourceTaskIds:array(t.dependencySourceTaskIds).map(text),legacyStatus:t.legacyStatus};
  });
  const input:Input={schemaVersion:2,kind:KIND,fixtureId:text(r.fixtureId),source:sourceScope(r.source),target:targetScope(r.target),roster,tasks};
  if(JSON.stringify(input)!==raw)return fail("invalid_wire");
  return input;
}
function token(v:string):boolean{return /^[a-z0-9][a-z0-9_-]{0,47}$/u.test(v);}
function namespace(v:string,fixture:string,kind:string):boolean{
  const prefix=`${fixture}:${kind}:`;
  return v.startsWith(prefix)&&token(v.slice(prefix.length));
}
function id(v:string):boolean{
  return !!v&&v.length<=256&&encoder.encode(v).byteLength<=256&&!/\p{Cc}|^[\p{White_Space}\uFEFF]|[\p{White_Space}\uFEFF]$/u.test(v)
    &&[...v].every(ch=>{const cp=ch.codePointAt(0)!;return cp<0xd800||cp>0xdfff;});
}
const compare=(a:string,b:string)=>a===b?0:a<b?-1:1;
async function hash(value:string):Promise<string>{
  const subtle=globalThis.crypto?.subtle;
  if(!subtle)return fail("crypto_unavailable");
  const bytes=new Uint8Array(await subtle.digest("SHA-256",encoder.encode(value)));
  return [...bytes].map(b=>b.toString(16).padStart(2,"0")).join("");
}
async function assess(raw:string,expectedInput:unknown):Promise<CandidateV2>{
  if(typeof raw!=="string"||raw.length>MAX_INPUT||encoder.encode(raw).byteLength>MAX_INPUT)return fail("limit_exceeded");
  const input=parse(raw);
  // Clone exact pins before awaiting crypto; no response-derived trust anchor.
  const expected=readExpected(expectedInput);
  const fixture=input.fixtureId;
  const inputSha256=await hash(raw);
  if(!fixture.startsWith("fixture-")||!token(fixture.slice(8))||fixture!==expected.fixtureId
    ||JSON.stringify(input.source)!==JSON.stringify(expected.source)||JSON.stringify(input.target)!==JSON.stringify(expected.target)
    ||inputSha256!==expected.inputSha256||input.source.teamId!==`${fixture}:legacy-team`
    ||!namespace(input.source.incarnationId,fixture,"legacy-inc")||!Number.isSafeInteger(input.source.revision)
    ||input.target.teamId!==`${fixture}:v2-team`||!namespace(input.target.incarnationId,fixture,"v2-inc")
    ||input.target.initialRevision!==0||input.target.maxConcurrentTasks<1||input.target.maxConcurrentTasks>64)return fail("scope_mismatch");
  if(input.roster.length>MAX_MEMBERS||input.tasks.length>MAX_TASKS)return fail("limit_exceeded");

  const members=new Map<string,Role>();
  for(const m of input.roster){
    if(!id(m.sourceMemberId))return fail("invalid_identity");
    if(members.has(m.sourceMemberId))return fail("duplicate_member");
    members.set(m.sourceMemberId,m.proposedRole);
  }
  const memberMappings=[...members].sort(([a],[b])=>compare(a,b)).map(([sourceMemberId,proposedRole],n)=>({
    sourceMemberId,targetMemberId:`${fixture}:member:m-${n+1}`,proposedRole,
  }));
  const memberBySource=new Map(memberMappings.map(m=>[m.sourceMemberId,m]));
  const tasks=new Map<string,TaskInput>();
  let edgeCount=0;
  for(const task of input.tasks){
    if(!id(task.sourceTaskId)||!id(task.ownerSourceMemberId)||task.dependencySourceTaskIds.some(d=>!id(d)))return fail("invalid_identity");
    if((edgeCount+=task.dependencySourceTaskIds.length)>MAX_EDGES)return fail("limit_exceeded");
    if(tasks.has(task.sourceTaskId))return fail("duplicate_task");
    tasks.set(task.sourceTaskId,task);
  }
  const ordered=[...tasks].sort(([a],[b])=>compare(a,b));
  const taskBySource=new Map(ordered.map(([source],n)=>[source,`${fixture}:task:t-${n+1}`]));
  const taskMappings:TaskMapping[]=[];
  const planTasks:SyntheticPlanV2["tasks"]=[];
  const differences:Difference[]=[];
  for(const [source,task] of ordered){
    const owner=memberBySource.get(task.ownerSourceMemberId);
    if(!owner||owner.proposedRole!=="worker")return fail("unknown_owner");
    const dependencies=new Set<string>();
    for(const dep of task.dependencySourceTaskIds){
      const mapped=taskBySource.get(dep);
      if(!mapped)return fail("unknown_dependency");
      if(dependencies.has(mapped))return fail("duplicate_dependency");
      dependencies.add(mapped);
    }
    const target=taskBySource.get(source)!;
    if(task.legacyStatus==="completed")differences.push({code:"legacy_completion_not_transferred",sourceTaskId:source,targetTaskId:target});
    taskMappings.push({sourceTaskId:source,targetTaskId:target,sourceOwnerId:task.ownerSourceMemberId,targetOwnerId:owner.targetMemberId,
      sourceDependencyIds:task.dependencySourceTaskIds,legacyStatus:task.legacyStatus,draftState:"pending"});
    planTasks.push({taskId:target,ownerId:owner.targetMemberId,dependencyIds:[...dependencies].sort(compare)});
  }
  let plan:SyntheticPlanV2;
  try{
    plan=decodeSyntheticPlanV2({schemaVersion:2,kind:"synthetic-team-plan-v2",fixtureId:fixture,teamId:input.target.teamId,
      incarnationId:input.target.incarnationId,maxConcurrentTasks:input.target.maxConcurrentTasks,
      members:memberMappings.map(m=>({memberId:m.targetMemberId,role:m.proposedRole})),tasks:planTasks});
  }catch(error){
    const code=error instanceof Error?error.message:"";
    if(code==="invalid_role_roster"||code==="dependency_cycle")return fail(code);
    return fail("invalid_plan");
  }
  const planSha256=await hash(JSON.stringify(plan));
  return {schemaVersion:2,kind:REPORT_KIND,status:"draft-for-review",fixtureId:fixture,source:input.source,inputSha256,
    target:input.target,plan,planSha256,memberMappings,taskMappings,differences,
    blockers:["synthetic-input-only","source-not-authenticated","roles-and-owners-require-review","legacy-execution-history-not-importable",
      "destination-not-created-or-checked","explicit-user-authorization-required"],
    requiresUserConfirmation:true,importAuthorized:false,executionAuthorized:false};
}

/** Invalid input never returns a partially populated candidate. */
export async function assessSyntheticV2Ingress(raw:string,expected:unknown):Promise<IngressReportV2>{
  try{return await assess(raw,expected);}
  catch(error){return {schemaVersion:2,kind:REPORT_KIND,status:"blocked",blockers:[error instanceof Rejected?error.code:"invalid_wire"],
    requiresUserConfirmation:true,importAuthorized:false,executionAuthorized:false};}
}

/** Exact re-derivation, never an authority bit. A blocked report cannot
 * masquerade as a verified candidate. */
export async function verifySyntheticV2CandidateJson(raw:string,expected:unknown,candidate:string):Promise<boolean>{
  if(typeof candidate!=="string"||candidate.length>MAX_CANDIDATE||encoder.encode(candidate).byteLength>MAX_CANDIDATE)return false;
  const derived=await assessSyntheticV2Ingress(raw,expected);
  return derived.status==="draft-for-review"&&JSON.stringify(derived)===candidate;
}
