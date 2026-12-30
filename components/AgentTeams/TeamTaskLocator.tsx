"use client";

import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isImeComposing } from "@/lib/ime";
import { getTicketUrgency, type TicketUrgency } from "@/lib/agent-teams-task-layout";
import type { TeamWorkbenchSnapshot, WorkbenchTicket } from "@/lib/agent-teams-swimlane";

const PAGE_SIZE = 12;
interface LocatorRow {
  id: string;
  subject: string;
  owner: string | null;
  assignees: string[];
  urgency: TicketUrgency;
}
const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase();

/** Read-only projection from the exact displayed snapshot, never the whole
 * history or dispatch state. Duplicate ids cannot identify a task to inspect. */
export function projectTaskLocator(snapshot: Pick<TeamWorkbenchSnapshot, "tickets" | "members">) {
  const counts = new Map<string, number>();
  const memberNames = new Map<string, string | null>();
  for (const member of snapshot.members) memberNames.set(member.id, memberNames.has(member.id) ? null : member.name);
  for (const ticket of snapshot.tickets) counts.set(ticket.id, (counts.get(ticket.id) ?? 0) + 1);
  const byId = new Map<string, WorkbenchTicket>(snapshot.tickets.filter(ticket => ticket.id && counts.get(ticket.id) === 1).map(ticket => [ticket.id, ticket]));
  const rows: LocatorRow[] = Array.from(byId.values(), ticket => ({
    id: ticket.id,
    subject: ticket.subject,
    owner: ticket.ownerId ? memberNames.get(ticket.ownerId) ?? null : null,
    assignees: Array.from(new Set(ticket.assignments.map(assignment => assignment.assignee).filter(Boolean))),
    urgency: getTicketUrgency(ticket, byId),
  }));
  return { rows, unavailable: snapshot.tickets.length - rows.length };
}

