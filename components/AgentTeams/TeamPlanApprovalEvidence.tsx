"use client";

import {useEffect,useLayoutEffect,useRef,useState} from "react";
import {useI18n} from "@/hooks/useI18n";
import {decodePlanApprovalObservation,decodePlanLifecycleFrame,type PlanApprovalObservation,type PlanLifecycleFrame,type PlanDeliveryObservation} from "@/lib/team-contract/plan-approval-observation";
import type {TeamWorkbenchSnapshot} from "@/lib/agent-teams-swimlane";

type Mode="current"|"historical"|"last-known";
type Result={kind:"loading"|"unavailable"}|{kind:"ready";data:PlanApprovalObservation;frameBound:boolean};
const deliveryKeys:Record<PlanDeliveryObservation,string>={
  pending:"teams.planEvidence.pending",delivered:"teams.planEvidence.delivered",unknown:"teams.planEvidence.unknown",
  "not-delivered":"teams.planEvidence.notDelivered",missing:"teams.planEvidence.missing",unreadable:"teams.planEvidence.unreadable",
  "unverified-lead":"teams.planEvidence.unverifiedLead","other-request":"teams.planEvidence.otherRequest",
};

function LifecycleSummary({frame}:{frame:PlanLifecycleFrame}){
  const {t,locale}=useI18n();
  const launch=frame.launch==="pending"?t("teams.planEvidence.launchPending"):frame.launch==="running"?t("teams.planEvidence.launchRunning")
    :frame.launch==="failed"?t("teams.planEvidence.launchFailed"):t("teams.planEvidence.launchMissing");
  return <dl className="agent-teams-plan-evidence-grid">
    <dt>{t("teams.planEvidence.planState")}</dt><dd>{t(`teams.plan.state.${frame.state}`)}</dd>
    <dt>{t("teams.planEvidence.revision")}</dt><dd><code>{frame.planId}</code> · {frame.revision}</dd>
    <dt>{t("teams.planEvidence.roster")}</dt><dd>{t("teams.planEvidence.counts",{members:frame.memberCount,tasks:frame.taskCount})}</dd>
    <dt>{t("teams.planEvidence.approvalCommit")}</dt>
    <dd>{frame.approved?t("teams.planEvidence.committed",{revision:frame.approved.revision,time:new Date(frame.approved.at).toLocaleString(locale)})
      :t("teams.planEvidence.noCommit")}</dd>
    <dt>{t("teams.planEvidence.launch")}</dt><dd>{launch}</dd>
  </dl>;
}

/** Current explicit readback is kept separate from a captured historical frame.
 * Navigation opens the already-existing lead conversation, never approves,
 * launches or retries a plan itself. */
