import {NextResponse} from "next/server";
import {isApiRequestAllowed} from "@/lib/request-security";
import {validStartRecoveryReconcileRequest} from "@/lib/team-contract/member-start-recovery";
import {readStartRecoveryReconcileReceipt,StartRecoveryReceiptUnconfirmed} from "@/lib/team-contract/read-member-start-reconciliation";
import {ScopedTeamObservationChanged} from "@/lib/team-contract/scoped-team-observation";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"no-store"};
const keys=["incarnationId","leadSessionId","name","memberId","admittedAt","sessionId","executionId","observedAt","generation","status","reconciliationKey"];
const positive=(raw:string|null)=>raw&&/^[1-9]\d{0,15}$/.test(raw)&&Number.isSafeInteger(Number(raw))?Number(raw):null;
/** Exact historical acknowledgement. No start, unlock, or host observation. */
export async function GET(request:Request,{params}:{params:Promise<{team:string}>}){
  if(!isApiRequestAllowed(request))return NextResponse.json({error:"Untrusted API request"},{status:403,headers});
  if(request.url.length>16384)return NextResponse.json({code:"start_recovery_invalid_query"},{status:400,headers});
  const {team}=await params,query=new URL(request.url).searchParams;
  if(keys.some(key=>query.getAll(key).length!==1)||[...query.keys()].some(key=>!keys.includes(key)))
    return NextResponse.json({code:"start_recovery_invalid_query"},{status:400,headers});
  const input={team,identity:{incarnationId:query.get("incarnationId"),leadSessionId:query.get("leadSessionId")},
    reconciliationKey:query.get("reconciliationKey"),target:{name:query.get("name"),memberId:query.get("memberId"),
      admittedAt:positive(query.get("admittedAt")),sessionId:query.get("sessionId"),executionId:query.get("executionId"),
      observedAt:positive(query.get("observedAt")),generation:positive(query.get("generation")),status:query.get("status")}};
  if(!validStartRecoveryReconcileRequest(input))return NextResponse.json({code:"start_recovery_invalid_query"},{status:400,headers});
  try{return NextResponse.json(await readStartRecoveryReconcileReceipt(input),{headers});}
  catch(error){
    if(error instanceof StartRecoveryReceiptUnconfirmed||error instanceof ScopedTeamObservationChanged)
      return NextResponse.json({code:"start_recovery_receipt_unconfirmed",status:"uncertain"},{status:409,headers});
    return NextResponse.json({code:"start_recovery_observation_unavailable",status:"uncertain"},{status:503,headers});
  }
}
