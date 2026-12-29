"use client";

import { useI18n } from "@/hooks/useI18n";
import type { SessionWorkspaceKind } from "@/lib/types";

interface ProjectStart {
  /** Current checkout path, not the project's canonical root. */
  cwd: string;
  name: string;
}
interface Props {
  chatCwd: string | null;
  project: ProjectStart | null;
  onCreate: (cwd: string, kind: SessionWorkspaceKind) => void;
}

/** New chat never inherits a selected project's workspace or tool permissions. */
export function SidebarStartActions({ chatCwd, project, onCreate }: Props) {
  const { t } = useI18n();
  return (
    <div className="sidebar-start-actions" data-no-drag data-tauri-drag-region="false">
      <button
        type="button"
        className="sidebar-header-row sidebar-new-row sidebar-start-chat"
        disabled={!chatCwd}
        onClick={() => { if (chatCwd) onCreate(chatCwd, "chat"); }}
        title={t("sidebar.newChatTitle")}
      >
        <span className="sidebar-new-plus" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M6 1.5v9m-4.5-4.5h9" />
          </svg>
        </span>
        <span>{t("sidebar.newChatTitle")}</span>
      </button>
      {project && (
        <button
          type="button"
          className="sidebar-header-row sidebar-start-project"
          title={t("sidebar.newSessionTitle", { path: project.cwd })}
          onClick={() => onCreate(project.cwd, "project")}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10H3z" />
            <path d="M12 10v6m-3-3h6" />
          </svg>
          <span className="sidebar-start-project-label">{t("sidebar.newSessionInProject", { name: project.name })}</span>
          <span className="sidebar-start-project-shortcut" aria-hidden="true">⌘/Ctrl+N</span>
        </button>
      )}
    </div>
  );
}
