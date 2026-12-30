"use client";

import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { useModalDismiss } from "@/hooks/useModalDismiss";
import { isImeComposing } from "@/lib/ime";
import { CONVERSATION_OUTLINE_PAGE_SIZE, conversationOutlinePage, filterConversationOutline } from "@/lib/conversation-navigation";
import type { ConversationTurnLocation } from "./ConversationNavigator";

interface Props {
  turns: ConversationTurnLocation[];
  activeIndex: number;
  hasEarlier: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  returnFocusTarget: (opener: HTMLElement | null) => HTMLElement | null;
  onSelect: (index: number) => void;
}

/** One compact entry only where the existing wide rail has no safe gutter. */
export function ConversationOutline({ turns, activeIndex, hasEarlier, triggerRef, returnFocusTarget, onSelect }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" ref={triggerRef} className="conversation-outline-trigger"
      aria-label={t("chat.conversationOutline")} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => setOpen(true)}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true"><path d="M9 6h12M9 12h12M9 18h12M3 6h1M3 12h1M3 18h1"/></svg>
      <span>{t("chat.conversationOutline")}</span><small>{turns.length}</small>
    </button>
    {open && <OutlineDialog turns={turns} activeIndex={activeIndex} hasEarlier={hasEarlier} returnFocusTarget={returnFocusTarget}
      onClose={() => setOpen(false)}
      onSelect={index => { setOpen(false); onSelect(index); }} />}
  </>;
}

function OutlineDialog({ turns, activeIndex, hasEarlier, returnFocusTarget, onClose, onSelect }:
  Omit<Props, "triggerRef"> & {onClose:()=>void}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const [pageIndex, setPageIndex] = useState(() => Math.floor(Math.max(0,activeIndex) / CONVERSATION_OUTLINE_PAGE_SIZE));
  const filtered = useMemo(() => filterConversationOutline(turns, filter), [turns, filter]);
  const { page,lastPage,rows } = conversationOutlinePage(filtered, pageIndex);
  const listRef = useRef<HTMLDivElement>(null);
  const previousRef = useRef<HTMLButtonElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const [navigation, setNavigation] = useState(0);
  const pagerFocus = useRef<"previous" | "next" | null>(null);
  const requestReset = () => setNavigation(value => value + 1);
  // Keep reading position during ordinary history/streaming updates. A user
  // explicitly selecting another page or query must instead see its first row.
  useLayoutEffect(() => {
    if (!navigation) return;
    listRef.current?.scrollTo({ top: 0, behavior: "instant" });
    const direction = pagerFocus.current;
    pagerFocus.current = null;
    if (!direction) return;
    const origin = direction === "previous" ? previousRef.current : nextRef.current;
    const alternate = direction === "previous" ? nextRef.current : previousRef.current;
    if (origin?.disabled && alternate && !alternate.disabled &&
      (document.activeElement === origin || document.activeElement === document.body)) {
      alternate.focus({ preventScroll: true });
    }
  }, [navigation]);
  const panelRef = useModalDismiss<HTMLDivElement>(onClose, true, { returnFocusTarget });

  return createPortal(
    <div className="project-picker-modal-overlay conversation-outline-overlay" role="presentation" onClick={onClose}>
      <div className="project-picker-modal-shell conversation-outline-dialog" ref={panelRef} role="dialog"
        aria-modal="true" aria-label={t("chat.conversationOutline")} tabIndex={-1}
        onClick={event => event.stopPropagation()}>
        <div className="conversation-outline-heading">
          <h2>{t("chat.conversationOutline")}</h2>
          <button type="button" className="conversation-outline-close" aria-label={t("i18n.close")} onClick={onClose}>×</button>
        </div>
        <p className="conversation-outline-note">{t(hasEarlier ? "chat.conversationOutlinePartial" : "chat.conversationOutlineLoaded", { count: turns.length })}</p>
        <input type="search" data-autofocus value={filter} className="conversation-outline-search"
          aria-label={t("chat.conversationOutlineFilter")} placeholder={t("chat.conversationOutlineFilter")}
          onChange={event => { setFilter(event.currentTarget.value); setPageIndex(0); requestReset(); }}
          onKeyDown={event => {
            if (event.key === "Escape" && filter && !isImeComposing(event)) {
              event.preventDefault();event.stopPropagation();setFilter("");setPageIndex(Math.floor(activeIndex / CONVERSATION_OUTLINE_PAGE_SIZE));requestReset();
            }
          }} />
        <div ref={listRef} className="conversation-outline-list" aria-label={t("chat.conversationOutline")}>
          {rows.map(turn => (
            <button type="button" key={turn.index} className="conversation-outline-row"
              aria-current={turn.index === activeIndex ? "true" : undefined}
              onClick={() => onSelect(turn.index)}
              data-outline-turn={turn.index}>
              <span className="conversation-outline-number">{turn.index+1}</span>
              <span className="conversation-outline-row-text"><strong>{turn.question}</strong>
                {turn.answer && <small>{turn.answer.slice(0,220)}</small>}
              </span>
            </button>
          ))}
          {rows.length===0 && <p role="status">{t("chat.conversationOutlineEmpty")}</p>}
        </div>
        <div className="conversation-outline-pagination">
          <button ref={previousRef} type="button" disabled={page===0} onClick={event=>{
            pagerFocus.current = event.detail === 0 || document.activeElement === event.currentTarget ? "previous" : null;
            setPageIndex(page-1);requestReset();
          }}>{t("chat.conversationOutlinePrevious")}</button>
          <span role="status">{t("chat.conversationOutlinePage", { current: page+1, total: lastPage+1 })}</span>
          <button ref={nextRef} type="button" disabled={page===lastPage} onClick={event=>{
            pagerFocus.current = event.detail === 0 || document.activeElement === event.currentTarget ? "next" : null;
            setPageIndex(page+1);requestReset();
          }}>{t("chat.conversationOutlineNext")}</button>
        </div>
      </div>
    </div>,document.body);
}
