import {NextResponse} from "next/server";
import {isApiRequestAllowed} from "@/lib/request-security";
import {readPlanApprovalObservation} from "@/lib/team-contract/read-plan-approval-observation";
import {ScopedTeamObservationChanged} from "@/lib/team-contract/scoped-team-observation";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store"};
/** Current read-only plan evidence, not a review or launch action. */
export async function GET(request:Request,{params}:{params:Promise<{team:string}>}){
  if(!isApiRequestAllowed(request))return NextResponse.json({error:"Untrusted API request"},{status:403,headers});
  const {team}=await params,query=new URL(request.url).searchParams;
  if(query.getAll("incarnationId").length!==1||query.getAll("recordedLeadSessionId").length!==1)return NextResponse.json({code:"plan_evidence_invalid_query"},{status:400,headers});
  try{return NextResponse.json(await readPlanApprovalObservation({teamId:team,incarnationId:query.get("incarnationId")??"",
    recordedLeadSessionId:query.get("recordedLeadSessionId")||null}),{headers});}
  catch(error){
    if(error instanceof ScopedTeamObservationChanged)return NextResponse.json({code:"plan_evidence_scope_changed"},{status:409,headers});
    return NextResponse.json({code:"plan_evidence_unavailable"},{status:503,headers});
  }
}
