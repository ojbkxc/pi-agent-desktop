"use client";

import {useEffect,useLayoutEffect,useRef,useState} from "react";
import {useI18n} from "@/hooks/useI18n";
import {isImeComposing} from "@/lib/ime";
import type {WorkbenchMember,WorkbenchTicket} from "@/lib/agent-teams-swimlane";
import {
  decodeRecoveryAvailability, decodeRecoveryDispatchReceipt, recoveryAvailabilityUrl, recoveryDispatchBody,
  type RecoveryAvailabilityRequest, type RecoveryCandidate,
} from "@/lib/team-contract/assignment-custody-recovery";
import {
  ASSIGNMENT_EVIDENCE_KEY, beginAssignmentEvidence, blockingEvidence, evidenceScope, finishAssignmentEvidence,
  isEvidenceRunning, readAssignmentEvidence, subscribeAssignmentEvidence,
  type AssignmentEvidence,
} from "./dispatch-evidence";
import {newClientRequestId} from "./DispatchPanel";
import {AssignmentReceiptReadback} from "./AssignmentReceiptReadback";

/** The authoritative server candidate must also describe the currently
 * displayed runtime task and exact member, never just a matching name. */
export function recoveryCandidateMatchesSnapshot(candidate:RecoveryCandidate,ticket:WorkbenchTicket,members:readonly WorkbenchMember[]):boolean {
  if(candidate.ticketId!==ticket.id||ticket.source==="plan"||ticket.status!=="open"||candidate.subject!==ticket.subject.slice(0,512))return false;
  const rows=ticket.assignments.filter(row=>row.id===candidate.assignmentId);
  const row=rows[0];
  if(rows.length!==1||row.status!=="pending"||(ticket.source!=="runtime"&&row.evidenceOrigin!=="runtime")
    ||row.assignee!==candidate.target.name||!row.lastActivityAt||Date.parse(row.lastActivityAt)!==candidate.expectedUpdatedAt||
    ticket.assignments.some(other=>other!==row&&other.status!=="ended"))return false;
  const matches=members.filter(member=>member.id===candidate.target.memberId);
  const member=matches[0];
  return matches.length===1&&members.filter(other=>other.name===candidate.target.name).length===1&&!member.isLead
    &&member.name===candidate.target.name&&typeof candidate.target.expectedSessionId==="string"
    &&member.sessionId===candidate.target.expectedSessionId&&(member.status==="running"||member.status==="idle");
}
const candidateSignature=(candidate:RecoveryCandidate)=>JSON.stringify([candidate.ticketId,candidate.assignmentId,
  candidate.expectedUpdatedAt,candidate.subject,candidate.rowKey,candidate.target.name,candidate.target.memberId,candidate.target.expectedSessionId]);
type CheckState="idle"|"loading"|"ready"|"unavailable"|"changed"|"submitting";

/** Explicit, new scoped admission. The old result history below/above this
 * panel remains read-only. A read failure never becomes an eligible candidate.
 * Share the whole-ticket durable journal with normal dispatch. */
