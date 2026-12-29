/** Independent, read-only verification of synthetic V2 replay evidence. Never
 * dispatches, mutates a journal, authenticates actors, or approves migration.
 * Require expected head and genesis pins from independent caller context. */
import {decodeSyntheticPlanV2, decodeSyntheticEnvelopeForValidatedPlanV2,
  type SyntheticPlanV2, type SyntheticEnvelopeV2} from "./baseline-v2";

const MAX_RECEIPT_BYTES=20*1024*1024;
const MAX_EVENT_BYTES=64*1024;
const MAX_LOG_BYTES=16*1024*1024;
const MAX_EVENTS=8192;
const encoder=new TextEncoder();
type TaskState={state:"pending"}|{state:"admitted"}|{state:"reported";resultId:string}|
  {state:"accepted"|"rejected";resultId:string;reviewerId:string};
type Event={revision:number;envelope:SyntheticEnvelopeV2};
export interface ExpectedReplayV2{
  plan:unknown;
  planSha256:string;
  revision:number;
  headSha256:string;
}
export interface SyntheticReplayReceiptV2{
  schemaVersion:2;
  kind:"synthetic-v2-replay-receipt";
  scope:{fixtureId:string;teamId:string;incarnationId:string;planSha256:string};
  plan:SyntheticPlanV2;
  revision:number;
  headSha256:string;
  events:Event[];
  taskStates:{taskId:string;ownerId:string;state:TaskState}[];
  occupiedSlots:number;
  importAuthorized:false;
  executionAuthorized:false;
}

function fail(code:string):never{throw new Error(code);}
function hex(value:unknown):value is string{return typeof value==="string"&&/^[0-9a-f]{64}$/u.test(value);}
function integer(value:unknown,max:number):value is number{
  return typeof value==="number"&&Number.isSafeInteger(value)&&value>=0&&value<=max;
}
function record(input:unknown,keys:readonly string[]):Record<string,unknown>{
  if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).length!==keys.length
    ||keys.some(k=>!Object.hasOwn(input,k)))return fail("invalid_wire");
  return input as Record<string,unknown>;
}
async function hash(text:string):Promise<string>{
  // Web Crypto for future local-only browser verification; absent API fails.
  const subtle=globalThis.crypto?.subtle;
  if(!subtle)return fail("crypto_unavailable");
  const bytes=new Uint8Array(await subtle.digest("SHA-256",encoder.encode(text)));
  return [...bytes].map(b=>b.toString(16).padStart(2,"0")).join("");
}

/** Local receipt verification only. Not a second scheduler or authorized
 * mutation path: replay checks already committed evidence and compares
 * the read model. Pending/reported never imply independent acceptance. */
