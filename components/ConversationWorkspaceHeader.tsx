"use client";

import type { MouseEventHandler, ReactNode, Ref } from "react";

type DragBinding = {
  "data-tauri-drag-region"?: "deep";
  onMouseDown?: MouseEventHandler<HTMLElement>;
};

interface HeaderAction {
  label: string;
  title?: string;
  onSelect: () => void;
}

interface ToggleAction extends HeaderAction {
  shown: boolean;
  controls: string;
}

export interface ConversationWorkspaceHeaderProps {
  headerRef: Ref<HTMLDivElement>;
  dragBinding?: DragBinding;
  macInset: boolean;
  isMobile: boolean;
  mobileFileToggleVisible: boolean;
  rightPanelOpen: boolean;
  title: string;
  subtitle: string;
  workspace?: { projectLabel: string; path: string; branchLabel: string } | null;
  chatContext: boolean;
  usageSummary?: string;
  navigationAction?: HeaderAction;
  backAction?: HeaderAction;
  trustAction?: HeaderAction;
  terminalAction?: ToggleAction;
  fileAction?: ToggleAction;
  /** Existing native/DOM More menu and feature popovers stay owned by the controller. */
  moreActions?: ReactNode;
  featurePopover?: ReactNode;
  windowControls?: ReactNode;
}

function NavigationIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
  </svg>;
}

function WorkspaceIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
  </svg>;
}

/**
 * Conversation identity and common actions, not their business decisions.
 * The controller supplies the exact current project/branch, permission action,
 * usage summary, and handlers. The existing More/feature layers retain their
 * refs and state; this header only gives them a stable visual home.
 */
export function ConversationWorkspaceHeader({
  headerRef, dragBinding, macInset, isMobile, mobileFileToggleVisible,
  rightPanelOpen, title, subtitle, workspace, chatContext, usageSummary,
  navigationAction, backAction, trustAction, terminalAction, fileAction,
  moreActions, featurePopover, windowControls,
}: ConversationWorkspaceHeaderProps) {
  const reservePanelLane = !rightPanelOpen && (!isMobile || mobileFileToggleVisible);
  return (
    <div
      ref={headerRef}
      className={`app-topbar conversation-workspace-header${macInset ? " app-topbar--mac-inset" : ""}${reservePanelLane ? " app-topbar--panel-closed" : ""}${workspace ? " app-topbar--workspace" : ""}`}
      {...dragBinding}
      style={{ display: "flex", alignItems: "center", flexShrink: 0, height: "calc(36px + env(safe-area-inset-top))", paddingTop: "env(safe-area-inset-top)", background: "var(--bg-panel)" }}
    >
      {navigationAction && (
        <button type="button" className="native-icon-button conversation-header-navigation"
          onClick={navigationAction.onSelect} title={navigationAction.title ?? navigationAction.label}
          aria-controls="session-sidebar" aria-expanded={false} aria-haspopup={isMobile ? "dialog" : undefined}
          aria-label={navigationAction.label}>
          <NavigationIcon />
        </button>
      )}
      <div className={`app-topbar-title conversation-header-identity${workspace ? " app-topbar-title--workspace" : ""}`} title={title}>
        <span className="conversation-header-name">{title}</span>
        {workspace ? (
          <small className="app-topbar-workspace conversation-header-context" title={`${workspace.path} · ${workspace.branchLabel}`}>
            <span className="conversation-header-project">{workspace.projectLabel}</span>
            <span aria-hidden="true">/</span>
            <span className="conversation-header-branch">{workspace.branchLabel}</span>
          </small>
        ) : subtitle ? (
          <small className={chatContext ? "app-topbar-chat-context" : undefined}>{subtitle}</small>
        ) : null}
      </div>
      {usageSummary && <span className="app-topbar-usage conversation-header-usage" title={usageSummary}>{usageSummary}</span>}
      {backAction && (
        <button type="button" className="app-topbar-back conversation-header-back"
          onClick={backAction.onSelect} title={backAction.title ?? backAction.label} aria-label={backAction.label}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <line x1="19" y1="12" x2="5" y2="12" /><polyline points="12 19 5 12 12 5" />
          </svg>
          <span className="conversation-header-back-label">{backAction.label}</span>
        </button>
      )}
      {trustAction && (
        <button type="button" className="conversation-header-trust"
          onClick={trustAction.onSelect} title={trustAction.title ?? trustAction.label} aria-label={trustAction.label}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" /><path d="M12 8v4" /><path d="M12 16h.01" />
          </svg>
          <span className="conversation-header-trust-label">{trustAction.label}</span>
        </button>
      )}
      {moreActions}
      {terminalAction && (
        <button type="button" className="main-file-toggle terminal-toggle"
          onClick={terminalAction.onSelect} aria-controls={terminalAction.controls}
          aria-expanded={terminalAction.shown} title={terminalAction.title ?? terminalAction.label}
          aria-label={terminalAction.label}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
          </svg>
        </button>
      )}
      {fileAction && (
        <button type="button" className="main-file-toggle" onClick={fileAction.onSelect}
          aria-controls={fileAction.controls} aria-expanded={fileAction.shown}
          title={fileAction.title ?? fileAction.label} aria-label={fileAction.label}>
          <WorkspaceIcon />
        </button>
      )}
      {featurePopover}
      {windowControls}
    </div>
  );
}


