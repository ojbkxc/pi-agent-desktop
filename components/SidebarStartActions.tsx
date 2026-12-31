"use client";

import { useMemo, useState } from "react";
import { getProjectDisplayNames } from "@/lib/project-display";
import { isImeComposing } from "@/lib/ime";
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
  /** Explicit alternatives supplied by the controller, never a hidden cwd. */
  onChooseProject?: () => void;
  onAddProject?: () => void;
}

/** New chat never inherits a selected project's workspace or tool permissions. */
export function SidebarStartActions({ chatCwd, project, onCreate, onChooseProject, onAddProject }: Props) {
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
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
            <path d="M18.375 2.625a2.121 2.121 0 1 1 3 3L12 15l-4 1 1-4Z" />
          </svg>
        </span>
        <span>{t("sidebar.newChatTitle")}</span>
      </button>
      {project ? (
        <div className="sidebar-project-start-row">
          <button
            type="button"
            className="sidebar-header-row sidebar-start-project"
            title={t("sidebar.newSessionTitle", { path: project.cwd })}
            onClick={() => onCreate(project.cwd, "project")}
          >
            <ProjectStartIcon />
            <span className="sidebar-start-project-label">{t("sidebar.newSessionInProject", { name: project.name })}</span>
            {!onChooseProject && <span className="sidebar-start-project-shortcut" aria-hidden="true">⌘/Ctrl+N</span>}
          </button>
          {onChooseProject && <button
            type="button" className="sidebar-start-project-choose"
            aria-label={t("sidebar.chooseProjectSession")} title={t("sidebar.chooseProjectSession")}
            aria-haspopup="dialog" onClick={onChooseProject}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
          </button>}
        </div>
      ) : (onChooseProject || onAddProject) ? (
        <button type="button" className="sidebar-header-row sidebar-start-project"
          aria-haspopup="dialog" onClick={onChooseProject || onAddProject}>
          <ProjectStartIcon />
          <span className="sidebar-start-project-label">{t(onChooseProject ? "sidebar.startProjectSession" : "sidebar.addProject")}</span>
        </button>
      ) : null}
    </div>
  );
}


function ProjectStartIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10H3z" />
    <path d="M12 10v6m-3-3h6" />
  </svg>;
}

/** Real catalog choices inside the shared project dialog. Selection is an
 * explicit provisional session action, not directory restore or model send. */
export function ProjectSessionChoices({ roots, onChoose, onAdd }: {
  roots: readonly string[];
  onChoose: (root: string) => void;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  const [filter, setFilter] = useState("");
  const names = useMemo(() => getProjectDisplayNames(roots), [roots]);
  const needle = filter.trim().normalize("NFKC").toLocaleLowerCase();
  const visible = roots.filter(root =>
    !needle || `${names.get(root) ?? root} ${root}`.normalize("NFKC").toLocaleLowerCase().includes(needle));
  return <section className="project-session-choices">
    <h2>{t("sidebar.startProjectSession")}</h2>
    <p>{t("sidebar.startProjectSessionDetail")}</p>
    {roots.length > 0 && (
      <input type="search" value={filter} className="project-session-filter"
        aria-label={t("sidebar.filterProjects")} placeholder={t("sidebar.filterProjects")}
        onChange={event => setFilter(event.currentTarget.value)}
        onKeyDown={event => {
          if (event.key === "Escape" && filter && !isImeComposing(event)) {
            event.preventDefault();event.stopPropagation();setFilter("");
          }
        }}
      />
    )}
    <div className="project-session-choice-list">
      {visible.map(root => {
        const name = names.get(root) ?? root;
        return <button key={root} type="button" className="project-session-choice"
          onClick={() => onChoose(root)} title={root}
          aria-label={`${t("sidebar.newSessionInProject", { name })} · ${root}`}>
          <ProjectStartIcon />
          <span className="project-session-choice-text"><strong>{name}</strong><small>{root}</small></span>
        </button>;
      })}
      {visible.length === 0 && <p role="status">{t(roots.length ? "sidebar.noMatchingProjects" : "sidebar.noProjects")}</p>}
    </div>
    <button type="button" className="project-session-choice-add" onClick={onAdd}><ProjectStartIcon />{t("sidebar.addProject")}</button>
  </section>;
}
