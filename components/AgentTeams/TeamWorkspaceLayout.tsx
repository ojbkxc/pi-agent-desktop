"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";

export type TeamWorkspaceSectionId = "overview" | "tasks" | "members" | "activity" | "settings";
interface SectionLink {
  id: TeamWorkspaceSectionId;
  label: string;
  count?: number;
}

/** Scroll navigation, not hidden tabs. All workbench sections stay mounted:
 * replay position, task board, pending receipts, search and drill returns
 * must not reset simply because the operator visits another section. */
export function TeamWorkspaceSection({
  id, label, className = "", children,
}: { id: TeamWorkspaceSectionId; label: string; className?: string; children: ReactNode }) {
  return (
    <section
      className={`agent-teams-workspace-section ${className}`.trim()}
      data-team-workspace-section={id}
      aria-label={label}
      tabIndex={-1}
    >
      {children}
    </section>
  );
}

function findSection(container: HTMLElement, id: TeamWorkspaceSectionId) {
  return container.querySelector<HTMLElement>(`[data-team-workspace-section="${id}"]`);
}

export function TeamWorkspaceNavigation({
  scope, sections, communicationOpen, communicationDisabled, messageCount, onCommunication,
}: {
  scope: string | null;
  sections: readonly SectionLink[];
  communicationOpen: boolean;
  communicationDisabled: boolean;
  messageCount: number;
  onCommunication: (opener: HTMLButtonElement) => void;
}) {
  const { t } = useI18n();
  const navRef = useRef<HTMLElement>(null);
  const priorScope = useRef<string | null>(null);
  const requestedSection = useRef<TeamWorkspaceSectionId | null>(null);
  const alignFrame = useRef(0);
  const [active, setActive] = useState<TeamWorkspaceSectionId>("overview");
  const sectionKey = sections.map(section => section.id).join(",");
  // The section inventory changes in replay, but labels/counts can change on
  // every snapshot. Track only the stable section IDs to avoid resetting scroll.
  useEffect(() => {
    const nav = navRef.current;
    const container = nav?.closest<HTMLElement>(".agent-teams-shell");
    if (!nav || !container) return;
    if (priorScope.current !== scope) {
      priorScope.current = scope;
      requestedSection.current = null;
      container.scrollTop = 0;
    }
    const ids = sectionKey.split(",") as TeamWorkspaceSectionId[];
    let frame = 0;
    const update = () => {
      frame = 0;
      const visible = ids.flatMap(id => {
        const section = findSection(container, id);
        return section ? [{ id, section }] : [];
      });
      if (!visible.length) return;
      const boundary = Math.max(nav.getBoundingClientRect().bottom, container.getBoundingClientRect().top) + 16;
      // A short section near the scroll end cannot always align to the top.
      // Preserve an explicitly selected section while it is still visible;
      // passive scrolling out of that section resumes geometry tracking.
      const requested = visible.find(row => row.id === requestedSection.current);
      if (requested) {
        const rect = requested.section.getBoundingClientRect();
        if (rect.bottom > boundary && rect.top < container.getBoundingClientRect().bottom) {
          setActive(current => current === requested.id ? current : requested.id);
          return;
        }
      }
      requestedSection.current = null;
      let next = visible[0].id;
      for (const row of visible) {
        if (row.section.getBoundingClientRect().top <= boundary) next = row.id;
      }
      if (container.scrollTop > 0 && container.scrollTop + container.clientHeight >= container.scrollHeight - 4) {
        next = visible[visible.length - 1].id;
      }
      setActive(current => current === next ? current : next);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    container.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    // Content can grow after polling or expanding an existing disclosure.
    for (const id of ids) {
      const section = findSection(container, id);
      if (section) resize?.observe(section);
    }
    resize?.observe(container);
    schedule();
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      if (alignFrame.current) window.cancelAnimationFrame(alignFrame.current);
      alignFrame.current = 0;
      container.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      resize?.disconnect();
    };
  }, [scope, sectionKey]);

  const navigate = (id: TeamWorkspaceSectionId) => {
    const nav = navRef.current;
    const container = nav?.closest<HTMLElement>(".agent-teams-shell");
    if (!nav || !container || priorScope.current !== scope) return;
    const target = findSection(container, id);
    if (!target) return;
    // A navigation to activity/settings opens only its existing disclosure.
    // It doesn't click any action or recreate any panel.
    const details = target.querySelector<HTMLDetailsElement>("details[data-workspace-expand-on-navigate]");
    if (details) details.open = true;
    if (alignFrame.current) window.cancelAnimationFrame(alignFrame.current);
    requestedSection.current = id;
    const align = () => {
      if (priorScope.current !== scope || requestedSection.current !== id || !target.isConnected) return;
      const delta = target.getBoundingClientRect().top - nav.getBoundingClientRect().bottom - 12;
      container.scrollTo({ top: Math.max(0, container.scrollTop + delta), behavior: "auto" });
    };
    setActive(id);
    target.focus({ preventScroll: true });
    align();
    // The first scroll may move the nav from natural flow into its sticky
    // position. Re-align once against the actual new nav edge.
    alignFrame.current = window.requestAnimationFrame(() => {
      alignFrame.current = 0;
      align();
    });
  };

  return (
    <nav
      ref={navRef}
      className="agent-teams-workspace-nav"
      aria-label={t("teams.workspace.navigation")}
      data-testid="agent-teams-workspace-navigation"
    >
      <div className="agent-teams-workspace-nav-scroll">
        {sections.map(section => (
          <button
            type="button"
            key={section.id}
            className="agent-teams-workspace-link"
            aria-current={active === section.id ? "location" : undefined}
            data-team-workspace-link={section.id}
            onClick={() => navigate(section.id)}
          >
            <span>{section.label}</span>
            {section.count !== undefined && <span className="agent-teams-workspace-nav-count" aria-hidden="true">{section.count}</span>}
          </button>
        ))}
        <button
          type="button"
          className="agent-teams-workspace-link agent-teams-workspace-link--communication"
          aria-pressed={communicationOpen}
          disabled={communicationDisabled}
          onClick={event => onCommunication(event.currentTarget)}
          data-testid="agent-teams-workspace-communication"
        >
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 4.5h14v9H8l-4 3v-3H3z" />
            <path d="M6 8h8M6 10.5h5" />
          </svg>
          <span>{t("teams.communication.title")}</span>
          <span className="agent-teams-workspace-nav-count" aria-hidden="true">{messageCount}</span>
        </button>
      </div>
    </nav>
  );
}
