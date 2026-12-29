"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { handleSidebarSearchResultKey, focusSidebarSearchInput } from "@/lib/sidebar-navigation";
import { isImeComposing } from "@/lib/ime";
import { formatRelativeTime } from "@/lib/i18n/format";
import type { SessionInfo } from "@/lib/types";
import type { SessionSearchResponse } from "@/lib/session-search";

interface SearchProps {
  open: boolean;
  query: string;
  children: ReactNode;
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, entryId?: string, blockIndex?: number) => void;
  /** Ids of every session in an archived family: their results are tagged, not hidden. */
  archivedSessionIds?: ReadonlySet<string>;
}

export function SessionSearch({ open, query, children, ...props }: SearchProps) {
  const search = query.trim();
  // Query changes, mode changes and close/reopen create a fresh result scope.
  // Even an identical query cannot resurrect a previous response or failure.
  return !open || !search ? children : <ActiveSessionSearch key={search} search={search} {...props} />;
}

function ActiveSessionSearch({ search, selectedSessionId, onSelectSession, archivedSessionIds }:
  Pick<SearchProps, "selectedSessionId" | "onSelectSession" | "archivedSessionIds"> & { search: string }) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<{ response?: SessionSearchResponse; failed?: boolean }>({});
  const [attempt, setAttempt] = useState(0);
  const { response, failed } = state;

  // One explicit query or retry, never an ordinary session-list polling
  // update. Cleanup prevents late replies for an abandoned scope/attempt.
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/sessions/search?${new URLSearchParams({ q: search })}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json() as SessionSearchResponse;
        if (!data || !Array.isArray(data.results)) throw new Error("Invalid search response");
        if (!controller.signal.aborted) setState({ response: data });
      } catch {
        if (!controller.signal.aborted) setState({ failed: true });
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, attempt]);

  return (
    <div className="sidebar-content-search-results min-h-20 flex-1 overflow-y-auto">
      <div role="status" className="sidebar-content-search-status">
        {failed ? t("sidebar.sessionSearchFailed") : !response ? t("sidebar.sessionSearching")
          : response.results.length === 0 ? t("sidebar.sessionSearchEmpty")
          : t("sidebar.sessionSearchCount", { count: response.results.length })}
      </div>
      {failed && (
        <button
          type="button"
          className="sidebar-content-search-retry"
          data-sidebar-search-retry
          onClick={(event) => {
            // Keyboard activation returns to the query rather than dropping
            // focus to the page as this error control unmounts. Pointer/touch
            // activation should not summon the mobile keyboard.
            if (event.detail === 0) focusSidebarSearchInput(event.currentTarget);
            setState({});
            setAttempt((current) => current + 1);
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Escape" || event.key === "ArrowUp") {
              event.preventDefault();
              event.stopPropagation();
              focusSidebarSearchInput(event.currentTarget);
            }
          }}
        >
          {t("common.retry")}
        </button>
      )}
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
