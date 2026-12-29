"use client";
import {useEffect,useId,useMemo,useRef,useState} from "react";
import {useI18n} from "@/hooks/useI18n";
import {useModalDismiss} from "@/hooks/useModalDismiss";
import type {AgentMessage,ToolResultMessage} from "@/lib/types";
import {independentRustPreviewAllowed,requestRustHistoryPage,RustPreviewError,type RustPreviewErrorCode,type RustPreviewPage,type RustPreviewScope} from "@/lib/rust-history-preview";
import {MessageView} from "./MessageView";

const CACHE_PAGES=3,CACHE_BYTES=24*1024*1024;
const ERROR_LABEL={
  disabled:"chat.rustHistory.disabled",stale:"chat.rustHistory.stale",unsupported:"chat.rustHistory.unsupported",
  artifact:"chat.rustHistory.artifact",too_large:"chat.rustHistory.tooLarge",unavailable:"chat.rustHistory.unavailable",
  invalid:"chat.rustHistory.invalid",cancelled:"chat.rustHistory.cancelled",
} as const;

function SnapshotPage({page}:{page:RustPreviewPage}){
  const {t}=useI18n();
  // Same message renderer as the normal conversation, but no edit/fork,
  // model switch, tool action, composer or navigation callbacks. Pair tool
  // results only within this frozen page; orphaned results stay standalone.
  const {results,calls}=useMemo(()=>{
    const results=new Map<string,ToolResultMessage>(),calls=new Set<string>();
    for(const message of page.context.messages){
      if(message.role==="toolResult"&&message.toolCallId)results.set(message.toolCallId,message);
      if(message.role==="assistant"&&Array.isArray(message.content)){
        for(const block of message.content)if(block.type==="toolCall")calls.add(block.toolCallId);
      }
    }
    return {results,calls};
  },[page]);
  return <section data-testid="rust-history-page" aria-label={t("chat.rustHistory.page")} style={{minWidth:0}}>
    <p className="v2-muted" data-testid="rust-history-count">{t("chat.rustHistory.entries",{count:page.context.entryIds.length})}</p>
    {page.context.messages.length===0?<p className="v2-notice">{t("chat.rustHistory.empty")}</p>:
      page.context.messages.map((message:AgentMessage,index)=><div key={page.context.entryIds[index]} data-entry-id={page.context.entryIds[index]} style={{minWidth:0}}>
        <MessageView message={message} entryId={page.context.entryIds[index]} toolResults={results} knownToolCallIds={calls} />
      </div>)}
  </section>;
}

