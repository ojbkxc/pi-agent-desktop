import {NextResponse} from "next/server";
import {isApiRequestAllowed} from "@/lib/request-security";
import {validRecoveryAvailabilityRequest} from "@/lib/team-contract/assignment-custody-recovery";
import {readRecoveryAvailability,RecoveryAvailabilityBlocked} from "@/lib/team-contract/read-assignment-custody-recovery";
import {ScopedTeamObservationChanged} from "@/lib/team-contract/scoped-team-observation";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store"};
export async function GET(request:Request,{params}:{params:Promise<{team:string}>}){
  if(!isApiRequestAllowed(request))return NextResponse.json({error:"Untrusted API request"},{status:403,headers});
  const {team}=await params,query=new URL(request.url).searchParams;
  if(["incarnationId","leadSessionId"].some(key=>query.getAll(key).length!==1))return NextResponse.json({code:"recovery_invalid_query"},{status:400,headers});
  const input={team,identity:{incarnationId:query.get("incarnationId"),leadSessionId:query.get("leadSessionId")}};
  if(!validRecoveryAvailabilityRequest(input))return NextResponse.json({code:"recovery_invalid_query"},{status:400,headers});
  try{return NextResponse.json(await readRecoveryAvailability(input),{headers});}
  catch(error){
    if(error instanceof ScopedTeamObservationChanged)return NextResponse.json({code:"recovery_scope_changed"},{status:409,headers});
    if(error instanceof RecoveryAvailabilityBlocked)return NextResponse.json({code:"recovery_runtime_blocked"},{status:409,headers});
    return NextResponse.json({code:"recovery_observation_unavailable"},{status:503,headers});
  }
}
