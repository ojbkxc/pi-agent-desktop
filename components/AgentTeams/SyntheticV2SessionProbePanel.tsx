"use client";

import { useEffect,useId,useRef,useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { currentNativeV2Environment,nativeV2EnvironmentAllowed,type SyntheticV2ProbeEnvironment } from "@/lib/team-contract/native-v2-capability";
import { nativeV2SessionScope,nativeV2SessionScopeSpent,preflightNativeV2Session,queryNativeV2SessionReceipt,selectNativeV2SessionResult,
  type NativeV2SessionOptions,type VerifiedNativeV2SessionCapability,type NativeV2SessionProbeResult } from "@/lib/team-contract/native-v2-session-client";

type Preflight=(options:NativeV2SessionOptions)=>Promise<VerifiedNativeV2SessionCapability|null>;
type Query=(capability:unknown,options:NativeV2SessionOptions)=>Promise<NativeV2SessionProbeResult>;
type Phase="idle"|"checking"|"finished"|"cancelled"|"unavailable"|"spent";
type Ready=Extract<NativeV2SessionProbeResult,{status:"ready"}>;
const STATE_LABEL={
  pending:"teams.syntheticReplay.pending",admitted:"teams.syntheticReplay.admitted",reported:"teams.syntheticReplay.reported",
  accepted:"teams.syntheticReplay.accepted",rejected:"teams.syntheticReplay.rejected",
} as const;

const EVENT_LABEL={
  admit_task:"teams.syntheticReplay.admitEvent",report_result:"teams.syntheticReplay.reportEvent",
  accept_result:"teams.syntheticReplay.acceptEvent",reject_result:"teams.syntheticReplay.rejectEvent",
} as const;
function NativeEventPages({result}:{result:Ready}){
  const {t}=useI18n(),id=useId();
  const [index,setIndex]=useState(0);
  // Pages came from actual bounded journal cursor reads before native
  // cleanup; navigation here only reveals already verified local evidence.
  // Never invoke IPC, regenerate fixture, or imply a live event stream.
  const pages=result.eventPages,current=Math.min(index,pages.length-1),page=pages[current];
  if(!page)return null;
  return <section className="v2-section" aria-label={t("teams.syntheticSession.eventPages")} data-testid="v2-session-event-page">
    <h3>{t("teams.syntheticSession.eventPages")}</h3>
    <p className="v2-notice">{t("teams.syntheticSession.eventPagesNote")}</p>
    <p className="v2-muted">{t("teams.syntheticReplay.revision")}: {page.snapshotRevision} · {t("teams.syntheticSession.eventsOnPage")}: <span data-testid="v2-session-event-count">{page.events.length}</span></p>
    <ol id={id} className="v2-list" start={page.afterRevision+1}>
      {page.events.map(event=><li className="v2-card" key={event.revision} data-event-revision={event.revision}>
        <div className="v2-card-title"><h4>{t(EVENT_LABEL[event.envelope.command.type])}</h4><span className="v2-pill"><code>#{event.revision}</code></span></div>
        <p className="v2-muted"><code>{event.envelope.command.taskId}</code></p>
        <p className="v2-muted">{t("teams.syntheticReplay.actor")}: <code>{event.envelope.actorId}</code></p>
        {"resultId" in event.envelope.command&&<p className="v2-muted">{t("teams.syntheticReplay.result")}: <code>{event.envelope.command.resultId}</code></p>}
      </li>)}
    </ol>
    <div className="v2-actions">
      <button type="button" className="agent-teams-timeline-button" aria-controls={id} data-testid="v2-session-event-previous"
        disabled={current===0} onClick={()=>setIndex(n=>Math.max(0,n-1))}>{t("teams.syntheticReplay.previous")}</button>
      <span role="status" className="v2-muted">{t("teams.syntheticReplay.page",{current:current+1,total:pages.length})}</span>
      <button type="button" className="agent-teams-timeline-button" aria-controls={id} data-testid="v2-session-event-next"
        disabled={!page.hasMore||current===pages.length-1} onClick={()=>setIndex(n=>Math.min(pages.length-1,n+1))}>{t("teams.syntheticReplay.next")}</button>
    </div>
    <details>
      <summary>{t("teams.syntheticSession.cursor")}</summary>
      <dl className="v2-definition">
        <div><dt>{t("teams.syntheticSession.cursorFrom")}</dt><dd><code>{page.afterRevision} · {page.afterHeadSha256}</code></dd></div>
        <div><dt>{t("teams.syntheticSession.cursorTo")}</dt><dd><code>{page.nextRevision} · {page.nextHeadSha256}</code></dd></div>
      </dl>
    </details>
  </section>;
}

function SessionEvidence({result}:{result:Ready}){
  const {t}=useI18n(),receipt=result.receipt;
  return <div className="synthetic-v2-evidence" data-testid="v2-session-receipt">
    <p className="v2-notice" data-testid="v2-session-receipt-source">{t("teams.syntheticSession.source")}</p>
    <dl className="v2-summary">
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.accepted")}</dt><dd data-testid="v2-session-accepted">{result.counts.accepted}/{receipt.plan.tasks.length}</dd></div>
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.pending")}</dt><dd data-testid="v2-session-pending">{result.counts.pending}</dd></div>
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.occupied")}</dt><dd data-testid="v2-session-occupied">{receipt.occupiedSlots}/{receipt.plan.maxConcurrentTasks}</dd></div>
      <div className="v2-metric"><dt>{t("teams.syntheticReplay.revision")}</dt><dd data-testid="v2-session-revision">{receipt.revision}</dd></div>
    </dl>
    <p className="v2-notice">{t("teams.syntheticReplay.occupiedNote")}</p>
    <section className="v2-section" aria-label={t("teams.syntheticReplay.tasks")} data-testid="v2-session-task-list">
      <h3>{t("teams.syntheticReplay.tasks")}</h3>
      <ol className="v2-list">
        {receipt.taskStates.map(task=><li className="v2-card" key={task.taskId} data-task-state={task.state.state}>
          <div className="v2-card-title"><code>{task.taskId}</code><span className="v2-pill" data-state={task.state.state}>{t(STATE_LABEL[task.state.state])}</span></div>
          <p className="v2-muted">{t("teams.syntheticReplay.owner")}: <code>{task.ownerId}</code></p>
          {"reviewerId" in task.state&&<p className="v2-muted">{t("teams.syntheticReplay.reviewer")}: <code>{task.state.reviewerId}</code></p>}
        </li>)}
      </ol>
    </section>
    <NativeEventPages key={result.requestId} result={result}/>
    <details className="v2-section">
      <summary>{t("teams.syntheticReplay.scope")}</summary>
      <dl className="v2-definition">
        {([["teams.syntheticReplay.fixture",receipt.scope.fixtureId],["teams.syntheticReplay.team",receipt.scope.teamId],
          ["teams.syntheticReplay.incarnation",receipt.scope.incarnationId],["teams.syntheticReplay.request",result.requestId],
          ["teams.syntheticReplay.genesis",receipt.scope.planSha256],["teams.syntheticReplay.head",receipt.headSha256]] as const)
          .map(([key,value])=><div key={key}><dt>{t(key)}</dt><dd><code>{value}</code></dd></div>)}
      </dl>
    </details>
  </div>;
}

/** Standalone test seam; the new reviewed-session capability is independent
 * of the older command-only probe. Mount performs a read-only preflight only. */
export function SyntheticV2SessionProbePanelWithContext({getEnvironment,preflight,query}:{
  getEnvironment:()=>SyntheticV2ProbeEnvironment;preflight:Preflight;query:Query;
}){
  const {t}=useI18n(),titleId=useId(),statusRef=useRef<HTMLParagraphElement>(null);
  const latest=useRef({getEnvironment,preflight,query});latest.current={getEnvironment,preflight,query};
  const [capability,setCapability]=useState<VerifiedNativeV2SessionCapability|null>(null);
  const [phase,setPhase]=useState<Phase>("idle");
  const [result,setResult]=useState<Ready|null>(null);
  const operation=useRef<AbortController|null>(null),generation=useRef(0);
  const allowedRoot=(()=>{
    try{const env=getEnvironment();return nativeV2EnvironmentAllowed(env)?env.href:null;}catch{return null;}
  })();
  const scopeOf=(candidate:unknown)=>{
    try{return nativeV2SessionScope(candidate,latest.current.getEnvironment());}catch{return null;}
  };
  useEffect(()=>{
    const epoch=++generation.current,check=new AbortController();
    setCapability(null);setResult(null);setPhase("idle");
    if(allowedRoot)void (async()=>{
      try{
        const cap=await latest.current.preflight({signal:check.signal});
        const scope=scopeOf(cap);
        if(!check.signal.aborted&&generation.current===epoch&&cap&&scope){
          setCapability(cap);setPhase(nativeV2SessionScopeSpent(scope)?"spent":"idle");
        }
      }catch{/* unsupported stays invisible */}
    })();
    return ()=>{
      // Invalidate the latest generation, including a click begun after mount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++generation.current;check.abort();operation.current?.abort();operation.current=null;
    };
  // The stable root, not a changing callback identity, controls a capability read.
  },[allowedRoot]);
  const scope=allowedRoot?scopeOf(capability):null;
  const cancel=()=>{
    if(!operation.current)return;
    ++generation.current;operation.current.abort();operation.current=null;
    setResult(null);setPhase("cancelled");statusRef.current?.focus({preventScroll:true});
  };
  const run=async()=>{
    if(!scope||!capability||scopeOf(capability)!==scope||phase!=="idle"||operation.current)return;
    if(nativeV2SessionScopeSpent(scope)){setPhase("spent");return;}
    const controller=new AbortController(),epoch=++generation.current;
    operation.current=controller;setResult(null);setPhase("checking");
    const current=()=>!controller.signal.aborted&&epoch===generation.current&&scopeOf(capability)===scope;
    const revoke=()=>{setCapability(null);setResult(null);setPhase("unavailable");};
    try{
      const before=await latest.current.preflight({signal:controller.signal});
      if(!current())return;
      if(scopeOf(before)!==scope){revoke();return;}
      const reply=await latest.current.query(before,{signal:controller.signal});
      if(!current())return;
      const after=await latest.current.preflight({signal:controller.signal});
      if(!current())return;
      if(scopeOf(after)!==scope){revoke();return;}
      const verified=selectNativeV2SessionResult(reply,scope);
      if(verified?.status==="ready"){setResult(verified);setPhase("finished");}
      else setPhase("unavailable");
    }catch{if(current())setPhase("unavailable");}
    finally{if(operation.current===controller)operation.current=null;}
  };
  if(!scope)return null;
  const statusKey=phase==="checking"?"teams.syntheticProbe.checking"
    : phase==="finished"?"teams.syntheticProbe.finished" : phase==="cancelled"?"teams.syntheticProbe.cancelled"
    : phase==="unavailable"?"teams.syntheticProbe.unavailable" : phase==="spent"?"teams.syntheticProbe.spent":"teams.syntheticProbe.idle";
  return <section className="synthetic-v2-probe" data-testid="synthetic-v2-session-probe-panel" aria-labelledby={titleId}>
    <header className="v2-probe-header"><h2 id={titleId}>{t("teams.syntheticSession.heading")}</h2>
      <span className="v2-probe-badge">{t("teams.syntheticReplay.synthetic")}</span></header>
    <p className="v2-probe-note">{t("teams.syntheticSession.explain")}</p>
    <div className="v2-probe-actions">
      <button type="button" className="agent-teams-timeline-button agent-teams-timeline-button--primary"
        data-testid="v2-session-run-probe" aria-disabled={phase!=="idle"||nativeV2SessionScopeSpent(scope)} onClick={event=>{
          if(phase!=="idle"||nativeV2SessionScopeSpent(scope))return;
          if(document.activeElement===event.currentTarget)statusRef.current?.focus({preventScroll:true});
          void run();
        }}>{t("teams.syntheticSession.run")}</button>
      {phase==="checking"&&<button type="button" className="agent-teams-timeline-button"
        data-testid="v2-session-cancel-probe" onClick={cancel}>{t("teams.syntheticProbe.cancel")}</button>}
    </div>
    <p ref={statusRef} className="v2-probe-status" data-testid="v2-session-probe-status" data-phase={phase} tabIndex={-1}
      role={phase==="unavailable"?"alert":"status"}>{t(statusKey)}</p>
    {result&&phase==="finished"&&<SessionEvidence result={result}/>}
  </section>;
}

export function SyntheticV2SessionProbePanel(){
  const [,refresh]=useState(0);
  useEffect(()=>{
    const change=()=>refresh(n=>n+1);
    window.addEventListener("popstate",change);window.addEventListener("hashchange",change);window.addEventListener("pagehide",change);
    return()=>{window.removeEventListener("popstate",change);window.removeEventListener("hashchange",change);window.removeEventListener("pagehide",change);};
  },[]);
  return <SyntheticV2SessionProbePanelWithContext getEnvironment={currentNativeV2Environment}
    preflight={preflightNativeV2Session} query={queryNativeV2SessionReceipt}/>;
}
