import {NextResponse} from "next/server";
import {isApiRequestAllowed} from "@/lib/request-security";
import {validReceiptObservationRequest} from "@/lib/team-contract/assignment-receipt-observation";
import {readAssignmentReceiptObservation} from "@/lib/team-contract/read-assignment-receipt";
import {ScopedTeamObservationChanged} from "@/lib/team-contract/scoped-team-observation";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store"};
/** Read-only inspection of one original operation; never calls dispatchAssignment. */
export async function GET(request:Request,{params}:{params:Promise<{team:string}>}){
  if(!isApiRequestAllowed(request))return NextResponse.json({error:"Untrusted API request"},{status:403,headers});
  const {team}=await params,query=new URL(request.url).searchParams;
  const fields=["ticketId","clientRequestId","rowKey","action","incarnationId","leadSessionId","name","memberId","expectedSessionId"];
  if(fields.some(field=>query.getAll(field).length!==1))return NextResponse.json({code:"receipt_invalid_query"},{status:400,headers});
  const recover=query.getAll("recoverCustody");
  if(recover.length>1||recover.length===1&&recover[0]!=="1")return NextResponse.json({code:"receipt_invalid_query"},{status:400,headers});
  const input={team,...(recover.length?{recoverCustody:true as const}:{}),ticketId:query.get("ticketId"),clientRequestId:query.get("clientRequestId"),action:query.get("action"),rowKey:query.get("rowKey"),
    identity:{incarnationId:query.get("incarnationId"),leadSessionId:query.get("leadSessionId")},
    target:{name:query.get("name"),memberId:query.get("memberId"),expectedSessionId:query.get("expectedSessionId")||null}};
  if(!validReceiptObservationRequest(input))return NextResponse.json({code:"receipt_invalid_query"},{status:400,headers});
  try{return NextResponse.json(await readAssignmentReceiptObservation(input),{headers});}
  catch(error){
    if(error instanceof ScopedTeamObservationChanged)return NextResponse.json({code:"receipt_scope_changed"},{status:409,headers});
    return NextResponse.json({code:"receipt_observation_unavailable"},{status:503,headers});
  }
}
