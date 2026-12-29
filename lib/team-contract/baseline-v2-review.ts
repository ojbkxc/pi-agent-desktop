/** Signed synthetic reviewed-draft evidence, not human authentication,
 * production plan approval, task admission or a migration writer. */
import {assessSyntheticV2Ingress,type CandidateV2,type SourceScope,type TargetScope} from "./baseline-v2-ingress";
const DOMAIN="pi-team-v2-reviewed-plan-decision\0";
const DECISION_KIND="synthetic-v2-plan-review-decision";
const REPORT_KIND="synthetic-v2-reviewed-plan";
const EVIDENCE_KIND="synthetic-human-decision-declaration";
const MAX_CANDIDATE=4*1024*1024;
const MAX_DECISION=8*1024;
const MAX_SNAPSHOT=5*1024*1024;
const encoder=new TextEncoder();

export interface ExpectedReviewV2 {
  reviewerId:string;evidenceId:string;requestId:string;reviewRevision:number;publicKeyHex:string;decisionSha256:string;
}
export interface SignedReviewEvidenceV2{decisionJson:string;signatureHex:string}
type DecisionKind="approve_draft"|"reject_draft"|"changes_requested";
export interface ReviewDecisionV2{
  schemaVersion:2;kind:typeof DECISION_KIND;fixtureId:string;source:SourceScope;target:TargetScope;
  inputSha256:string;candidateSha256:string;planSha256:string;
  reviewRevision:number;requestId:string;reviewerId:string;evidenceId:string;evidenceKind:typeof EVIDENCE_KIND;decision:DecisionKind;
}
export interface VerifiedSyntheticReviewV2{
  decision:ReviewDecisionV2;decisionSha256:string;reviewerKeySha256:string;signatureHex:string;
  verification:"matched-supplied-synthetic-key";
}
export type ReviewErrorCode="candidate_invalid"|"review_evidence_required"|"invalid_review_wire"|"review_scope_mismatch"|
  "invalid_review_trust"|"invalid_review_signature"|"review_rejected"|"review_changes_requested"|"limit_exceeded"|"review_crypto_unavailable";
interface NoAuthority{
  requiresUserConfirmation:true;humanIdentityAuthenticated:false;productionApprovalAuthorized:false;importAuthorized:false;executionAuthorized:false;
}
export interface ReviewedDraftV2 extends NoAuthority{
  schemaVersion:2;kind:typeof REPORT_KIND;status:"reviewed-draft";candidateSha256:string;candidate:CandidateV2;
  review:VerifiedSyntheticReviewV2;blockers:string[];
}
export interface BlockedReviewV2 extends NoAuthority{
  schemaVersion:2;kind:typeof REPORT_KIND;status:"blocked";blockers:ReviewErrorCode[];review:VerifiedSyntheticReviewV2|null;
}
type DeepReadonly<T>=T extends ReadonlyArray<infer E>?ReadonlyArray<DeepReadonly<E>>:
  T extends object?{readonly [K in keyof T]:DeepReadonly<T[K]>}:T;
