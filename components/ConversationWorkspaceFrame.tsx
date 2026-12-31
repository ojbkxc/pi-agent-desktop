"use client";

import type { CSSProperties, ReactNode, Ref } from "react";
import type { useResizablePanel } from "@/hooks/useResizablePanel";
import { useMobileNavigationFocus } from "@/hooks/useMobileNavigationFocus";

/** Only layout-facing output of the controller's existing resizer.
 * The frame never owns width persistence, navigation or input state. */
type ResizeSurface = Pick<ReturnType<typeof useResizablePanel>, "width" | "isResizing" | "separatorProps">;

export interface ConversationWorkspaceFrameProps {
  /** Platform and visibility decisions supplied by the application controller. */
  isMobile: boolean;
  sidebarOpen: boolean;
  mobileSidebarReady: boolean;
  rightPanelOpen: boolean;
  rightPanelFullWidth: boolean;
  rightPanelOverlay: boolean;
  pageOpen: boolean;
  sidebarRef: Ref<HTMLDivElement>;
  centerColumnRef: Ref<HTMLDivElement>;
  rightPanelRef: Ref<HTMLDivElement>;
  sidebarResize: ResizeSurface;
  rightPanelResize: ResizeSurface;
  sidebarResizeTitle: string;
  rightPanelResizeTitle: string;
  panelDialogLabel: string;
  sidebarDialogLabel: string;
  onSidebarClose: () => void;
  onRightPanelClose: () => void;
  /** Stable, real application surfaces. None is duplicated when layout changes. */
  notice?: ReactNode;
  navigation: ReactNode;
  header: ReactNode;
  centerNotice?: ReactNode;
  conversation: ReactNode;
  coveringPage?: ReactNode;
  terminalDock: ReactNode;
  mobilePanelToggle?: ReactNode;
  rowOverlay?: ReactNode;
  toolPanel: ReactNode;
  appOverlays?: ReactNode;
}

/**
 * Conversation-first workspace frame.
 *
 * Owns the viewport geometry, navigation rail, reading column, dock, and
 * embedded/overlay tools. Existing class names are compatibility seams for
 * the native theme and responsive CSS. All application state, data loading,
 * permissions, component identity and focus restoration remain with the
 * controller/feature surfaces. A layout transition only changes placement
 * and accessibility: it must not remount a conversation or alternate viewer.
 */
