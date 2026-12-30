"use client";

import {useCallback,useLayoutEffect,useMemo,useRef,useState} from "react";
import {useI18n} from "@/hooks/useI18n";
import type {WorkbenchTicket} from "@/lib/agent-teams-swimlane";
import {taskAssignmentHistory,type TaskAssignmentHistoryRow} from "./task-assignment-history";

export type TaskObservationMode="current"|"historical"|"last-known";
const PAGE=8,PREVIEW=280;

function AssignmentHistoryEntry({row}:{row:TaskAssignmentHistoryRow}){
  const {t,locale}=useI18n();
  const [expanded,setExpanded]=useState(false);
  const rowRef=useRef<HTMLLIElement>(null);
  const disclosureRef=useRef<HTMLButtonElement|null>(null);
  const restoreFocus=useRef(false);
  const disclosure=useCallback((node:HTMLButtonElement|null)=>{
    if(!node&&disclosureRef.current&&document.activeElement===disclosureRef.current)restoreFocus.current=true;
    disclosureRef.current=node;
  },[]);
  const statusLabel=row.status==="pending"?t("teams.task.resultPending")
    :row.status==="running"?t("teams.task.resultRunning"):t("teams.task.resultEnded");
  const originLabel=row.origin==="runtime"?t("teams.task.resultRuntime")
    :row.origin==="plan"?t("teams.task.resultPlan"):t("teams.task.resultLegacy");
  const outcomeLabel=row.outcome==="completed"?t("teams.task.resultCompleted")
    :row.outcome==="failed"?t("teams.task.resultFailed")
    :row.outcome==="cancelled"?t("teams.task.resultCancelled"):t("teams.task.resultUnknown");
  const result=row.result;
  const long=!!result && result.length>PREVIEW;
  useLayoutEffect(()=>{
    if(!restoreFocus.current)return;
    restoreFocus.current=false;
    if(document.activeElement===document.body||!document.activeElement?.isConnected)rowRef.current?.focus({preventScroll:true});
  },[long]);
  return <li ref={rowRef} tabIndex={-1} className="agent-teams-assignment-history-row" data-testid="task-assignment-history-row" data-assignment-id={row.id} data-origin={row.origin}>
    <div className="agent-teams-assignment-history-head">
      <strong>{t("teams.task.resultAssignee",{name:row.assignee})}</strong>
      <span className="agent-teams-assignment-history-state" data-assignment-status={row.status}>{statusLabel}</span>
    </div>
    <code>{row.id}</code>
    <span>{originLabel}</span>
    {row.origin==="runtime" ? <>
      <span className="agent-teams-assignment-history-outcome" data-assignment-outcome={row.outcome??"unknown"}>{t("teams.task.resultOutcome",{outcome:outcomeLabel})}</span>
      {row.activityAt&&<time dateTime={row.activityAt}>{t("teams.task.resultUpdated",{time:new Date(row.activityAt).toLocaleString(locale)})}</time>}
      {row.inconsistent&&<p role="status" className="agent-teams-assignment-history-warning">{t("teams.task.resultInconsistent")}</p>}
      {result!==null ? <div>
        <p className="agent-teams-assignment-history-text" data-testid="task-assignment-result-text">{long&&!expanded?result.slice(0,PREVIEW)+"…":result}</p>
        {long&&<button ref={disclosure} type="button" className="agent-teams-timeline-button" aria-expanded={expanded}
          onClick={()=>setExpanded(value=>!value)}>{t(expanded?"teams.task.resultCollapse":"teams.task.resultExpand")}</button>}
      </div> : <span>{t("teams.task.resultEmpty")}</span>}
    </> : <span>{t("teams.task.resultNotRuntime")}</span>}
  </li>;
}

/** Read only from the current/pinned workbench snapshot. No live fetch,
 * review mutation, action controls or current member/session inference. */
export function TaskAssignmentHistory({ticket,mode}:{ticket:WorkbenchTicket;mode:TaskObservationMode}){
  const {t}=useI18n();
  const {rows,invalid}=useMemo(()=>taskAssignmentHistory(ticket),[ticket]);
  const [visible,setVisible]=useState(PAGE);
  const sectionRef=useRef<HTMLElement>(null);
  const moreRef=useRef<HTMLButtonElement|null>(null);
  const restoreMore=useRef(false);
  const revealTarget=useRef<{id:string;from:number;opener:HTMLButtonElement}|null>(null);
  const more=useCallback((node:HTMLButtonElement|null)=>{
    if(!node&&moreRef.current&&document.activeElement===moreRef.current)restoreMore.current=true;
    moreRef.current=node;
  },[]);
  const hasMore=visible<rows.length;
  useLayoutEffect(()=>{
    const requested=revealTarget.current;
    revealTarget.current=null;
    const removedFocusedMore=restoreMore.current;
    restoreMore.current=false;
    const active=document.activeElement;
    const lostFocus=active===document.body||!active?.isConnected;
    if(requested&&(active===requested.opener||(removedFocusedMore&&lostFocus))){
      // A user who explicitly loaded more should enter the new rows,
      // rather than Tab past them. Keep the exact intended row; a live
      // update that changes the page cannot select some unrelated row.
      const index=rows.findIndex(row=>row.id===requested.id);
      if(index>=requested.from&&index<visible){
        const row=Array.from(sectionRef.current?.querySelectorAll<HTMLLIElement>("[data-assignment-id]")??[])
          .find(element=>element.dataset.assignmentId===requested.id);
        if(row){row.focus();return;}
      }
    }
    if(removedFocusedMore&&lostFocus)sectionRef.current?.focus({preventScroll:true});
  },[hasMore,visible,rows]);
  return <section ref={sectionRef} className="agent-teams-assignment-history" data-testid="task-assignment-history"
    data-observation={mode} aria-label={t("teams.task.resultHistory")} tabIndex={-1}>
    <h4>{t("teams.task.resultHistory")}</h4>
    <p className="agent-teams-assignment-history-context">{t(mode==="historical"?"teams.task.resultHistorical"
      :mode==="last-known"?"teams.task.resultLastKnown":"teams.task.resultCurrent")}</p>
    <p>{t("teams.task.resultBoundary")}</p>
    {invalid>0&&<p role="status" className="agent-teams-assignment-history-warning">{t("teams.task.resultInvalid",{count:invalid})}</p>}
    {rows.length>0 ? <>
      <ul>{rows.slice(0,visible).map(row=><AssignmentHistoryEntry key={row.id} row={row}/>)}</ul>
      {hasMore&&<button ref={more} type="button" className="agent-teams-timeline-button"
        onClick={event=>{
          const first=rows[visible];
          if(first&&document.activeElement===event.currentTarget)
            revealTarget.current={id:first.id,from:visible,opener:event.currentTarget};
          setVisible(n=>n+PAGE);
        }}>{t("teams.task.resultMore",{count:rows.length-visible})}</button>}
    </> : <p>{t("teams.task.resultNoAssignments")}</p>}
  </section>;
}
