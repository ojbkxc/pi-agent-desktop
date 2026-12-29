"use client";

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { conversationRailHeight,conversationRailMarks,conversationRailIndex,conversationRailKeyboardIndex } from "../lib/conversation-navigation";
import { useI18n } from "../hooks/useI18n";
import { createPortal } from "react-dom";
import { ConversationOutline } from "./ConversationOutline";

export interface ConversationTurnLocation {
  index: number;
  /** Exact persisted anchor if available; never used as visible text. */
  entryId?: string;
  question: string;
  answer: string | null;
}

interface Props {
  turns: ConversationTurnLocation[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  enabled?: boolean;
  outlineSlotRef?: RefObject<HTMLDivElement | null>;
  hasEarlier?: boolean;
  onSelect: (index: number) => void;
}

function nearestTurnIndex(event: ReactPointerEvent<HTMLDivElement>, count: number): number {
  const rect = event.currentTarget.getBoundingClientRect();
  return conversationRailIndex(event.clientY-rect.top,rect.height,count);
}

export function ConversationNavigator({ turns, scrollContainerRef, contentRef, enabled = true, outlineSlotRef, hasEarlier = false, onSelect }: Props) {
  const { t } = useI18n();
  const [activeIndex, setActiveIndex] = useState(0);
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [isHovering, setIsHovering] = useState(false);
  const [railHeight, setRailHeight] = useState(0);
  const draggingRef = useRef(false);
  const [layoutReady, setLayoutReady] = useState(false);
  const railRef = useRef<HTMLDivElement>(null);
  const railFocusIntent = useRef(false);
  const outlineTriggerRef = useRef<HTMLButtonElement>(null);
  const transferFocus = useRef<"rail" | "outline" | null>(null);

  useLayoutEffect(() => {
    const pending = transferFocus.current;
    if (!pending) return;
    transferFocus.current = null;
    (pending === "rail" ? railRef.current : outlineTriggerRef.current)?.focus({ preventScroll: true });
  }, [railHeight, layoutReady]);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const content = contentRef.current;
    let trackActive = false;
    let frame = 0;

    const updateActive = () => {
      frame = 0;
      if (!trackActive || !container || draggingRef.current) return;
      const target = container.getBoundingClientRect().top + 28;
      const anchors = container.querySelectorAll<HTMLElement>("[data-conversation-turn]");
      if (!anchors.length) return;
      // Conversation anchors follow document order. Binary search the nearest
      // top and its predecessor instead of measuring every long-thread row.
      let lo=0, hi=anchors.length;
      while(lo<hi){
        const mid=(lo+hi)>>>1;
        if(anchors[mid].getBoundingClientRect().top<target)lo=mid+1;
        else hi=mid;
      }
      const after=anchors[Math.min(lo,anchors.length-1)];
      const before=anchors[Math.max(0,lo-1)];
      const closest=Math.abs(before.getBoundingClientRect().top-target)<=Math.abs(after.getBoundingClientRect().top-target)?before:after;
      const index=Number(closest.dataset.conversationTurn);
      if(Number.isSafeInteger(index)&&index>=0&&index<turns.length)setActiveIndex(index);
    };
    const scheduleActive=()=>{if(!frame)frame=requestAnimationFrame(updateActive);};

    const updateLayout = () => {
      // The preferred text width is adjustable up to 2000px. A wide window
      // alone does not guarantee a free gutter next to the actual text column.
      const area = container?.getBoundingClientRect();
      const text = content?.getBoundingClientRect();
      trackActive = Boolean(enabled && turns.length >= 2 && area && text);
      const hasGutter = Boolean(trackActive && area && text
        && area.width >= 1024 && text.left - area.left >= 64);
      const height=hasGutter&&area?conversationRailHeight(turns.length,area.height):0;
      const visible=hasGutter&&height>=12;
      if (visible && outlineTriggerRef.current && document.activeElement === outlineTriggerRef.current) transferFocus.current = "rail";
      // The mobile CSS hides the rail before ResizeObserver runs, which can
      // blur it directly to body with no relatedTarget. Preserve only that
      // genuine rail focus intent, not a user's deliberate focus elsewhere.
      if (!visible && trackActive && outlineSlotRef?.current &&
        (document.activeElement === railRef.current ||
          (railFocusIntent.current && document.activeElement === document.body))) {
        transferFocus.current = "outline";
        railFocusIntent.current = false;
      }
      if (!trackActive) {
        railFocusIntent.current = false;
        transferFocus.current = null;
      }
      setLayoutReady(trackActive);
      setRailHeight(visible?height:0);
      if (trackActive) scheduleActive();
      if (!visible) {
        setPreviewIndex(null);
        setIsHovering(false);
        draggingRef.current = false;
      }
    };
    updateLayout();
    if (!enabled || !container || !content || turns.length < 2) return;
    container.addEventListener("scroll", scheduleActive, { passive: true });
    const observer = new ResizeObserver(updateLayout);
    observer.observe(container);
    observer.observe(content);
    return () => {
      container.removeEventListener("scroll", scheduleActive);
      if(frame)cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [enabled, contentRef, scrollContainerRef, outlineSlotRef, turns.length]);

  const selectFromPointer = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (turns.length === 0) return;
    const index = nearestTurnIndex(event, turns.length);
    setPreviewIndex(index);
    setActiveIndex(index);
    onSelect(index);
  }, [onSelect, turns.length]);

  const currentIndex=Math.max(0,Math.min(activeIndex,turns.length-1));
  const preview = previewIndex == null ? null : turns[previewIndex];
  const tickPositions = useMemo(() => conversationRailMarks(turns.length,currentIndex,previewIndex),
    [turns.length,currentIndex,previewIndex]);

  if (!enabled || turns.length < 2) return null;
  if (!railHeight) {
    if (!layoutReady || !outlineSlotRef?.current) return null;
    return createPortal(
      <ConversationOutline turns={turns} activeIndex={currentIndex} hasEarlier={hasEarlier}
        triggerRef={outlineTriggerRef} returnFocusTarget={(opener) => opener?.isConnected && !opener.closest("[inert]") ? opener : railRef.current}
        onSelect={(index) => { setActiveIndex(index); onSelect(index); }} />,
      outlineSlotRef.current,
    );
  }

  return (
    <div
      className={`conversation-navigator${isHovering ? " is-hovering" : ""}`}
      style={{ height: railHeight }}
      onPointerEnter={() => setIsHovering(true)}
      onPointerLeave={() => {
        setIsHovering(false);
        if (!draggingRef.current) setPreviewIndex(null);
      }}
    >
      {preview && (
        // Clicking the card jumps to its turn, like clicking the tick beside it.
        // It is not a tab stop: the track's arrow keys already move between turns.
        <button
          type="button"
          className="conversation-navigator-preview"
          tabIndex={-1}
          title={t("chat.conversationNavigatorJump")}
          onClick={() => {
            if (previewIndex == null) return;
            setActiveIndex(previewIndex);
            onSelect(previewIndex);
          }}
        >
          <span className="conversation-navigator-question">{preview.question}</span>
          <span className="conversation-navigator-answer">
            {preview.answer || "…"}
          </span>
          {/* Says what the ticks do, which they cannot show on their own. */}
          <span className="conversation-navigator-hint">
            {t("chat.conversationNavigatorHint", { current: (previewIndex ?? 0) + 1, total: turns.length })}
          </span>
        </button>
      )}
      <div
        ref={railRef}
        className="conversation-navigator-track"
        role="slider"
        aria-label={t("chat.conversationNavigator")}
        aria-valuemin={1}
        aria-valuemax={turns.length}
        aria-valuenow={currentIndex + 1}
        aria-orientation="vertical"
        tabIndex={0}
        onFocus={() => { railFocusIntent.current = true; }}
        onBlur={(event) => {
          if (event.relatedTarget || event.currentTarget.getClientRects().length > 0) railFocusIntent.current = false;
          if (!draggingRef.current) setPreviewIndex(null);
        }}
        onKeyDown={(event) => {
          const next=conversationRailKeyboardIndex(event.key,currentIndex,turns.length);
          if(next===null)return;
          event.preventDefault();
          setActiveIndex(next);
          setPreviewIndex(next);
          onSelect(next);
        }}
        onPointerDown={(event) => {
          if(!event.isPrimary || event.button!==0)return;
          draggingRef.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          selectFromPointer(event);
        }}
        onPointerMove={(event) => {
          const index = nearestTurnIndex(event, turns.length);
          setPreviewIndex(index);
          if (draggingRef.current && event.isPrimary && index !== currentIndex) {
            setActiveIndex(index);
            onSelect(index);
          }
        }}
        onPointerUp={(event) => {
          draggingRef.current = false;
          if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={() => { draggingRef.current = false; setPreviewIndex(null); }}
        onLostPointerCapture={() => { draggingRef.current = false; }}
      >
        {tickPositions.map((index) => {
          const previewDistance = previewIndex == null ? null : Math.abs(index - previewIndex);
          return (
            <span
              key={index}
              className={`conversation-navigator-tick${previewDistance === 1 ? " is-near-preview-1" : ""}${previewDistance === 2 ? " is-near-preview-2" : ""}${index === previewIndex ? " is-preview" : ""}${index === currentIndex ? " is-active" : ""}`}
              style={{ top: 1 + index*(railHeight-2)/Math.max(1,turns.length-1) }}
            />
          );
        })}
      </div>
    </div>
  );
}
