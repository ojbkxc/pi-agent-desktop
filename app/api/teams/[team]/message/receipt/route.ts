import {NextResponse} from "next/server";
import {isApiRequestAllowed} from "@/lib/request-security";
import {validDirectMessageRequest} from "@/lib/team-contract/direct-message-receipt";
import {readDirectMessageReceipt} from "@/lib/team-contract/read-direct-message-receipt";
import {ScopedTeamObservationChanged} from "@/lib/team-contract/scoped-team-observation";
export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store"};
export async function GET(req:Request,{params}:{params:Promise<{team:string}>}){
  if(!isApiRequestAllowed(req))return NextResponse.json({error:"Untrusted API request"},{status:403,headers});
  const {team}=await params,query=new URL(req.url).searchParams;
  const fields=["clientRequestId","mode","incarnationId","leadSessionId","name","memberId","expectedSessionId"];
  if(fields.some(field=>query.getAll(field).length!==1))return NextResponse.json({code:"message_receipt_invalid_query"},{status:400,headers});
  const request={team,clientRequestId:query.get("clientRequestId"),mode:query.get("mode"),
    identity:{incarnationId:query.get("incarnationId"),leadSessionId:query.get("leadSessionId")},
    target:{name:query.get("name"),memberId:query.get("memberId"),expectedSessionId:query.get("expectedSessionId")||null}};
  if(!validDirectMessageRequest(request))return NextResponse.json({code:"message_receipt_invalid_query"},{status:400,headers});
  try{return NextResponse.json(await readDirectMessageReceipt(request),{headers});}
  catch(error){
    if(error instanceof ScopedTeamObservationChanged)return NextResponse.json({code:"message_receipt_scope_changed"},{status:409,headers});
    return NextResponse.json({code:"message_receipt_unavailable"},{status:503,headers});
  }
}
