/** Synthetic v2 plan contract. Object decoder only; no raw JSON interface,
 * replay, actor authentication, state transitions, or execution authority. */
type Role = "lead" | "worker" | "reviewer";
type Member = { memberId: string; role: Role };
type Task = { taskId: string; ownerId: string; dependencyIds: string[] };
export interface SyntheticPlanV2 {
  schemaVersion: 2;
  kind: "synthetic-team-plan-v2";
  fixtureId: string;
  teamId: string;
  incarnationId: string;
  maxConcurrentTasks: number;
  members: Member[];
  tasks: Task[];
}
export type SyntheticCommandV2 =
  | { type: "admit_task"; taskId: string }
  | { type: "report_result" | "accept_result" | "reject_result"; taskId: string; resultId: string };
export interface SyntheticEnvelopeV2 {
  schemaVersion: 2;
  teamId: string;
  incarnationId: string;
  expectedRevision: number;
  commandId: string;
  actorId: string;
  command: SyntheticCommandV2;
}
function invalid(code:string): never { throw new Error(code); }
function record(raw:unknown, keys:readonly string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Reflect.ownKeys(raw).length!==keys.length) return invalid("invalid_shape");
  const result:Record<string,unknown> = {};
  for(const key of keys) {
    const prop=Object.getOwnPropertyDescriptor(raw,key);
    if(!prop || !Object.hasOwn(prop,"value")) return invalid("invalid_shape");
    result[key]=prop.value;
  }
  return result;
}
function array(raw:unknown,max:number):unknown[] {
  if(!Array.isArray(raw) || raw.length>max) return invalid("limit_exceeded");
  const result:unknown[]=[];
  if(Reflect.ownKeys(raw).length!==raw.length+1) return invalid("invalid_shape");
  for(let n=0;n<raw.length;n++){
    const prop=Object.getOwnPropertyDescriptor(raw,String(n));
    if(!prop || !Object.hasOwn(prop,"value")) return invalid("invalid_shape");
    result.push(prop.value);
  }
  return result;
}
function token(value:unknown):value is string {
  return typeof value==="string" && /^[a-z0-9][a-z0-9_-]{0,47}$/u.test(value);
}
function namespaced(value:unknown, fixture:string, kind:string):value is string {
  const prefix=`${fixture}:${kind}:`;
  return typeof value==="string" && value.startsWith(prefix) && token(value.slice(prefix.length));
}
function integer(value:unknown,min:number,max:number):value is number {
  return typeof value==="number" && Number.isSafeInteger(value) && value>=min && value<=max;
}
export function decodeSyntheticPlanV2(input:unknown):SyntheticPlanV2 {
  const raw=record(input,["schemaVersion","kind","fixtureId","teamId","incarnationId","maxConcurrentTasks","members","tasks"]);
  const fixture=raw.fixtureId;
  if(raw.schemaVersion!==2 || raw.kind!=="synthetic-team-plan-v2" || typeof fixture!=="string"
    || !fixture.startsWith("fixture-") || !token(fixture.slice(8))
    || raw.teamId!==`${fixture}:v2-team` || !namespaced(raw.incarnationId,fixture,"v2-inc")
    || !integer(raw.maxConcurrentTasks,1,64)) return invalid("invalid_plan");
  const roles=new Map<string,Role>();
  const members=array(raw.members,256).map((value):Member=>{
    const m=record(value,["memberId","role"]);
    if(!namespaced(m.memberId,fixture,"member") || (m.role!=="lead" && m.role!=="worker" && m.role!=="reviewer"))return invalid("invalid_identity");
    if(roles.has(m.memberId))return invalid("duplicate_member");
    roles.set(m.memberId,m.role);
    return {memberId:m.memberId,role:m.role};
  });
  if(members.filter(m=>m.role==="lead").length!==1 || !members.some(m=>m.role==="reviewer") || !members.some(m=>m.role==="worker"))return invalid("invalid_role_roster");
  const specs=new Map<string,Task>();
  let edgeCount=0;
  const tasks=array(raw.tasks,1024).map(value=>{
    const t=record(value,["taskId","ownerId","dependencyIds"]);
    if(!namespaced(t.taskId,fixture,"task"))return invalid("invalid_identity");
    if(typeof t.ownerId!=="string" || roles.get(t.ownerId)!=="worker")return invalid("unknown_owner");
    if(specs.has(t.taskId))return invalid("duplicate_task");
    const dependencies=array(t.dependencyIds,8192);
    if((edgeCount+=dependencies.length)>8192)return invalid("limit_exceeded");
    const ids=dependencies.map(dep=>{
      if(typeof dep!=="string")return invalid("unknown_dependency");return dep;
    });
    const task={taskId:t.taskId,ownerId:t.ownerId,dependencyIds:ids};
    specs.set(t.taskId,task);
    return task;
  });
  const dependents=new Map<string,string[]>();
  const degrees=new Map<string,number>();
  for(const task of tasks){
    const seen=new Set<string>();
    for(const dep of task.dependencyIds){
      if(!specs.has(dep))return invalid("unknown_dependency");
      if(seen.has(dep))return invalid("duplicate_dependency");
      seen.add(dep);
      const list=dependents.get(dep)??[];
      list.push(task.taskId);
      dependents.set(dep,list);
    }
    degrees.set(task.taskId,seen.size);
  }
  const queue=tasks.filter(t=>degrees.get(t.taskId)===0).map(t=>t.taskId);
  for(let i=0;i<queue.length;i++){
    for(const child of dependents.get(queue[i])??[]){
      const degree=degrees.get(child)!-1;
      degrees.set(child,degree);
      if(degree===0)queue.push(child);
    }
  }
  if(queue.length!==tasks.length)return invalid("dependency_cycle");
  return {schemaVersion:2,kind:"synthetic-team-plan-v2",fixtureId:fixture,teamId:raw.teamId,incarnationId:raw.incarnationId,
    maxConcurrentTasks:raw.maxConcurrentTasks,members,tasks};
}
/** Validates exact wire fields & versioned identity. Not standing authority
 * and not equivalent to a successful native apply. */
