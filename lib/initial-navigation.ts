import type { TabOpen } from "./tab-session";

export interface InitialNavigation {
  requestedCwd: string | null;
  /** Exact fresh-composer identity from the same tab's matching cwd. */
  requestedDraftId?: string;
  sessionId: string | null;
  /** `sessionId` is this tab's memory (`withTabOpen`), not the URL's `?session=`. */
  sessionFromTab?: boolean;
  /** Shared desktop preference is a fallback, not an explicit deep link. */
  sessionFromWorkspace?: boolean;
  sidebarCollapsed: boolean;
}

export function getInitialNavigation(
  searchParams: Pick<URLSearchParams, "get">,
): InitialNavigation {
  const requestedCwd = searchParams.get("cwd")?.trim() || null;

  return {
    requestedCwd,
    sessionId: requestedCwd ? null : (searchParams.get("session") || null),
    sidebarCollapsed: searchParams.get("sidebar") === "collapsed",
  };
}

/**
 * Apply per-tab memory to a navigation snapshot that was taken from the URL
 * alone. An explicit URL always controls the workspace. Only a remembered
 * fresh composer for that exact cwd can supplement it with its draft id.
 *
 * A remembered session fills `sessionId` and sets `sessionFromTab`. A
 * remembered new-session composer fills `requestedCwd` so reload shows that
 * UI instead of the previous chat.
 *
 * Call this after mount. Reading sessionStorage during the first client render
 * (including a `useState` initializer) makes SSR HTML diverge from the client
 * tree — sessionStorage is empty on the server — and React reports a
 * hydration text mismatch in the sidebar / placeholder.
 */
export function withTabOpen(
  navigation: InitialNavigation,
  tabOpen: TabOpen | null,
): InitialNavigation {
  if (!tabOpen || (navigation.sessionId && !navigation.sessionFromWorkspace)) return navigation;
  if (navigation.requestedCwd) {
    if (tabOpen.kind === "new" && tabOpen.cwd === navigation.requestedCwd && tabOpen.draftId && !navigation.requestedDraftId) {
      return { ...navigation, requestedDraftId: tabOpen.draftId };
    }
    return navigation;
  }
  // A desktop window may have a shared last-session preference on its first
  // paint, before its own tab memory can be read. Only then replace that
  // fallback; never reinterpret an explicit session/cwd URL.
  const base = { ...navigation };
  if (base.sessionFromWorkspace) {
    delete base.sessionFromWorkspace;
    base.sessionId = null;
  }
  if (tabOpen.kind === "session") {
    return { ...base, sessionId: tabOpen.sessionId, sessionFromTab: true };
  }
  return { ...base, requestedCwd: tabOpen.cwd, ...(tabOpen.draftId ? { requestedDraftId: tabOpen.draftId } : {}) };
}

/**
 * The session the URL's `?session=` asked for, or null (none, or one this tab
 * remembered). When that session is gone, nothing takes its place: the
 * project the sidebar then adopts does not restore its last open session, as
 * a project switch does, nor put that session in the URL (#1168). A gone
 * session that only this tab remembered falls back as a fresh tab does.
 */
export function linkedSessionId(navigation: InitialNavigation): string | null {
  return navigation.sessionFromTab || navigation.sessionFromWorkspace ? null : navigation.sessionId;
}