/** The mobile reading column has one explicit permission notice, using the
 * same controller-provided action as the desktop header. */
export function MobileWorkspaceTrustNotice({ action }: { action: HeaderAction }) {
  return (
    <button type="button" onClick={action.onSelect}
      title={action.title ?? action.label} aria-label={action.label}
      className="conversation-mobile-trust-banner" data-mobile-trust-banner="true">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" /><path d="M12 8v4" /><path d="M12 16h.01" />
      </svg>
      <span>{action.label}</span>
    </button>
  );
}

export interface WorkspaceToolTabHeaderProps {
  macInset: boolean;
  dragBinding?: DragBinding;
  tabs: ReactNode;
  treeAction?: HeaderAction & { shown: boolean };
  expandAction: HeaderAction & { expanded: boolean };
  closeAction: HeaderAction & { shown: boolean };
  windowControls?: ReactNode;
}

/** Stable tab strip: real TabBar owns tabs and the controller owns all actions. */
export function WorkspaceToolTabHeader({
  macInset, dragBinding, tabs, treeAction, expandAction, closeAction, windowControls,
}: WorkspaceToolTabHeaderProps) {
  return (
    <div className={`right-panel-tab-strip workspace-tool-tab-header${macInset ? " right-panel-tab-strip--mac-inset" : ""}`} {...dragBinding}>
      <div className="file-tab-bar-slot">{tabs}</div>
      {treeAction && (
        <button type="button" className={`file-workbench-icon-button file-tree-toggle${treeAction.shown ? " is-active" : ""}`}
          onClick={treeAction.onSelect} title={treeAction.title ?? treeAction.label}
          aria-label={treeAction.label} aria-pressed={treeAction.shown}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="4.25" cy="5.25" r="1.35" fill="currentColor" stroke="none" /><path d="M7.75 5.25H21" />
            <circle cx="4.25" cy="12" r="1.35" fill="currentColor" stroke="none" /><path d="M7.75 12H21" />
            <circle cx="4.25" cy="18.75" r="1.35" fill="currentColor" stroke="none" /><path d="M7.75 18.75H21" />
          </svg>
        </button>
      )}
      <button type="button" className="file-panel-expand-button" onClick={expandAction.onSelect}
        aria-controls="file-panel" aria-pressed={expandAction.expanded}
        title={expandAction.title ?? expandAction.label} aria-label={expandAction.label}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d={expandAction.expanded
            ? "M4 9V4h5M20 15v5h-5M4 15v5h5M20 9V4h-5"
            : "M15 4h5v5M9 20H4v-5M20 15v5h-5M4 9V4h5"} />
        </svg>
      </button>
      {/* The panel's own way out remains first modal focus target. */}
      <button type="button" className="file-workbench-icon-button right-panel-close-button"
        data-autofocus onClick={closeAction.onSelect} aria-controls="file-panel"
        aria-expanded={closeAction.shown} aria-keyshortcuts="Meta+\\ Control+\\"
        title={closeAction.title ?? closeAction.label} aria-label={closeAction.label}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
      {windowControls}
    </div>
  );
}