/** Match only id/title/recorded names, not hidden payloads or task results. */
export function matchTaskLocator(rows: readonly LocatorRow[], input: string): LocatorRow[] {
  const query = normalize(input.trim()).replace(/^#/, "");
  const tokens = query.split(/\s+/).map(token=>token.replace(/^#/, "")).filter(Boolean);
  if (!tokens.length) return [];
  return rows.filter(row => tokens.every(token => [row.id, row.subject, row.owner ?? "", ...row.assignees].some(value => normalize(value).includes(token))))
    .sort((a,b) => Number(normalize(b.id) === query) - Number(normalize(a.id) === query));
}

/** Search aid above the unchanged dependency graph. Query state is scoped by
 * the parent to the exact team incarnation; results always use its current
 * displayed frame, historical or live. Opening a result is inspection only. */
export function TeamTaskLocator({snapshot, disabled, onSelectTask}: {
  snapshot: TeamWorkbenchSnapshot;
  disabled: boolean;
  onSelectTask: (id: string, opener: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  const [query,setQuery]=useState("");
  const [limit,setLimit]=useState(PAGE_SIZE);
  const inputRef=useRef<HTMLInputElement>(null);
  const listRef=useRef<HTMLDivElement>(null);
  const revealId=useRef<string | null>(null);
  const focusedResult=useRef<HTMLButtonElement | null>(null);
  const resultId=useId();
  const { rows, unavailable }=useMemo(()=>projectTaskLocator(snapshot),[snapshot]);
  const matches=useMemo(()=>matchTaskLocator(rows,query),[rows,query]);
  const trimmed=query.trim();
  const updateQuery=(value:string)=>{revealId.current=null;setLimit(PAGE_SIZE);setQuery(value);};
  const resultButtons=()=>Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-task-locator-result]:not(:disabled)")??[]);
  useLayoutEffect(()=>{
    const id=revealId.current;revealId.current=null;
    if(id) Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>("[data-task-locator-result]:not(:disabled)")??[]).find(button=>button.dataset.taskLocatorResult===id)?.focus();
  },[limit]);
  useLayoutEffect(()=>{
    const prior=focusedResult.current;
    if(!prior||prior.isConnected)return;
    focusedResult.current=null;
    // A live snapshot/filter update can remove the exact focused row.
    // Only repair lost document focus, never override a deliberate move
    // to another result, workspace section, or inspector.
    if(!disabled&&document.hasFocus()&&document.activeElement===document.body)
      inputRef.current?.focus({preventScroll:true});
  },[matches,limit,disabled]);
  if(!snapshot.tickets.length&&!trimmed) return null;

  const onSearchKey=(event:KeyboardEvent<HTMLInputElement>)=>{
    if(isImeComposing(event)) return;
    if(event.key==="Escape" && query){event.preventDefault();event.stopPropagation();updateQuery("");return;}
    if(event.key==="ArrowDown"||event.key==="Enter"){
      const first=resultButtons()[0];
      if(first){event.preventDefault();event.stopPropagation();first.focus();}
    }
  };
  const onResultKey=(event:KeyboardEvent<HTMLButtonElement>)=>{
    if(isImeComposing(event)||event.target!==event.currentTarget) return;
    if(event.key==="Escape"){event.preventDefault();event.stopPropagation();inputRef.current?.focus({preventScroll:true});return;}
    const buttons=resultButtons(), index=buttons.indexOf(event.currentTarget);
    let next:HTMLButtonElement|undefined;
    switch(event.key){
      case "ArrowDown":next=buttons[Math.min(index+1,buttons.length-1)];break;
      case "ArrowUp":if(index===0){event.preventDefault();event.stopPropagation();inputRef.current?.focus({preventScroll:true});return;}next=buttons[index-1];break;
      case "Home":next=buttons[0];break;
      case "End":next=buttons.at(-1);break;
      default:return;
    }
    if(next){event.preventDefault();event.stopPropagation();next.focus();}
  };

  return <div className="agent-teams-task-locator" data-testid="agent-teams-task-locator">
    <div className="agent-teams-task-locator-field">
      <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m12.6 12.6 4.1 4.1"/></svg>
      <input ref={inputRef} type="search" value={query} disabled={disabled}
        data-team-task-locator-input aria-label={t("teams.taskLocator.label")} aria-controls={trimmed?resultId:undefined}
        placeholder={t("teams.taskLocator.placeholder")} onChange={event=>updateQuery(event.target.value)} onKeyDown={onSearchKey}/>
      {query&&<button type="button" className="agent-teams-task-locator-clear" disabled={disabled} title={t("teams.taskLocator.clear")} aria-label={t("teams.taskLocator.clear")} onClick={()=>{inputRef.current?.focus({preventScroll:true});updateQuery("");}}><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button>}
    </div>
    {disabled?<p className="agent-teams-task-locator-note" role="status">{t("teams.taskLocator.unavailable")}</p>:<>
      {unavailable>0&&<p className="agent-teams-task-locator-note" role="status">{t("teams.taskLocator.ambiguous",{count:unavailable})}</p>}
      {trimmed&&<div id={resultId}>
        <p className="agent-teams-task-locator-note" role="status">{matches.length?t("teams.taskLocator.matches",{count:matches.length}):t("teams.taskLocator.empty")}</p>
        {matches.length>0&&<div ref={listRef} className="agent-teams-task-locator-results">
          {matches.slice(0,limit).map(row=><button key={row.id} type="button" className="agent-teams-task-locator-result" data-task-locator-result={row.id}
            onFocus={event=>{focusedResult.current=event.currentTarget;}} onBlur={event=>{
              if(focusedResult.current===event.currentTarget&&event.currentTarget.isConnected)focusedResult.current=null;
            }}
            onClick={event=>onSelectTask(row.id,event.currentTarget)} onKeyDown={onResultKey}>
            <span className="agent-teams-task-locator-result-head">
              <span className="agent-teams-task-locator-title">{row.subject||row.id}</span>
              <span className={`agent-teams-task-locator-urgency is-${row.urgency}`}>{t(row.urgency==="failed"?"teams.urgency.failed":`teams.stats.${row.urgency}`)}</span>
            </span>
            <span className="agent-teams-task-locator-meta">
              <span>#{row.id}</span>{row.owner&&<span>{t("teams.task.owner")}: {row.owner}</span>}{row.assignees.length>0&&<span>{t("teams.taskLocator.assignees")}: {row.assignees.join(", ")}</span>}
            </span>
          </button>)}
          {matches.length>limit&&<button type="button" className="agent-teams-timeline-button agent-teams-task-locator-more" onClick={event=>{
            if(event.detail===0||document.activeElement===event.currentTarget)revealId.current=matches[limit]?.id??null;
            setLimit(current=>current+PAGE_SIZE);
          }}>{t("teams.task.resultMore",{count:matches.length-limit})}</button>}
        </div>}
      </div>}
    </>}
  </div>;
}
