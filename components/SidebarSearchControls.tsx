"use client";

import { useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { isImeComposing } from "@/lib/ime";
import { focusFirstSidebarResult } from "@/lib/sidebar-navigation";

interface Props {
  query: string;
  contentSearch: boolean;
  onChange: (query: string) => void;
  onContentSearchChange: (open: boolean) => void;
}

/** One search field; local titles/project context and server message search are explicit modes. */
export function SidebarSearchControls({ query, contentSearch, onChange, onContentSearchChange }: Props) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const clear = () => {
    onChange("");
    onContentSearchChange(false);
    inputRef.current?.focus();
  };

  return (
    <div className="sidebar-search-controls" data-no-drag data-tauri-drag-region="false"
      onKeyDown={(event) => {
        // Escape from the mode buttons must not reach the global stop-agent shortcut.
        if (event.key === "Escape" && !isImeComposing(event) && event.target !== inputRef.current) {
          event.preventDefault();
          event.stopPropagation();
          inputRef.current?.focus();
        }
      }}>
      <div className="sidebar-search-wrap">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="sidebar-search-icon">
          <circle cx="11" cy="11" r="7" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
        <input
          type="search"
          className="sidebar-search-input"
          ref={inputRef}
          value={query}
          enterKeyHint="search"
          onChange={(event) => {
            const value = event.currentTarget.value;
            onChange(value);
            if (!value.trim()) onContentSearchChange(false);
          }}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter" && query.trim()) {
              event.preventDefault();
              onContentSearchChange(true);
              return;
            }
            if (event.key === "ArrowDown" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
              focusFirstSidebarResult(event.currentTarget, contentSearch)) {
              event.preventDefault();
              return;
            }
            if (event.key === "Escape") {
              // An empty search in the real mobile navigation dialog has
              // nothing left to dismiss locally: let its shared modal stack
              // close the drawer. Desktop still blurs the empty search.
              if (!contentSearch && !query && event.currentTarget.closest('#session-sidebar[aria-modal="true"]')) return;
              event.preventDefault();
              event.stopPropagation();
              if (contentSearch) onContentSearchChange(false);
              else if (query) onChange("");
              else event.currentTarget.blur();
            }
          }}
          title={t(contentSearch ? "sidebar.searchMessages" : "sidebar.searchAllHint")}
          placeholder={t(contentSearch ? "sidebar.searchMessagesPlaceholder" : "sidebar.searchSessions")}
          aria-label={t(contentSearch ? "sidebar.searchMessagesPlaceholder" : "sidebar.searchSessions")}
        />
        {query && (
          <button
            type="button"
            className="sidebar-search-clear"
            onClick={clear}
            title={t("sidebar.clearSearch")}
            aria-label={t("sidebar.clearSearch")}
          >
            <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
              <line x1="2" y1="2" x2="8" y2="8" />
              <line x1="8" y1="2" x2="2" y2="8" />
            </svg>
          </button>
        )}
      </div>
      {query.trim() && (
        <div className="sidebar-search-scopes" role="group" aria-label={t("sidebar.searchScope")}>
          <button
            type="button"
            className="sidebar-search-titles"
            aria-pressed={!contentSearch}
            title={t("sidebar.searchTitlesHint")}
            onClick={() => onContentSearchChange(false)}
          >
            {t("sidebar.searchTitles")}
          </button>
          <button
            type="button"
            className="sidebar-search-content"
            aria-pressed={contentSearch}
            onClick={() => onContentSearchChange(true)}
          >
            {t("sidebar.searchMessages")}
          </button>
        </div>
      )}
    </div>
  );
}
