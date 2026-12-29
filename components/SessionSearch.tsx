"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { handleSidebarSearchResultKey } from "@/lib/sidebar-navigation";
import { formatRelativeTime } from "@/lib/i18n/format";
import type { SessionInfo } from "@/lib/types";
import type { SessionSearchResponse } from "@/lib/session-search";

export function SessionSearch({ open, query, children, selectedSessionId, onSelectSession, archivedSessionIds }: {
  open: boolean;
  query: string;
  children: ReactNode;
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, entryId?: string, blockIndex?: number) => void;
  /** Ids of every session in an archived family: their results are tagged, not hidden. */
  archivedSessionIds?: ReadonlySet<string>;
}) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<{ query: string; response?: SessionSearchResponse; failed?: boolean }>({ query: "" });
  const search = query.trim();
  const response = state.query === search ? state.response : undefined;
  const failed = state.query === search && state.failed;

  // Re-runs only when the query changes. It deliberately does not depend on the
  // session-list version: ordinary agent activity bumps that version every few
  // seconds, which used to refetch (and re-order) results while they were being
  // read.
  useEffect(() => {
    if (!open || !search) return;
    const controller = new AbortController();
    setState({ query: search });
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/sessions/search?${new URLSearchParams({ q: search })}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as SessionSearchResponse;
        if (!controller.signal.aborted) setState({ query: search, response: data });
      } catch {
        if (!controller.signal.aborted) setState({ query: search, failed: true });
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, search]);

  return !open || !search ? children : (
    <div className="sidebar-content-search-results min-h-20 flex-1 overflow-y-auto">
      <div role="status" className="sidebar-content-search-status">
        {failed ? t("sidebar.sessionSearchFailed") : !response ? t("sidebar.sessionSearching")
          : response.results.length === 0 ? t("sidebar.sessionSearchEmpty")
          : t("sidebar.sessionSearchCount", { count: response.results.length })}
      </div>
      {response?.truncated && (
        <div role="status" className="sidebar-content-search-status is-partial">{t("sidebar.sessionSearchPartial")}</div>
      )}
      {response?.results.map(({ session, entryId, blockIndex, before, match, after, projectName }) => (
        <button
          key={session.id}
          type="button"
          data-sidebar-search-result
          onKeyDown={handleSidebarSearchResultKey}
          onClick={() => onSelectSession(session, entryId, blockIndex)}
          aria-current={session.id === selectedSessionId ? "true" : undefined}
          className="sidebar-content-search-result"
        >
          <span className="sidebar-content-search-title-row">
            <span className="sidebar-content-search-title">{session.name || session.firstMessage}</span>
            {archivedSessionIds?.has(session.id) && (
              <span className="sidebar-content-search-archived">{t("sidebar.archived")}</span>
            )}
          </span>
          <span className="sidebar-content-search-meta">
            <span
              className="sidebar-content-search-location"
              title={session.workspaceKind === "chat" ? t("sidebar.chats") : session.cwd}
            >
              {session.workspaceKind === "chat" ? t("sidebar.chats") : projectName ?? session.cwd}
            </span>
            <span className="sidebar-content-search-time">{formatRelativeTime(session.modified, locale)}</span>
          </span>
          <span className="sidebar-content-search-excerpt">
            {before}<mark className="sidebar-content-search-match">{match}</mark>{after}
          </span>
        </button>
      ))}
    </div>
  );
}