export function ConversationWorkspaceFrame({
  isMobile, sidebarOpen, mobileSidebarReady, rightPanelOpen, rightPanelFullWidth,
  rightPanelOverlay, pageOpen, sidebarRef, centerColumnRef, rightPanelRef,
  sidebarResize, rightPanelResize, sidebarResizeTitle, rightPanelResizeTitle,
  panelDialogLabel, sidebarDialogLabel, onSidebarClose, onRightPanelClose, notice, navigation,
  header, centerNotice, conversation, coveringPage, terminalDock,
  mobilePanelToggle, rowOverlay, toolPanel, appOverlays,
}: ConversationWorkspaceFrameProps) {
  const sidebarOverlay = isMobile && sidebarOpen && mobileSidebarReady && !rightPanelOverlay;
  const focusedSidebarRef = useMobileNavigationFocus(
    sidebarRef, sidebarOverlay, sidebarOpen, isMobile, rightPanelOverlay, onSidebarClose,
  );
  const conversationCovered = rightPanelOverlay || sidebarOverlay;
  return (
    <>
    {/* Delayed mobile hydration must never flash an open navigation drawer;
        this is the existing AppShell transition guard, now owned by the frame. */}
    <style>{`
      @media (max-width: 640px) {
        .sidebar-overlay-backdrop.sidebar-mobile-pending {
          opacity: 0 !important;
          pointer-events: none !important;
        }
        .sidebar-container.sidebar-mobile-pending.sidebar-open {
          transform: translateX(calc(-100% - env(safe-area-inset-left)));
          box-shadow: none;
        }
      }
    `}</style>
    <div
      className="app-shell"
      data-workspace-frame=""
      data-mobile-navigation-open={sidebarOverlay || undefined}
      data-workspace-layout={rightPanelOverlay ? "overlay" : rightPanelOpen ? "split" : "conversation"}
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "var(--app-viewport-height, 100dvh)",
        paddingLeft: "env(safe-area-inset-left)",
        paddingRight: "env(safe-area-inset-right)",
        overflow: "hidden",
        background: "var(--bg)",
      }}
    >
      <div data-workspace-region="notice" inert={conversationCovered} style={{ display: "contents" }}>{notice}</div>
      <div data-workspace-row="" style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
        {/* The drawer backdrop remains in the row so it cannot steal height. */}
        <div
          className={`sidebar-overlay-backdrop${mobileSidebarReady ? "" : " sidebar-mobile-pending"}`}
          onClick={onSidebarClose}
          aria-hidden="true"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 199,
            background: "rgba(0,0,0,0.4)",
            opacity: sidebarOverlay ? 1 : 0,
            pointerEvents: sidebarOverlay ? "auto" : "none",
            transition: "opacity 0.25s var(--ease-native)",
          }}
        />
        <div
          ref={focusedSidebarRef}
          id="session-sidebar"
          role={sidebarOverlay ? "dialog" : undefined}
          aria-modal={sidebarOverlay || undefined}
          aria-label={sidebarOverlay ? sidebarDialogLabel : undefined}
          data-workspace-region="navigation"
          className={`app-sidebar sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${mobileSidebarReady ? "" : " sidebar-mobile-pending"}${sidebarResize.isResizing ? " sidebar-resizing" : ""}`}
          // Offscreen/zero-width panels and controls behind a modal workspace
          // must not participate in the focus or accessibility tree.
          inert={rightPanelOverlay || !sidebarOpen || (isMobile && !mobileSidebarReady)}
          style={{
            "--sidebar-width": `${sidebarResize.width}px`,
            background: "var(--bg-panel)",
            borderRight: "var(--hairline) solid var(--separator)",
            display: "flex",
            flexDirection: "column",
            flexShrink: 0,
            paddingTop: "env(safe-area-inset-top)",
            paddingBottom: "env(safe-area-inset-bottom)",
            zIndex: 200,
          } as CSSProperties}
        >
          {navigation}
        </div>
        {sidebarOpen && (
          <div
            {...sidebarResize.separatorProps}
            inert={conversationCovered}
            aria-controls="session-sidebar"
            className={`panel-resize-handle sidebar-resize-handle${sidebarResize.isResizing ? " is-resizing" : ""}`}
            data-resize-handle="sidebar"
            title={sidebarResizeTitle}
          />
        )}

        {/* The header only spans the main column, not the full-height tools. */}
        <div className="app-main-column" inert={conversationCovered} style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, overflow: "hidden" }}>
          {header}
          <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
            <div
              ref={centerColumnRef}
              data-workspace-region="center"
              inert={rightPanelFullWidth}
              style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0, position: "relative" }}
            >
              {/* Covering pages layer over the retained conversation, not the
                  terminal dock. All slot identities stay in the same tree. */}
              <div className="center-content">
                {centerNotice}
                <div data-workspace-region="conversation" inert={pageOpen} aria-hidden={pageOpen || undefined} style={{ flex: 1, overflow: "hidden", position: "relative" }}>
                  {conversation}
                </div>
                {coveringPage}
              </div>
              {terminalDock}
            </div>
          </div>
        </div>

        <div className="workspace-mobile-panel-toggle-slot" inert={sidebarOverlay} style={{ display: "contents" }}>{mobilePanelToggle}</div>
        <div
          aria-hidden="true"
          className={`right-panel-overlay-backdrop${rightPanelOpen ? " is-open" : ""}`}
          onClick={onRightPanelClose}
        />
        {rowOverlay}
        {rightPanelOpen && (
          <div
            {...rightPanelResize.separatorProps}
            inert={conversationCovered}
            aria-controls="file-panel"
            className={`panel-resize-handle right-panel-resize-handle${rightPanelResize.isResizing ? " is-resizing" : ""}`}
            data-resize-handle="right-panel"
            title={rightPanelResizeTitle}
          />
        )}

        {/* The embedded viewer is a full-height sibling of the main column.
            Full-width/mobile use the same viewer, now exposed as a dialog. */}
        <div
          ref={rightPanelRef}
          id="file-panel"
          data-workspace-region="tools"
          role={rightPanelOverlay ? "dialog" : undefined}
          aria-modal={rightPanelOverlay || undefined}
          aria-label={rightPanelOverlay ? panelDialogLabel : undefined}
          className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${rightPanelFullWidth ? " right-panel-full-width" : ""}${rightPanelResize.isResizing ? " right-panel-resizing" : ""}`}
          inert={!rightPanelOpen || sidebarOverlay}
          style={{
            "--right-panel-width": `${rightPanelResize.width}px`,
            display: "flex",
            flexDirection: "column",
            borderLeft: "var(--hairline) solid var(--separator)",
            background: "var(--bg)",
          } as CSSProperties}
        >
          {toolPanel}
        </div>
      </div>
      {appOverlays}
    </div>
    </>
  );
}
