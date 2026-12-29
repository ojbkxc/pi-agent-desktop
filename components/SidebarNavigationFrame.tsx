"use client";

import type { MouseEventHandler, ReactNode } from "react";
import type { DesktopPlatform } from "@/lib/desktop-window";

interface Props {
  desktopPlatform: DesktopPlatform;
  onWindowMouseDown?: MouseEventHandler<HTMLElement>;
  headerControls?: ReactNode;
  startActions: ReactNode;
  search: ReactNode;
  children: ReactNode;
}

/**
 * Conversation-first desktop/drawer layout. Controller supplies actions,
 * navigation and overlays; the frame knows nothing about sessions, projects,
 * requests or execution permissions. Keep the native chrome outside the
 * scrollable content and use the same shell for all navigation modes.
 */
export function SidebarNavigationFrame({
  desktopPlatform, onWindowMouseDown, headerControls, startActions, search, children,
}: Props) {
  return (
    <div className="session-sidebar sidebar-navigation-frame">
      <div
        className={`session-sidebar-header${desktopPlatform === "macos" ? " session-sidebar-header--mac-inset" : ""}`}
        data-tauri-drag-region={desktopPlatform ? "deep" : undefined}
        onMouseDown={onWindowMouseDown}
      >
        {headerControls && <div className="sidebar-controls-row">{headerControls}</div>}
        {startActions}
      </div>
      {search}
      {children}
    </div>
  );
}

/** Single growing region for local navigation or full-text search. */
export function SidebarNavigationViewport({ children }: { children: ReactNode }) {
  return <div className="sidebar-navigation-viewport">{children}</div>;
}