function ScopedPreview({sessionId,leafId}:RustPreviewScope){
  const {t}=useI18n(),titleId=useId(),bodyRef=useRef<HTMLDivElement>(null),opener=useRef<HTMLButtonElement>(null),closeRef=useRef<HTMLButtonElement>(null);
  const [open,setOpen]=useState(false),[pages,setPages]=useState<RustPreviewPage[]>([]),[index,setIndex]=useState(0);
  const [loading,setLoading]=useState(false),[failure,setFailure]=useState<RustPreviewErrorCode|null>(null);
  const operation=useRef<AbortController|null>(null),generation=useRef(0),seenIds=useRef(new Set<string>()),seenCursors=useRef(new Set<string>());
  const invalidate=()=>{++generation.current;operation.current?.abort();operation.current=null;};
  const clear=()=>{invalidate();seenIds.current.clear();seenCursors.current.clear();setPages([]);setIndex(0);setFailure(null);setLoading(false);};
  const close=()=>{clear();setOpen(false);};
  const dialogRef=useModalDismiss<HTMLDialogElement>(close,open);
  useEffect(()=>{
    const abort=()=>{++generation.current;operation.current?.abort();operation.current=null;};
    window.addEventListener("pagehide",abort);
    return ()=>{window.removeEventListener("pagehide",abort);abort();};
  },[]);
  useEffect(()=>{
    if(!open)return;
    const dialog=dialogRef.current,trigger=opener.current;if(!dialog)return;
    if(!dialog.open)dialog.showModal();
    closeRef.current?.focus({preventScroll:true});
    return()=>{if(dialog.open)dialog.close();if(trigger?.isConnected&&(document.activeElement===document.body||dialog.contains(document.activeElement)))trigger.focus({preventScroll:true});};
  },[open,dialogRef]);
  useEffect(()=>{if(bodyRef.current)bodyRef.current.scrollTop=0;},[index,pages]);
  async function read(before:string|null,snapshot:string|null){
    if(operation.current||!independentRustPreviewAllowed())return;
    const controller=new AbortController(),epoch=++generation.current;
    operation.current=controller;setLoading(true);setFailure(null);
    const current=()=>epoch===generation.current&&!controller.signal.aborted&&independentRustPreviewAllowed();
    try{
      const page=await requestRustHistoryPage({sessionId,leafId},before,snapshot,controller.signal);
      if(!current())return;
      const cursor=page.context.oldestEntryId;
      if(before!==null&&(cursor!==null&&seenCursors.current.has(cursor)||page.context.entryIds.some(id=>seenIds.current.has(id))))throw new RustPreviewError("invalid");
      for(const id of page.context.entryIds)seenIds.current.add(id);
      if(cursor!==null)seenCursors.current.add(cursor);
      // Keep a bounded sliding cache, not an unbounded second transcript.
      // Each next request goes to the server from the latest verified cursor
      // only; newer/previously loaded pages are offline frozen evidence.
      if(before===null){setPages([page]);setIndex(0);}
      else{
        const next=[...pages,page];
        while(next.length>CACHE_PAGES||next.length>1&&next.reduce((sum,p)=>sum+p.bytes,0)>CACHE_BYTES)next.shift();
        setPages(next);setIndex(next.length-1);
      }
    }catch(error){if(current())setFailure(error instanceof RustPreviewError?error.code:"unavailable");}
    finally{if(current()&&operation.current===controller){operation.current=null;setLoading(false);}}
  }
  const page=pages[index];
  const openPreview=()=>{if(!independentRustPreviewAllowed()||open||operation.current)return;clear();setOpen(true);void read(null,null);};
  const restart=()=>{if(operation.current)return;clear();void read(null,null);};
  const older=()=>{
    if(loading||failure||operation.current||!page)return;
    if(index<pages.length-1){setIndex(index+1);return;}
    if(page.context.hasMore&&page.context.oldestEntryId)void read(page.context.oldestEntryId,page.snapshot);
  };
  return <>
    <button type="button" ref={opener} className="agent-teams-timeline-button synthetic-v2-developer-entry" data-testid="rust-history-open"
      aria-haspopup="dialog" aria-expanded={open} onClick={openPreview}>{t("chat.rustHistory.open")}</button>
    {open&&<dialog ref={dialogRef} className="synthetic-v2-developer-dialog" aria-labelledby={titleId} data-testid="rust-history-dialog"
      onCancel={event=>{event.preventDefault();close();}}>
      <header className="synthetic-v2-developer-header">
        <h2 id={titleId}>{t("chat.rustHistory.heading")}</h2>
        <button type="button" ref={closeRef} className="agent-teams-timeline-button" data-autofocus data-testid="rust-history-close" onClick={close}>{t("teams.task.close")}</button>
      </header>
      <div className="synthetic-v2-developer-content" ref={bodyRef} aria-busy={loading}>
        <p className="v2-notice">{t("chat.rustHistory.explain")}</p>
        <div className="v2-actions" role="group" aria-label={t("chat.rustHistory.navigation")}>
          <button type="button" className="agent-teams-timeline-button" data-testid="rust-history-newer" disabled={loading||!!failure||index===0} onClick={()=>setIndex(n=>Math.max(0,n-1))}>{t("chat.rustHistory.newer")}</button>
          <button type="button" className="agent-teams-timeline-button" data-testid="rust-history-older" disabled={loading||!!failure||!page||index===pages.length-1&&!page.context.hasMore} onClick={older}>{t("chat.rustHistory.older")}</button>
          <button type="button" className="agent-teams-timeline-button" data-testid="rust-history-reload" disabled={loading||!!operation.current} onClick={restart}>{t("chat.rustHistory.reload")}</button>
        </div>
        {loading&&<p role="status" className="v2-notice" data-testid="rust-history-loading">{t("chat.rustHistory.loading")}</p>}
        {failure&&<p role="alert" className="v2-unavailable" data-testid="rust-history-error" data-error={failure}>{t(ERROR_LABEL[failure])}</p>}
        {page&&<><p className="v2-muted" data-testid="rust-history-source">{t(failure?"chat.rustHistory.prior":"chat.rustHistory.verified")}</p>
          <SnapshotPage page={page}/>
        </>}
      </div>
    </dialog>}
  </>;
}

/** This is an explicit developer-only read disclosure beside an existing
 * persisted conversation, not a replacement for its normal chat history. */
export function IndependentRustHistoryPreview({sessionId,leafId}:{sessionId:string|null;leafId:string|null}){
  const [eligible,setEligible]=useState(false);
  useEffect(()=>{
    const check=()=>setEligible(independentRustPreviewAllowed());
    const hide=()=>setEligible(false);
    check();window.addEventListener("pagehide",hide);window.addEventListener("pageshow",check);window.addEventListener("popstate",check);
    return()=>{window.removeEventListener("pagehide",hide);window.removeEventListener("pageshow",check);window.removeEventListener("popstate",check);};
  },[]);
  return eligible&&sessionId&&leafId?<ScopedPreview key={JSON.stringify([sessionId,leafId])} sessionId={sessionId} leafId={leafId}/>:null;
}
