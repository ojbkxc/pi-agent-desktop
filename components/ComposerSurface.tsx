"use client";

import { useId, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type Ref, type RefObject } from "react";
import { isImeComposing } from "@/lib/ime";
import { fitComposerMenu } from "@/lib/composer-menu-fit";
import { useI18n } from "@/hooks/useI18n";

/** Keep notices, attachments and the acknowledged queue independently
 * scrollable; the textarea, Send/Stop and settings never enter this region. */
export function ComposerSupportRail({compact,criticalNotice,scopeKey,editorRef,children}:{
  compact:boolean;criticalNotice:string|null;scopeKey?:string;editorRef:RefObject<HTMLDivElement | null>;children:ReactNode;
}){
  const {t}=useI18n();
  const rail=useRef<HTMLDivElement>(null);
  const noticeFocus=useRef<{button:HTMLButtonElement;scopeKey:string}|null>(null);
  const rememberNoticeFocus=(target:EventTarget,keyboard:boolean)=>{
    noticeFocus.current=scopeKey && keyboard && target instanceof HTMLButtonElement && target.matches(".composer-runtime-notice-action")
      ? {button:target,scopeKey} : null;
  };
  // A real acknowledged cancellation (or passive completion) may remove the
  // focused notice. Restore only a lost keyboard focus within its exact draft,
  // never select another action or open the mobile software keyboard.
  useLayoutEffect(()=>{
    const remembered=noticeFocus.current;
    if(!remembered)return;
    if(remembered.scopeKey!==scopeKey){noticeFocus.current=null;return;}
    if(rail.current?.contains(remembered.button))return;
    noticeFocus.current=null;
    if(document.activeElement!==document.body)return;
    const visible=(element:HTMLElement|null)=>Boolean(element?.isConnected && element.getClientRects().length && !element.closest('[inert], [hidden], [aria-hidden="true"]'));
    const fallback=visible(rail.current)?rail.current:visible(editorRef.current)?editorRef.current:null;
    fallback?.focus({preventScroll:true});
  });
  // Don't conceal a newly arrived failure behind an old attachment scroll
  // position. Keep focus where the user left it, and never change run state.
  useLayoutEffect(()=>{
    if(!criticalNotice||!rail.current)return;
    // Cancel pending keyboard/smooth scroll and prevent scroll anchoring
    // from restoring the prior attachment position after the error paints.
    rail.current.scrollTo({top:0,behavior:"instant"});
    const frame=requestAnimationFrame(()=>rail.current?.scrollTo({top:0,behavior:"instant"}));
    return ()=>cancelAnimationFrame(frame);
  },[criticalNotice]);
  return <div ref={rail} className="composer-support-rail" data-compact={compact || undefined}
    role="region" tabIndex={0} aria-label={t("chat.composerDetails")}
    onFocusCapture={event=>rememberNoticeFocus(event.target,event.target instanceof HTMLElement&&event.target.matches(":focus-visible"))}
    onKeyDownCapture={event=>rememberNoticeFocus(event.target,true)}
    onPointerDownCapture={()=>{noticeFocus.current=null;}}
    onBlurCapture={event=>{
      const remembered=noticeFocus.current;
      if(!remembered||event.nativeEvent.target!==remembered.button)return;
      if(event.relatedTarget&&event.relatedTarget!==document.body){noticeFocus.current=null;return;}
      // A deliberate focus-away to the page body must not become a later
      // restoration intent; removal itself is already handled in layout.
      queueMicrotask(()=>{if(noticeFocus.current===remembered&&remembered.button.isConnected&&document.activeElement!==remembered.button)noticeFocus.current=null;});
    }}>{children}</div>;
}

/** Entire editor surface. The controller supplies existing input and actions
 * as siblings so focus, textarea measurement and pointer geometry stay stable. */