export function TeamPlanApprovalEvidence({snapshot,mode,sourceSessionId,onRequestClose,onOpenSession}:{
  snapshot:TeamWorkbenchSnapshot;mode:Mode;sourceSessionId?:string|null;onRequestClose?:()=>void;onOpenSession?:(sessionId:string)=>void;
}){
  const {t}=useI18n();
  const {id:teamId,incarnationId,leadSessionId:recordedLeadSessionId}=snapshot.team;
  const frame=decodePlanLifecycleFrame(snapshot.planLifecycle,incarnationId);
  const available=mode==="current"&&!!incarnationId&&incarnationId!==teamId;
  const [open,setOpen]=useState(false),[request,setRequest]=useState(0),[stale,setStale]=useState(false);
  const [result,setResult]=useState<Result>({kind:"loading"});
  const [navigationBusy,setNavigationBusy]=useState(false);
  const navigation=useRef<AbortController|null>(null);
  const refreshInFlight=useRef(false);
  const frameRef=useRef(frame);
  useEffect(()=>{frameRef.current=frame;},[frame]);
  useEffect(()=>()=>{navigation.current?.abort();},[open,available,teamId,incarnationId,recordedLeadSessionId,request]);
  useEffect(()=>{
    if(!open||!available)return;
    refreshInFlight.current=true;
    const frameAtAdmission=frameRef.current;
    let active=true;
    const controller=new AbortController();
    const timeout=window.setTimeout(()=>controller.abort(),10_000);
    let expiry:number|undefined;
    void (async()=>{
      try{
        const query=new URLSearchParams({incarnationId,recordedLeadSessionId:recordedLeadSessionId??""});
        const response=await fetch(`/api/teams/${encodeURIComponent(teamId)}/plan/evidence?${query}`,{method:"GET",cache:"no-store",signal:controller.signal});
        if(!response.ok)throw Error("Unavailable");
        const data=decodePlanApprovalObservation(await response.json(),{teamId,incarnationId,recordedLeadSessionId});
        if(!data||controller.signal.aborted)throw Error("Invalid plan observation");
        if(!active)return;
        setResult({kind:"ready",data,frameBound:!!(frameAtAdmission||frameRef.current)});
        expiry=window.setTimeout(()=>setStale(true),30_000);
      }catch{if(active)setResult({kind:"unavailable"});}
      finally{if(active)refreshInFlight.current=false;window.clearTimeout(timeout);}
    })();
    return ()=>{active=false;refreshInFlight.current=false;controller.abort();window.clearTimeout(timeout);window.clearTimeout(expiry);};
  },[open,available,teamId,incarnationId,recordedLeadSessionId,request]);
  const refreshDisabled=result.kind==="loading"||navigationBusy;
  const refresh=()=>{
    // Keep the read-only refresh control focused during a request, but
    // synchronously refuse repeated activation before React can re-render.
    if(!open||!available||refreshDisabled||refreshInFlight.current||navigation.current)return;
    refreshInFlight.current=true;
    setResult({kind:"loading"});setStale(false);setRequest(n=>n+1);
  };
  // A previously captured current plan can disappear in a later workbench
  // snapshot without a team identity change. Invalidate that readback rather
  // than letting an absent frame make the old observation "fresh" again.
  // An explicit GET in an initially frame-less scope is still independent
  // evidence, until a captured frame appears and subsequently disappears.
  useLayoutEffect(()=>{
    if(result.kind!=="ready"||!available)return;
    if(result.frameBound&&!frame){
      setResult(current=>current===result?{kind:"unavailable"}:current);
    }else if(!result.frameBound&&frame){
      setResult(current=>current===result?{...result,frameBound:true}:current);
    }
  },[result,available,frame]);
  const observed=available&&result.kind==="ready"&&!stale&&(!result.frameBound||frame)?result.data:null;
  // Do not silently combine an explicit GET response with a different current
  // frame. The next workbench refresh may show that exact revision.
  const mismatch=!!(observed&&frame&&(observed.planId!==frame.planId||observed.revision!==frame.revision));
  const fresh=observed&&!mismatch?observed:null;
  const lifecycle=fresh??frame;
  const lead=fresh?.leadSessionId;
  const canOpen=!!(lead&&(onOpenSession||(sourceSessionId===lead&&onRequestClose)));
  async function openVerifiedLead(){
    if(!fresh||!lead||navigation.current)return;
    const controller=new AbortController();
    navigation.current=controller;setNavigationBusy(true);
    const timeout=window.setTimeout(()=>{controller.abort();setResult({kind:"unavailable"});},10_000);
    try{
      const query=new URLSearchParams({incarnationId,recordedLeadSessionId:recordedLeadSessionId??""});
      const response=await fetch(`/api/teams/${encodeURIComponent(teamId)}/plan/evidence?${query}`,{method:"GET",cache:"no-store",signal:controller.signal});
      if(!response.ok)throw Error("Unavailable");
      const current=decodePlanApprovalObservation(await response.json(),{teamId,incarnationId,recordedLeadSessionId});
      const latestFrame=frameRef.current;
      if(!current||current.planId!==fresh.planId||current.revision!==fresh.revision||current.leadSessionId!==lead
        ||(latestFrame&&(latestFrame.planId!==current.planId||latestFrame.revision!==current.revision)))throw Error("Scope changed");
      if(controller.signal.aborted)return;
      if(sourceSessionId===lead&&onRequestClose)onRequestClose();else onOpenSession?.(lead);
    }catch{if(!controller.signal.aborted)setResult({kind:"unavailable"});}
    finally{
      window.clearTimeout(timeout);
      if(navigation.current===controller){navigation.current=null;setNavigationBusy(false);}
    }
  }
  return <details className="agent-teams-plan-evidence" data-testid="team-plan-approval-evidence" data-observation={mode} open={open}
    onToggle={event=>{const next=event.currentTarget.open;if(next!==open){setOpen(next);setResult({kind:"loading"});setStale(false);}}}>
    <summary>{t("teams.planEvidence.title")}{frame&&<span className="agent-teams-plan-evidence-state">{t(`teams.plan.state.${frame.state}`)}</span>}</summary>
    {open&&<div className="agent-teams-plan-evidence-body">
      <p>{t(mode==="historical"?"teams.planEvidence.historical":mode==="last-known"?"teams.planEvidence.lastKnown":"teams.planEvidence.current")}</p>
      {available&&<div className="agent-teams-plan-evidence-actions">
        <button type="button" className="agent-teams-timeline-button" aria-disabled={refreshDisabled} onClick={refresh}>{t("teams.planEvidence.refresh")}</button>
        <span role="status">{result.kind==="loading"?t("i18n.loading")
          :result.kind==="unavailable"?t("teams.planEvidence.unavailable")
          :stale?t("teams.planEvidence.stale"):mismatch?t("teams.planEvidence.changed"):t("teams.planEvidence.observed")}</span>
      </div>}
      {lifecycle?<LifecycleSummary frame={lifecycle}/>:<p role="status">{t("teams.planEvidence.noFrame")}</p>}
      {fresh?<div className="agent-teams-plan-evidence-delivery" data-testid="plan-delivery-observation">
        <strong>{t("teams.planEvidence.deliveryRevision",{revision:fresh.delivery.reviewRevision})}</strong>
        <span data-delivery-state={fresh.delivery.state}>{t(deliveryKeys[fresh.delivery.state])}</span>
        {lead&&canOpen&&<button type="button" className="agent-teams-timeline-button"
          disabled={navigationBusy} onClick={()=>void openVerifiedLead()}>{t("teams.planEvidence.openLead")}</button>}
      </div>:<p>{t("teams.planEvidence.deliveryNotCaptured")}</p>}
      <p>{t("teams.planEvidence.boundary")}</p>
    </div>}
  </details>;
}
