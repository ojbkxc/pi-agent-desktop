import {NextResponse} from "next/server";
import {hasJsonContentType,isApiRequestAllowed} from "@/lib/request-security";
import {validStartRecoveryRequest,validStartRecoveryReconcileRequest} from "@/lib/team-contract/member-start-recovery";
import {reconcileRegisteredMemberStart,StartRecoveryConflict} from "@/lib/team-contract/reconcile-member-start";
import {readStartRecoveryObservation} from "@/lib/team-contract/read-member-start-recovery";
import {ScopedTeamObservationChanged} from "@/lib/team-contract/scoped-team-observation";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store"};
/** Explicit read-only check. No start, unlock, or reconciliation mutation. */
export async function GET(request:Request,{params}:{params:Promise<{team:string}>}){
  if(!isApiRequestAllowed(request))return NextResponse.json({error:"Untrusted API request"},{status:403,headers});
  const {team}=await params,query=new URL(request.url).searchParams;
  if(["incarnationId","leadSessionId"].some(key=>query.getAll(key).length!==1))return NextResponse.json({code:"start_recovery_invalid_query"},{status:400,headers});
  const input={team,identity:{incarnationId:query.get("incarnationId"),leadSessionId:query.get("leadSessionId")}};
  if(!validStartRecoveryRequest(input))return NextResponse.json({code:"start_recovery_invalid_query"},{status:400,headers});
  try{return NextResponse.json(await readStartRecoveryObservation(input),{headers});}
  catch(error){
    if(error instanceof ScopedTeamObservationChanged)return NextResponse.json({code:"start_recovery_scope_changed"},{status:409,headers});
    return NextResponse.json({code:"start_recovery_observation_unavailable"},{status:503,headers});
  }
}


/** Explicit, versioned human review. Never starts or adopts a missing worker. */
export async function POST(request:Request,{params}:{params:Promise<{team:string}>}){
  if(!isApiRequestAllowed(request))return NextResponse.json({error:"Untrusted API request"},{status:403,headers});
  if(!hasJsonContentType(request))return NextResponse.json({error:"Content-Type must be application/json"},{status:415,headers});
  const {team}=await params;
  let body:unknown;
  try{body=await request.json();}catch{return NextResponse.json({code:"start_recovery_invalid_request"},{status:400,headers});}
  if(!body||typeof body!=="object"||Array.isArray(body))return NextResponse.json({code:"start_recovery_invalid_request"},{status:400,headers});
  const raw=body as Record<string,unknown>;
  if(raw.action!=="reconcile-start"||Object.keys(raw).some(key=>!["action","identity","target","reconciliationKey"].includes(key)))
    return NextResponse.json({code:"start_recovery_invalid_request"},{status:400,headers});
  const input={team,identity:raw.identity,target:raw.target,reconciliationKey:raw.reconciliationKey};
  if(!validStartRecoveryReconcileRequest(input))return NextResponse.json({code:"start_recovery_invalid_request"},{status:400,headers});
  try{return NextResponse.json(await reconcileRegisteredMemberStart(input),{headers});}
  catch(error){
    if(error instanceof ScopedTeamObservationChanged||error instanceof StartRecoveryConflict)
      return NextResponse.json({code:"start_recovery_conflict",team,identity:input.identity,target:input.target,status:"uncertain"},{status:409,headers});
    return NextResponse.json({code:"start_recovery_observation_unavailable",status:"uncertain"},{status:503,headers});
  }
}