export function ComposerEditorSurface({compact,bashMode,mobile,leadingAction,children,ref}:{
  compact:boolean;bashMode:boolean;mobile:boolean;leadingAction?:ReactNode;children:ReactNode;ref:Ref<HTMLDivElement>;
}) {
  const {t}=useI18n();
  return (
    <div ref={ref} className="chat-composer" role="group" aria-label={t("chat.composerEditor")} tabIndex={-1} data-state={compact?undefined:bashMode?"bash":undefined}>
      {leadingAction}
      <div className="chat-composer-editor" data-compact={compact || undefined} data-mobile={mobile || undefined}>
        {children}
      </div>
    </div>
  );
}

/** Layout-only settings row: never decides which tool/model is permitted. */
export function ComposerControlsSurface({narrow,children}:{narrow:boolean;children:ReactNode}){
  return <div className="chat-composer-controls" data-narrow={narrow || undefined}>{children}</div>;
}


/** Compact configuration remains a disclosure, not a popover masking the
 * primary model/team row. The existing controller owns all action state. */
export function ComposerAdvancedControls({ narrow, open, onOpenChange, closeNestedMenu, groupRef, children }: {
  narrow: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Return true if a real nested menu consumed Escape. */
  closeNestedMenu: () => boolean;
  groupRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const focusIntent = useRef(false);
  const triggerFocusIntent = useRef(false);
  const previousNarrow = useRef(narrow);
  useLayoutEffect(() => {
    // Resizing a desktop split can turn previously visible settings into a
    // disclosure. Do not leave the keyboard on a now hidden control.
    if (narrow && !previousNarrow.current && !open && focusIntent.current) {
      triggerRef.current?.focus({ preventScroll: true });
      focusIntent.current = false;
    }
    if (!narrow && previousNarrow.current && triggerFocusIntent.current && document.activeElement === document.body) {
      panelRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
      triggerFocusIntent.current = false;
    }
    previousNarrow.current = narrow;
  }, [narrow, open]);

  return <div className="composer-advanced-controls" ref={groupRef} data-narrow={narrow || undefined}
    onKeyDown={event => {
      if (event.defaultPrevented || event.key !== "Escape" || isImeComposing(event)) return;
      if (closeNestedMenu()) {
        event.preventDefault();event.stopPropagation();
        return;
      }
      if (narrow && open) {
        event.preventDefault();event.stopPropagation();
        onOpenChange(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    }}>
    {narrow && <button ref={triggerRef} type="button"
      className="native-toolbar-button composer-advanced-trigger"
      title={t(open ? "chat.collapseControls" : "chat.moreControls")}
      aria-label={t("chat.moreControls")} aria-expanded={open} aria-controls={panelId}
      onFocus={() => { triggerFocusIntent.current = true; }}
      onBlur={event => {
        if (event.relatedTarget || event.currentTarget.getClientRects().length > 0) triggerFocusIntent.current = false;
      }}
      onClick={() => onOpenChange(!open)}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0" />
        <circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" />
      </svg>
    </button>}
    <div id={panelId} className="composer-advanced-panel" ref={panelRef} hidden={narrow && !open}
      role="group" aria-label={t("chat.moreControls")}
      onFocusCapture={() => { focusIntent.current = true; }}
      onBlurCapture={event => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        if (event.relatedTarget || event.currentTarget.getClientRects().length > 0) focusIntent.current = false;
      }}>
      {children}
    </div>
  </div>;
}

/** Existing real menus keep their own options and handlers; only placement
 * is shared so a wrapped settings row cannot anchor them offscreen. */
export function composerControlPopupStyle(anchor: HTMLElement | null, preferredWidth: number, alignLeft: boolean): CSSProperties {
  if (!anchor || typeof window === "undefined") return { bottom: "calc(100% + 6px)", right: 0, width: preferredWidth };
  const visual = window.visualViewport;
  const fit = fitComposerMenu(anchor.getBoundingClientRect(), {
    width: window.innerWidth, height: visual?.height ?? window.innerHeight, top: visual?.offsetTop ?? 0,
  }, preferredWidth, alignLeft);
  return {
    left: fit.left, width: fit.width, minWidth: 0, maxHeight: fit.maxHeight,
    ...(fit.opensAbove ? { bottom: "calc(100% + 6px)" } : { top: "calc(100% + 6px)" }),
  };
}