export type SyntheticReviewReportV2=DeepReadonly<ReviewedDraftV2|BlockedReviewV2>;
function immutable<T>(value:T):DeepReadonly<T>{
  if(value!==null&&typeof value==="object"){
    for(const nested of Object.values(value))immutable(nested);
    Object.freeze(value);
  }
  return value as DeepReadonly<T>;
}
class ReviewError extends Error{constructor(readonly code:ReviewErrorCode){super(code);}}
function fail(code:ReviewErrorCode):never{throw new ReviewError(code);}
function authority():NoAuthority{
  return {requiresUserConfirmation:true,humanIdentityAuthenticated:false,productionApprovalAuthorized:false,importAuthorized:false,executionAuthorized:false};
}
function blocked(code:ReviewErrorCode,review:VerifiedSyntheticReviewV2|null=null):BlockedReviewV2{
  return {schemaVersion:2,kind:REPORT_KIND,status:"blocked",blockers:[code],review,...authority()};
}
function exact(raw:unknown,keys:readonly string[],code:ReviewErrorCode):Record<string,unknown>{
  if(!raw||typeof raw!=="object"||Array.isArray(raw)||Reflect.ownKeys(raw).length!==keys.length)return fail(code);
  const result:Record<string,unknown>={};
  for(const key of keys){
    const descriptor=Object.getOwnPropertyDescriptor(raw,key);
    if(!descriptor||!Object.hasOwn(descriptor,"value"))return fail(code);
    result[key]=descriptor.value;
  }
  return result;
}
function text(value:unknown,code:ReviewErrorCode):string{
  if(typeof value!=="string"||[...value].some(ch=>{const n=ch.codePointAt(0)!;return n>=0xd800&&n<=0xdfff;}))return fail(code);
  return value;
}
function integer(value:unknown,code:ReviewErrorCode):number{
  if(typeof value!=="number"||!Number.isInteger(value)||value<0)return fail(code);
  return value;
}
function parseScope(value:unknown):SourceScope{
  const code="invalid_review_wire";
  const r=exact(value,["teamId","incarnationId","revision"],code);
  return {teamId:text(r.teamId,code),incarnationId:text(r.incarnationId,code),revision:integer(r.revision,code)};
}
function parseTarget(value:unknown):TargetScope{
  const code="invalid_review_wire";
  const r=exact(value,["teamId","incarnationId","initialRevision","maxConcurrentTasks"],code);
  return {teamId:text(r.teamId,code),incarnationId:text(r.incarnationId,code),initialRevision:integer(r.initialRevision,code),
    maxConcurrentTasks:integer(r.maxConcurrentTasks,code)};
}
function readTrust(value:unknown):ExpectedReviewV2{
  const code="invalid_review_trust";
  const r=exact(value,["reviewerId","evidenceId","requestId","reviewRevision","publicKeyHex","decisionSha256"],code);
  return {reviewerId:text(r.reviewerId,code),evidenceId:text(r.evidenceId,code),requestId:text(r.requestId,code),
    reviewRevision:integer(r.reviewRevision,code),publicKeyHex:text(r.publicKeyHex,code),decisionSha256:text(r.decisionSha256,code)};
}
function readEvidence(value:unknown):SignedReviewEvidenceV2{
  if(value===null||value===undefined)return fail("review_evidence_required");
  const code="invalid_review_wire";
  const r=exact(value,["decisionJson","signatureHex"],code);
  return {decisionJson:text(r.decisionJson,code),signatureHex:text(r.signatureHex,code)};
}
function readDecision(raw:string):ReviewDecisionV2{
  if(raw.length>MAX_DECISION||encoder.encode(raw).byteLength>MAX_DECISION)return fail("limit_exceeded");
  const code="invalid_review_wire";
  let parsed:unknown;try{parsed=JSON.parse(raw);}catch{return fail(code);}
  if(JSON.stringify(parsed)!==raw)return fail(code);
  const r=exact(parsed,["schemaVersion","kind","fixtureId","source","target","inputSha256","candidateSha256","planSha256",
    "reviewRevision","requestId","reviewerId","evidenceId","evidenceKind","decision"],code);
  if(r.schemaVersion!==2||r.kind!==DECISION_KIND||r.evidenceKind!==EVIDENCE_KIND||
    (r.decision!=="approve_draft"&&r.decision!=="reject_draft"&&r.decision!=="changes_requested"))return fail(code);
  const decision:ReviewDecisionV2={schemaVersion:2,kind:DECISION_KIND,fixtureId:text(r.fixtureId,code),source:parseScope(r.source),target:parseTarget(r.target),
    inputSha256:text(r.inputSha256,code),candidateSha256:text(r.candidateSha256,code),planSha256:text(r.planSha256,code),
    reviewRevision:integer(r.reviewRevision,code),requestId:text(r.requestId,code),reviewerId:text(r.reviewerId,code),
    evidenceId:text(r.evidenceId,code),evidenceKind:EVIDENCE_KIND,decision:r.decision};
  if(JSON.stringify(decision)!==raw)return fail(code);
  return decision;
}
function namespace(value:string,fixture:string,kind:string):boolean{
  const prefix=`${fixture}:${kind}:`;
  return value.startsWith(prefix)&&/^[a-z0-9][a-z0-9_-]{0,47}$/u.test(value.slice(prefix.length));
}
function hex(value:string,bytes:number,code:ReviewErrorCode):Uint8Array<ArrayBuffer>{
  if(value.length!==bytes*2||!/^[0-9a-f]+$/u.test(value))return fail(code);
  const buffer=new Uint8Array(bytes);
  for(let n=0;n<bytes;n++)buffer[n]=Number.parseInt(value.slice(n*2,n*2+2),16);
  return buffer;
}
async function sha(bytes:Uint8Array<ArrayBuffer>):Promise<string>{
  const subtle=globalThis.crypto?.subtle;if(!subtle)return fail("review_crypto_unavailable");
  const hash=new Uint8Array(await subtle.digest("SHA-256",bytes));
  return [...hash].map(b=>b.toString(16).padStart(2,"0")).join("");
}

