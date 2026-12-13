"use client";

import type { ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

interface Props {
  activeLabel?: string;
  runningCount: number;
  teamsRunning: boolean;
  children: ReactNode;
}

/** Keep cross-project tools separate without unmounting their live badges. */
export function WorkspaceSidebarGroup({ activeLabel, runningCount, teamsRunning, children }: Props) {
  const { t } = useI18n();
  return (
    <details className="sidebar-workspace-group">
      <summary className="sidebar-header-row sidebar-workspace-toggle">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="3" />
          <path d="M3 9h18m-9 0v12" />
        </svg>
        <span className="sidebar-workspace-label">{t("sidebar.workspaceTools")}</span>
        {activeLabel && <span className="sidebar-workspace-active" title={activeLabel}>{activeLabel}</span>}
        {teamsRunning && (
          <svg className="sidebar-workspace-team-status" width="7" height="7" viewBox="0 0 8 8" role="img" aria-label={t("sidebar.workspaceTeamsRunning")}>
            <title>{t("sidebar.workspaceTeamsRunning")}</title>
            <circle cx="4" cy="4" r="3" fill="currentColor" />
          </svg>
        )}
        {runningCount > 0 && (
          <span className="sidebar-scheduled-badge sidebar-workspace-task-count" title={t("sidebar.tasksRunning", { count: runningCount })}>
            <span aria-hidden="true">{runningCount > 99 ? "99+" : runningCount}</span>
            <span className="sr-only">{t("sidebar.tasksRunning", { count: runningCount })}</span>
          </span>
        )}
        <svg className="sidebar-workspace-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m4 2 4 4-4 4" />
        </svg>
      </summary>
      <div className="sidebar-workspace-list" role="group" aria-label={t("sidebar.workspaceTools")}>
        {children}
      </div>
    </details>
  );
}
