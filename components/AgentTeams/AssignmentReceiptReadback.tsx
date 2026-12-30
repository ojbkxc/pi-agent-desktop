"use client";

import {useEffect,useLayoutEffect,useRef,useState} from "react";
import {useI18n} from "@/hooks/useI18n";
import {decodeAssignmentReceiptObservation,type UnconfirmedObservationReason} from "@/lib/team-contract/assignment-receipt-observation";
import {isEvidenceRunning,observationRequest,reconcileAssignmentEvidence,type AssignmentEvidence} from "./dispatch-evidence";

const reasonKeys:Record<UnconfirmedObservationReason,string>={
  missing:"teams.dispatch.readbackMissing",prepared:"teams.dispatch.readbackPrepared","pending-send":"teams.dispatch.readbackPending",
  failed:"teams.dispatch.readbackFailed","assignment-unbound":"teams.dispatch.readbackUnbound","operation-mismatch":"teams.dispatch.readbackMismatch",
};
export function AssignmentReceiptReadback({record,outcomeLabel}:{record:AssignmentEvidence;outcomeLabel?:string}){
  const {t}=useI18n();
  const [status,setStatus]=useState<"idle"|"loading"|"unavailable"|UnconfirmedObservationReason>("idle");
  const panel=useRef<HTMLSpanElement>(null),button=useRef<HTMLButtonElement>(null);
  const inFlight=useRef<AbortController|null>(null);
  const shouldFocus=useRef(false);
  useEffect(()=>()=>{inFlight.current?.abort();inFlight.current=null;},[]);
  useLayoutEffect(()=>{
    if(record.readback&&shouldFocus.current){panel.current?.focus({preventScroll:true});shouldFocus.current=false;}
  },[record.readback]);
  const check=async()=>{
    if(inFlight.current||isEvidenceRunning(record)||(record.phase!=="pending"&&record.phase!=="uncertain"))return;
    const input=observationRequest(record),controller=new AbortController();
    inFlight.current=controller;setStatus("loading");
    const timer=window.setTimeout(()=>controller.abort(),10_000);
    try{
      const query=new URLSearchParams({
        ticketId:input.ticketId,clientRequestId:input.clientRequestId,action:input.action,rowKey:input.rowKey,
        incarnationId:input.identity.incarnationId,leadSessionId:input.identity.leadSessionId,
        name:input.target.name,memberId:input.target.memberId,expectedSessionId:input.target.expectedSessionId??"",
      });
      if(input.recoverCustody)query.set("recoverCustody","1");
      const response=await fetch(`/api/teams/${encodeURIComponent(input.team)}/assignments/receipt?${query}`,{method:"GET",cache:"no-store",signal:controller.signal});
      if(!response.ok)throw Error("Unavailable");
      const payload=await response.json(),observed=decodeAssignmentReceiptObservation(payload,input);
      if(inFlight.current!==controller)return;
      if(controller.signal.aborted){setStatus("unavailable");return;}
      if(!observed)throw Error("Invalid receipt");
      if(observed.state==="unconfirmed"){setStatus(observed.reason);return;}
      shouldFocus.current=document.activeElement===button.current||document.activeElement===document.body;
      if(!reconcileAssignmentEvidence(record,payload)){shouldFocus.current=false;setStatus("unavailable");return;}
      setStatus("idle");
    }catch{
      if(inFlight.current===controller)setStatus("unavailable");
    }finally{
      window.clearTimeout(timer);
      if(inFlight.current===controller)inFlight.current=null;
    }
  };
  return <span className="agent-teams-assignment-readback" data-testid="assignment-receipt-readback" ref={panel} tabIndex={-1}>
    {record.readback ? <span role="status">
      <strong>{t("teams.dispatch.readbackConfirmed",{outcome:outcomeLabel??""})}</strong>
      <span>{t("teams.dispatch.readbackScope")}</span>
    </span> : <>
      <button ref={button} type="button" className="agent-teams-timeline-button" aria-disabled={status==="loading"}
        onClick={()=>void check()}>{t("teams.dispatch.readbackCheck")}</button>
      {status!=="idle"&&<span role="status">{status==="loading"?t("i18n.loading")
        :status==="unavailable"?t("teams.dispatch.readbackUnavailable"):t(reasonKeys[status])}</span>}
    </>}
  </span>;
}
