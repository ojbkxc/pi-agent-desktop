"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

/** The chat stays mounted beneath its workbench. Only an explicit return
 * restores focus to the exact opener in the same conversation, never a newly
 * selected session, a detached trigger, or a different destination. */
export function useTeamWorkbenchReturnFocus(sessionId: string | null, teamsOpen: boolean) {
  const originRef = useRef<{ sessionId: string; trigger: HTMLButtonElement } | null>(null);
  const returningRef = useRef(false);

  const rememberTeamOpener = useCallback((trigger?: HTMLButtonElement) => {
    returningRef.current = false;
    originRef.current = trigger && sessionId ? { sessionId, trigger } : null;
  }, [sessionId]);

  const requestTeamReturnFocus = useCallback(() => {
    returningRef.current = teamsOpen;
  }, [teamsOpen]);

  useLayoutEffect(() => {
    // Navigation away from the originating session invalidates the return.
    const origin = originRef.current;
    if (origin && origin.sessionId !== sessionId) originRef.current = null;
    if (teamsOpen) return;
    if (returningRef.current && originRef.current?.trigger.isConnected
      && !originRef.current.trigger.closest("[inert]")) {
      originRef.current.trigger.focus({ preventScroll: true });
    }
    returningRef.current = false;
    originRef.current = null;
  }, [sessionId, teamsOpen]);

  return { rememberTeamOpener, requestTeamReturnFocus };
}