export function AssignmentCustodyRecoveryPanel({request,ticket,members,onActionDone}:{
  request:RecoveryAvailabilityRequest;ticket:WorkbenchTicket;members:readonly WorkbenchMember[];onActionDone?:()=>void;
}){
  const {t}=useI18n();
  const [state,setState]=useState<CheckState>("idle");
  const [candidate,setCandidate]=useState<RecoveryCandidate|null>(null);
  const [review,setReview]=useState<RecoveryCandidate|null>(null);
  const [records,setRecords]=useState<AssignmentEvidence[]|null>(null);
  const [writeUnavailable,setWriteUnavailable]=useState(false);
  const scope=evidenceScope(request.team,request.identity);
  const checkRef=useRef<HTMLButtonElement>(null),reviewRef=useRef<HTMLButtonElement>(null),confirmRef=useRef<HTMLButtonElement>(null);
  const panelRef=useRef<HTMLElement>(null);
  const mounted=useRef(false),readController=useRef<AbortController|null>(null),posting=useRef(false);
  const current=useRef({request,ticket,members});
  current.current={request,ticket,members};
  const related=records?.filter(item=>evidenceScope(item.team,item.identity)===scope&&item.ticketId===ticket.id)??[];
  const retained=related.filter(item=>item.recoverCustody||item.phase==="pending"||item.phase==="uncertain"||item.phase==="conflict");
  const eligible=!!candidate&&recoveryCandidateMatchesSnapshot(candidate,ticket,members);
  const blocked=records===null||writeUnavailable||!scope||!!(candidate&&records&&scope&&blockingEvidence(records,scope,ticket.id,candidate.rowKey));
  useLayoutEffect(()=>{
    mounted.current=true;
    return()=>{mounted.current=false;readController.current?.abort();readController.current=null;};
  },[]);
  useEffect(()=>{
    const reload=()=>setRecords(readAssignmentEvidence());
    reload();
    const unsubscribe=subscribeAssignmentEvidence(reload);
    const storage=(event:StorageEvent)=>{if(event.key===ASSIGNMENT_EVIDENCE_KEY||event.key===null)reload();};
    window.addEventListener("storage",storage);
    return()=>{unsubscribe();window.removeEventListener("storage",storage);};
  },[]);
  useLayoutEffect(()=>{
    if(review&&!eligible){
      readController.current?.abort();
      setReview(null);setCandidate(null);setState("changed");
      if(document.activeElement===document.body||panelRef.current?.contains(document.activeElement))panelRef.current?.focus({preventScroll:true});
    }
  },[review,eligible]);
  const sameScope=()=>mounted.current&&evidenceScope(current.current.request.team,current.current.request.identity)===scope
    &&current.current.ticket.id===ticket.id;
  const matchingCurrent=(value:RecoveryCandidate)=>sameScope()&&recoveryCandidateMatchesSnapshot(value,current.current.ticket,current.current.members);
  const focusPanel=()=>{if(document.activeElement===document.body||panelRef.current?.contains(document.activeElement))panelRef.current?.focus({preventScroll:true});};
  const read=async():Promise<RecoveryCandidate|null|undefined>=>{
    if(readController.current||posting.current||!scope)return undefined;
    const controller=new AbortController();
    readController.current=controller;
    const timer=window.setTimeout(()=>controller.abort(),10_000);
    try{
      const response=await fetch(recoveryAvailabilityUrl(request),{method:"GET",cache:"no-store",signal:controller.signal});
      if(!response.ok)return undefined;
      const payload=decodeRecoveryAvailability(await response.json(),request);
      if(!payload||controller.signal.aborted||!sameScope())return undefined;
      const targeted=payload.candidates.filter(value=>value.ticketId===ticket.id);
      if(targeted.length>1||targeted.length===1&&!matchingCurrent(targeted[0]))return undefined;
      return targeted[0]??null;
    }catch{return undefined;}
    finally{
      window.clearTimeout(timer);
      if(readController.current===controller)readController.current=null;
    }
  };
  const check=async()=>{
    if(readController.current||posting.current)return;
    setReview(null);setCandidate(null);setState("loading");
    const value=await read();
    if(!sameScope())return;
    setCandidate(value??null);
    setState(value===undefined?"unavailable":"ready");
  };
  const cancelReview=()=>{
    readController.current?.abort();
    setReview(null);
    if(state==="loading"){setState("idle");setCandidate(null);}
    requestAnimationFrame(()=>{if(mounted.current) (reviewRef.current??checkRef.current)?.focus({preventScroll:true});});
  };
  const startReview=()=>{
    if(!candidate||!eligible||blocked||readController.current||posting.current)return;
    setReview(candidate);
    requestAnimationFrame(()=>{if(mounted.current)confirmRef.current?.focus({preventScroll:true});});
  };
  const confirm=async()=>{
    if(!review||!candidate||!eligible||blocked||readController.current||posting.current||!matchingCurrent(review))return;
    const reviewed=review;
    setState("loading");
    // Re-read authoritative eligibility at confirmation. A candidate changing
    // its owner/revision/session during the review is not a fresh consent.
    const fresh=await read();
    if(!sameScope())return;
    if(!fresh||candidateSignature(fresh)!==candidateSignature(reviewed)||!matchingCurrent(fresh)){
      setReview(null);setCandidate(null);setState("changed");focusPanel();return;
    }
    const clientRequestId=newClientRequestId();
    const body=recoveryDispatchBody(fresh,request.identity,clientRequestId);
    const record:AssignmentEvidence={team:request.team,identity:{...request.identity},ticketId:fresh.ticketId,
      rowKey:fresh.rowKey,clientRequestId,action:"reassign",recoverCustody:true,previousAssignmentId:fresh.assignmentId,
      target:{...fresh.target},phase:"pending"};
    if(!beginAssignmentEvidence(record)){
      const latest=readAssignmentEvidence();
      setRecords(latest);
      if(!latest||!scope||!blockingEvidence(latest,scope,fresh.ticketId,fresh.rowKey))setWriteUnavailable(true);
      setReview(null);setCandidate(null);setState("unavailable");focusPanel();return;
    }
    posting.current=true;
    setReview(null);setCandidate(null);setState("submitting");
    const controller=new AbortController(),timer=window.setTimeout(()=>controller.abort(),30_000);
    try{
      const response=await fetch(`/api/teams/${encodeURIComponent(request.team)}/assignments`,{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:controller.signal,
      });
      const payload=await response.json().catch(()=>null);
      const receipt=response.ok?decodeRecoveryDispatchReceipt(payload,request,fresh,clientRequestId):null;
      if(receipt)finishAssignmentEvidence(record,receipt.phase,receipt.outcome,undefined,receipt.receipt);
      else finishAssignmentEvidence(record,"uncertain");
    }catch{finishAssignmentEvidence(record,"uncertain");}
    finally{
      window.clearTimeout(timer);posting.current=false;
      // A late receipt updates its original durable journal only, never a new
      // team or task view. There is deliberately no automatic POST retry.
      if(sameScope()){setState("idle");focusPanel();onActionDone?.();}
    }
  };
  return <section className="agent-teams-custody-recovery" data-testid="assignment-custody-recovery" ref={panelRef} tabIndex={-1}
    aria-label={t("teams.recovery.heading")} onKeyDown={event=>{
      if(review&&!posting.current&&event.key==="Escape"&&!isImeComposing(event)){
        event.preventDefault();event.stopPropagation();cancelReview();
      }
    }}>
    <h4>{t("teams.recovery.heading")}</h4>
    <p>{t("teams.recovery.boundary")}</p>
    <button ref={checkRef} type="button" className="agent-teams-timeline-button" disabled={state==="loading"||state==="submitting"||!!review}
      onClick={()=>void check()}>{t("teams.recovery.check")}</button>
    {(state==="loading"||state==="submitting")&&<p role="status">{t(state==="loading"?"teams.recovery.checking":"teams.recovery.submitting")}</p>}
    {state==="unavailable"&&<p role="alert">{t("teams.recovery.unavailable")}</p>}
    {state==="changed"&&<p role="alert">{t("teams.recovery.changed")}</p>}
    {state==="ready"&&!candidate&&<p role="status">{t("teams.recovery.none")}</p>}
    {candidate&&!eligible&&<p role="alert">{t("teams.recovery.changed")}</p>}
    {records===null||writeUnavailable?<p role="status">{t("teams.recovery.journalUnavailable")}</p>:null}
    {candidate&&eligible&&<div className="agent-teams-custody-candidate" data-testid="assignment-recovery-candidate">
      <div><strong>{t("teams.recovery.oldAssignment")}</strong> <code>{candidate.assignmentId}</code></div>
      <div><strong>{t("teams.recovery.currentMember")}</strong> {candidate.target.name}</div>
      <div><span>{t("teams.recovery.memberId")}</span> <code>{candidate.target.memberId}</code></div>
      <div><span>{t("teams.recovery.sessionId")}</span> <code>{candidate.target.expectedSessionId}</code></div>
      {blocked&&<p role="status">{t("teams.recovery.blocked")}</p>}
      {!review&&<button ref={reviewRef} type="button" className="agent-teams-timeline-button" disabled={blocked||state!=="ready"}
        onClick={startReview}>{t("teams.recovery.review")}</button>}
      {review&&<div className="agent-teams-custody-confirm" role="group" aria-label={t("teams.recovery.review")}>
        <p>{t("teams.recovery.confirmText")}</p>
        <div>
          <button ref={confirmRef} type="button" className="agent-teams-timeline-button agent-teams-timeline-button--primary"
            disabled={blocked||state!=="ready"||candidateSignature(candidate)!==candidateSignature(review)}
            onClick={()=>void confirm()}>{t("teams.recovery.confirm")}</button>
          <button type="button" className="agent-teams-timeline-button" onClick={cancelReview}>{t("common.cancel")}</button>
        </div>
      </div>}
    </div>}
    {retained.length>0&&<ul className="agent-teams-custody-receipts">
      {retained.map(record=><li key={record.clientRequestId} data-testid="assignment-recovery-receipt">
        {record.recoverCustody&&<div><strong>{t("teams.recovery.oldAssignment")}</strong> <code>{record.previousAssignmentId}</code></div>}
        {record.phase==="delivered"||record.phase==="skipped" ? <>
          <strong>{t("teams.recovery.recorded")}</strong>
          <div><span>{t("teams.recovery.newAssignment")}</span> <code>{record.receipt?.assignmentId}</code></div>
          {record.outcome&&<p>{t(`teams.dispatch.outcome.${record.outcome}`)}</p>}
          <p>{t("teams.dispatch.readbackScope")}</p>
        </> : <>
          <p role="status">{t(isEvidenceRunning(record)?"teams.recovery.submitting":"teams.recovery.blocked")}</p>
          {(record.phase==="pending"||record.phase==="uncertain")&&!isEvidenceRunning(record)&&
            <AssignmentReceiptReadback record={record} outcomeLabel={record.outcome?t(`teams.dispatch.outcome.${record.outcome}`):undefined}/>}
        </>}
      </li>)}
    </ul>}
  </section>;
}