export async function verifySyntheticReplayReceiptV2(raw:string, expected:ExpectedReplayV2):Promise<SyntheticReplayReceiptV2>{
  if(typeof raw!=="string"||raw.length>MAX_RECEIPT_BYTES||encoder.encode(raw).byteLength>MAX_RECEIPT_BYTES)return fail("limit_exceeded");
  let parsed:unknown;
  try{parsed=JSON.parse(raw);}catch{return fail("invalid_wire");}
  // Compact exact canonical text is the contract; duplicate JSON names,
  // alternate escaping/numeric spellings and unknown fields cannot collapse
  // silently through JSON.parse. Final comparison enforces field order.
  if(JSON.stringify(parsed)!==raw)return fail("invalid_wire");
  const receipt=record(parsed,["schemaVersion","kind","scope","plan","revision","headSha256","events","taskStates","occupiedSlots","importAuthorized","executionAuthorized"]);
  if(receipt.schemaVersion!==2||receipt.kind!=="synthetic-v2-replay-receipt"||
    receipt.importAuthorized!==false||receipt.executionAuthorized!==false)return fail("invalid_wire");
  // Capture caller-supplied pins before any async hashing; no mixed expectations.
  const { planSha256, headSha256, revision: expectedRevision }=expected;
  if(!hex(planSha256)||!hex(headSha256)||!integer(expectedRevision,MAX_EVENTS))return fail("invalid_expected_pin");
  const plan=decodeSyntheticPlanV2(expected.plan);
  const actualPlan=decodeSyntheticPlanV2(receipt.plan);
  if(JSON.stringify(plan)!==JSON.stringify(actualPlan)||await hash(JSON.stringify(plan))!==planSha256)return fail("scope_mismatch");
  const scope={fixtureId:plan.fixtureId,teamId:plan.teamId,incarnationId:plan.incarnationId,planSha256};
  if(JSON.stringify(receipt.scope)!==JSON.stringify(scope))return fail("scope_mismatch");
  if(receipt.revision!==expectedRevision||receipt.headSha256!==headSha256)return fail("head_mismatch");
  if(!Array.isArray(receipt.events)||receipt.events.length>MAX_EVENTS)return fail("limit_exceeded");
  if(receipt.events.length!==receipt.revision)return fail("invalid_replay");

  const roles=new Map(plan.members.map(member=>[member.memberId,member.role]));
  const specs=new Map(plan.tasks.map(task=>[task.taskId,task]));
  const states=new Map<string,TaskState>(plan.tasks.map(task=>[task.taskId,{state:"pending"}]));
  const busy=new Set<string>();
  const resultIds=new Set<string>();
  const commands=new Set<string>();
  const events:Event[]=[];
  let bytes=0;
  let head=planSha256;
  for(const [index,value] of receipt.events.entries()){
    const rawEvent=record(value,["revision","envelope"]);
    const envelope=decodeSyntheticEnvelopeForValidatedPlanV2(plan,rawEvent.envelope);
    const revision=index+1;
    if(rawEvent.revision!==revision||envelope.expectedRevision!==index||commands.has(envelope.commandId))return fail("invalid_replay");
    const command=envelope.command;
    const task=specs.get(command.taskId);
    const current=states.get(command.taskId);
    const role=roles.get(envelope.actorId);
    if(!task||!current||!role)return fail("invalid_replay");
    let next:TaskState;
    switch(command.type){
      case "admit_task":
        if(role!=="lead"||current.state!=="pending"||busy.has(task.ownerId)||busy.size>=plan.maxConcurrentTasks||
          task.dependencyIds.some(id=>states.get(id)?.state!=="accepted"))return fail("invalid_replay");
        busy.add(task.ownerId);next={state:"admitted"};break;
      case "report_result":
        if(role!=="worker"||envelope.actorId!==task.ownerId||current.state!=="admitted"||resultIds.has(command.resultId))return fail("invalid_replay");
        resultIds.add(command.resultId);next={state:"reported",resultId:command.resultId};break;
      case "accept_result":
      case "reject_result":
        if(role!=="reviewer"||current.state!=="reported"||current.resultId!==command.resultId)return fail("invalid_replay");
        busy.delete(task.ownerId);next={state:command.type==="accept_result"?"accepted":"rejected",resultId:command.resultId,reviewerId:envelope.actorId};break;
    }
    states.set(task.taskId,next);
    commands.add(envelope.commandId);
    const event={revision,envelope};
    const payload=JSON.stringify(event);
    const payloadBytes=encoder.encode(payload).byteLength;
    if(payloadBytes>MAX_EVENT_BYTES||(bytes+=payloadBytes)>MAX_LOG_BYTES)return fail("limit_exceeded");
    head=await hash("pi-team-v2-event-chain\0"+head+payload);
    events.push(event);
  }
  if(head!==headSha256)return fail("head_mismatch");
  const derived:SyntheticReplayReceiptV2={schemaVersion:2,kind:"synthetic-v2-replay-receipt",scope,plan,revision:events.length,
    headSha256:head,events,taskStates:plan.tasks.map(task=>({taskId:task.taskId,ownerId:task.ownerId,state:states.get(task.taskId)!})),
    occupiedSlots:busy.size,importAuthorized:false,executionAuthorized:false};
  if(JSON.stringify(derived)!==raw)return fail("derived_state_mismatch");
  return derived;
}
