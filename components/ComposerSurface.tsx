"use client";

import { useLayoutEffect, useRef, type ReactNode, type Ref } from "react";
import { useI18n } from "@/hooks/useI18n";

/** Keep notices, attachments and the acknowledged queue independently
 * scrollable; the textarea, Send/Stop and settings never enter this region. */
export function ComposerSupportRail({compact,criticalNotice,children}:{
  compact:boolean;criticalNotice:string|null;children:ReactNode;
}){
  const {t}=useI18n();
  const rail=useRef<HTMLDivElement>(null);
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
    role="region" tabIndex={0} aria-label={t("chat.composerDetails")}>{children}</div>;
}

/** Entire editor surface. The controller supplies existing input and actions
 * as siblings so focus, textarea measurement and pointer geometry stay stable. */
export function ComposerEditorSurface({compact,bashMode,mobile,children,ref}:{
  compact:boolean;bashMode:boolean;mobile:boolean;children:ReactNode;ref:Ref<HTMLDivElement>;
}) {
  return (
    <div ref={ref} className="chat-composer" data-state={compact?undefined:bashMode?"bash":undefined}>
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