export function decodeSyntheticEnvelopeV2(planInput:unknown,input:unknown):SyntheticEnvelopeV2 {
  return decodeSyntheticEnvelopeForValidatedPlanV2(decodeSyntheticPlanV2(planInput), input);
}

/** Structural decoder for an already validated immutable plan; no authorization. */
export function decodeSyntheticEnvelopeForValidatedPlanV2(plan:SyntheticPlanV2,input:unknown):SyntheticEnvelopeV2 {
  const raw=record(input,["schemaVersion","teamId","incarnationId","expectedRevision","commandId","actorId","command"]);
  if(raw.schemaVersion!==2 || raw.teamId!==plan.teamId || raw.incarnationId!==plan.incarnationId
    || !integer(raw.expectedRevision,0,8192) || !namespaced(raw.commandId,plan.fixtureId,"command")
    || !namespaced(raw.actorId,plan.fixtureId,"member")) return invalid("invalid_envelope");
  if(!raw.command || typeof raw.command!=="object" || Array.isArray(raw.command))return invalid("invalid_shape");
  const type=Object.getOwnPropertyDescriptor(raw.command,"type")?.value;
  const cmd=record(raw.command,type==="admit_task"?["type","taskId"]:["type","taskId","resultId"]);
  if(!namespaced(cmd.taskId,plan.fixtureId,"task"))return invalid("invalid_identity");
  let command:SyntheticCommandV2;
  if(type==="admit_task")command={type,taskId:cmd.taskId};
  else if((type==="report_result" || type==="accept_result" || type==="reject_result") && namespaced(cmd.resultId,plan.fixtureId,"result")){
    command={type,taskId:cmd.taskId,resultId:cmd.resultId};
  }else return invalid("invalid_command");
  return {schemaVersion:2,teamId:plan.teamId,incarnationId:plan.incarnationId,expectedRevision:raw.expectedRevision,commandId:raw.commandId,actorId:raw.actorId,command};
}
