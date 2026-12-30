import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// This checkout is CRLF; normalize so the multi-line anchors below match.
const shell = (await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const frame = (await readFile(new URL("./ConversationWorkspaceFrame.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const header = (await readFile(new URL("./ConversationWorkspaceHeader.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const mobileFocus = await readFile(new URL("../hooks/useMobileNavigationFocus.ts", import.meta.url), "utf8");
const theme = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

function openingTag(id) {
  const start = frame.indexOf(`id="${id}"`);
  assert.ok(start > 0, `#${id} not found`);
  return frame.slice(start, frame.indexOf(">\n", start));
}

// Closed, both side panels are only slid off-screen or squeezed to 0px. Without
// inert their controls stay in the Tab order and the accessibility tree.
test("the closed sidebar is inert", () => {
  assert.match(openingTag("session-sidebar"), /inert=\{rightPanelOverlay \|\| !sidebarOpen \|\| \(isMobile && !mobileSidebarReady\)\}/);
});

test("the closed right panel is inert", () => {
  assert.match(openingTag("file-panel"), /inert=\{!rightPanelOpen \|\| sidebarOverlay\}/);
});

test("workspace overlays remove obscured conversation and sidebar controls from the focus tree", () => {
  assert.match(shell, /rightPanelOverlay = rightPanelOpen && \(compactWorkspace \|\| rightPanelFullWidth\)/);
  assert.match(frame, /const conversationCovered = rightPanelOverlay \|\| sidebarOverlay./);
  assert.match(frame, /className="app-main-column" inert=\{conversationCovered\}/);
  assert.match(openingTag("file-panel"), /role=\{rightPanelOverlay \? "dialog" : undefined\}/);
  assert.match(openingTag("file-panel"), /aria-modal=\{rightPanelOverlay \|\| undefined\}/);
  assert.match(shell, /rightPanelOverlay=\{rightPanelOverlay\}/);
  assert.match(shell, /rightPanelRef=\{setRightPanelRef\}/);
  assert.match(shell, /useWorkspaceOverlayFocus\(handleRightPanelClose, rightPanelOverlay, rightPanelOpen, isMobile\)/);
  assert.match(shell, /workspaceOverlayRef\.current = node/);
  assert.match(header, /className="file-workbench-icon-button right-panel-close-button"\s+data-autofocus/);
  assert.match(shell, /closeAction=\{\{[\s\S]*?onSelect: handleRightPanelClose/);
});

test("sidebar rows and icon buttons are finger-sized on a coarse pointer", () => {
  const start = theme.indexOf("@media (pointer: coarse) {\n  .app-sidebar .session-item");
  assert.ok(start > 0, "coarse-pointer sidebar block missing");
  const block = theme.slice(start, theme.indexOf("\n}\n", start));
  for (const rule of [
    /\.app-sidebar \.session-item \{ --session-row-height: 44px; \}/,
    /\.app-sidebar \.sidebar-header-row \{ height: 44px; \}/,
    /\.app-sidebar \.sidebar-project-tree-action,[\s\S]*?width: 44px;\s*height: 44px;/,
    /\.right-panel-toggle-button \{[\s\S]*?width: 44px !important;[\s\S]*?height: 44px;/,
  ]) assert.match(block, rule);
});


test("only the visible mobile sidebar takes modal ownership; obscured workbench surfaces are inert",()=>{
  assert.match(frame,/const sidebarOverlay = isMobile && sidebarOpen && mobileSidebarReady && !rightPanelOverlay;/);
  assert.match(openingTag("session-sidebar"),/role=\{sidebarOverlay \? "dialog" : undefined\}/);
  assert.match(openingTag("session-sidebar"),/aria-modal=\{sidebarOverlay \|\| undefined\}/);
  assert.match(openingTag("session-sidebar"),/aria-label=\{sidebarOverlay \? sidebarDialogLabel : undefined\}/);
  assert.match(frame,/data-workspace-region="notice" inert=\{conversationCovered\}/);
  assert.match(frame,/workspace-mobile-panel-toggle-slot" inert=\{sidebarOverlay\}/);
  assert.match(frame,/useMobileNavigationFocus\(\s*sidebarRef, sidebarOverlay, sidebarOpen, isMobile, rightPanelOverlay, onSidebarClose/);
  assert.match(mobileFocus,/useModalDismiss<HTMLDivElement>\(onClose, overlay,/);
  assert.match(mobileFocus,/return document\.querySelector<HTMLElement>\(\s*"\.conversation-header-navigation:not\(\[disabled\]\)"/);
  assert.match(shell,/focusAfterMobileNavigationRef\.current = true;\s*setSidebarOpen\(false\)/);
  assert.match(shell,/if \(!sidebarOpen && focusAfterMobileNavigationRef\.current\)[\s\S]*?chatInputRef\.current\?\.focus\(\)/);
  assert.match(shell,/onFocusComposer: settingsSection \|\| shortcutHelpOpen \|\| rightPanelOverlay \? undefined : focusComposerFromShortcut/);
});