async function verify(rawIngress:string,expectedIngress:unknown,candidateJson:string,evidenceInput:unknown,expectedReviewInput:unknown){
  if(typeof candidateJson!=="string"||candidateJson.length>MAX_CANDIDATE||encoder.encode(candidateJson).byteLength>MAX_CANDIDATE)return fail("limit_exceeded");
  // Snapshot the review context/evidence before any async hashing. Preserve
  // candidate-invalid precedence if either supplied object is malformed.
  let expectedReview:ExpectedReviewV2|undefined,evidence:SignedReviewEvidenceV2|undefined;
  let trustError:unknown,evidenceError:unknown;
  try{expectedReview=readTrust(expectedReviewInput);}catch(error){trustError=error;}
  try{evidence=readEvidence(evidenceInput);}catch(error){evidenceError=error;}
  const candidate=await assessSyntheticV2Ingress(rawIngress,expectedIngress);
  if(candidate.status!=="draft-for-review"||JSON.stringify(candidate)!==candidateJson)return fail("candidate_invalid");
  const candidateSha256=await sha(encoder.encode(candidateJson));
  if(trustError||!expectedReview)return fail("invalid_review_trust");
  const fixture=candidate.fixtureId;
  if(!namespace(expectedReview.reviewerId,fixture,"plan-reviewer")||!namespace(expectedReview.evidenceId,fixture,"review-evidence")
    ||!namespace(expectedReview.requestId,fixture,"review-request")||!Number.isSafeInteger(expectedReview.reviewRevision)||expectedReview.reviewRevision===0)
    return fail("invalid_review_trust");
  const key=hex(expectedReview.publicKeyHex,32,"invalid_review_trust");
  hex(expectedReview.decisionSha256,32,"invalid_review_trust");
  if(evidenceError)throw evidenceError;
  if(!evidence)return fail("review_evidence_required");
  const decision=readDecision(evidence.decisionJson);
  const decisionSha256=await sha(encoder.encode(evidence.decisionJson));
  if(decisionSha256!==expectedReview.decisionSha256||decision.fixtureId!==fixture||JSON.stringify(decision.source)!==JSON.stringify(candidate.source)
    ||JSON.stringify(decision.target)!==JSON.stringify(candidate.target)||decision.inputSha256!==candidate.inputSha256
    ||decision.candidateSha256!==candidateSha256||decision.planSha256!==candidate.planSha256
    ||decision.reviewRevision!==expectedReview.reviewRevision||decision.requestId!==expectedReview.requestId
    ||decision.reviewerId!==expectedReview.reviewerId||decision.evidenceId!==expectedReview.evidenceId)return fail("review_scope_mismatch");
  const signature=hex(evidence.signatureHex,64,"invalid_review_signature");
  const subtle=globalThis.crypto?.subtle;
  if(!subtle)return fail("review_crypto_unavailable");
  try{
    const publicKey=await subtle.importKey("raw",key,{name:"Ed25519"},false,["verify"]);
    const valid=await subtle.verify({name:"Ed25519"},publicKey,signature,encoder.encode(DOMAIN+evidence.decisionJson));
    if(!valid)return fail("invalid_review_signature");
  }catch(error){
    if(error instanceof ReviewError)throw error;
    if(error instanceof DOMException&&error.name==="NotSupportedError")return fail("review_crypto_unavailable");
    return fail("invalid_review_signature");
  }
  const review:VerifiedSyntheticReviewV2={decision,decisionSha256,
    reviewerKeySha256:await sha(key),signatureHex:evidence.signatureHex,verification:"matched-supplied-synthetic-key"};
  return {candidate,candidateSha256,review};
}

export async function assessSyntheticReviewedPlan(rawIngress:string,expectedIngress:unknown,candidateJson:string,evidence:unknown,
  expectedReview:unknown):Promise<SyntheticReviewReportV2>{
  try{
    const {candidate,candidateSha256,review}=await verify(rawIngress,expectedIngress,candidateJson,evidence,expectedReview);
    if(review.decision.decision==="reject_draft")return immutable(blocked("review_rejected",review));
    if(review.decision.decision==="changes_requested")return immutable(blocked("review_changes_requested",review));
    const report:ReviewedDraftV2={schemaVersion:2,kind:REPORT_KIND,status:"reviewed-draft",candidateSha256,candidate,review,
      blockers:[...candidate.blockers,"reviewed-synthetic-draft-is-not-production-approval"],...authority()};
    return immutable(report);
  }catch(error){return immutable(blocked(error instanceof ReviewError?error.code:"invalid_review_wire"));}
}

/** Exact re-derivation; no approval or execution authority is returned. */
export async function verifyReviewedSnapshotJson(rawIngress:string,expectedIngress:unknown,candidateJson:string,evidence:unknown,
  expectedReview:unknown,snapshotJson:string):Promise<boolean>{
  if(typeof snapshotJson!=="string"||snapshotJson.length>MAX_SNAPSHOT||encoder.encode(snapshotJson).byteLength>MAX_SNAPSHOT)return false;
  const result=await assessSyntheticReviewedPlan(rawIngress,expectedIngress,candidateJson,evidence,expectedReview);
  return result.status==="reviewed-draft"&&JSON.stringify(result)===snapshotJson;
}
