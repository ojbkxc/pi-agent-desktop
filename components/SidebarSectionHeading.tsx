"use client";

import type { ReactNode } from "react";
import { handleSidebarTreeKeyDown } from "@/lib/sidebar-navigation";

export function SidebarSectionHeading({
  "aria-expanded": expanded, title, onActivate, onExpand, onCollapse, children,
}: {
  "aria-expanded": boolean;
  title: string;
  onActivate: () => void;
  onExpand: () => void;
  onCollapse: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="sidebar-chats-title"
      data-sidebar-tree-row
      role="treeitem"
      aria-selected={false}
      aria-expanded={expanded}
      title={title}
      onClick={onActivate}
      onKeyDown={(event) => handleSidebarTreeKeyDown(event, {
        activate: onActivate,
        expand: () => { if (!expanded) onExpand(); },
        collapse: () => { if (expanded) onCollapse(); },
      })}
    >
      <svg className="sidebar-section-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m4.25 2.5 3.5 3.5-3.5 3.5" />
      </svg>
      {children}
    </button>
  );
}
