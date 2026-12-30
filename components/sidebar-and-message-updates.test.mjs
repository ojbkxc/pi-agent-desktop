import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const sidebarSource = readFileSync(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");
const messageSource = readFileSync(new URL("./MessageView.tsx", import.meta.url), "utf8");
const footerSource = readFileSync(new URL("./ConversationMessageFooter.tsx", import.meta.url), "utf8");
const chatSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");

test("session rows keep the action menu reachable on touch devices", () => {
  assert.match(sidebarSource, /matchMedia\?\.\("\(hover: none\)"\)/);
  assert.match(sidebarSource, /hovered \|\| treeFocused \|\| touchMode \|\| menuOpen \?/);
});

test("message actions stay reachable for keyboard and touch users", () => {
  assert.match(messageSource, /className="message-copy-actions"/);
  assert.match(messageSource, /className="user-msg-actions"/);
  assert.match(footerSource, /aria-live="polite"/);
  assert.match(messageSource, /<MessageCopyButton[\s\S]*onCopy=\{copyContent\}/);
  assert.doesNotMatch(messageSource, /pointerEvents: hovered/);
  assert.doesNotMatch(messageSource, /opacity: hovered/);
});

test("busy sessions disable in-session edits without hiding the action", () => {
  const chatWindowSource = readFileSync(new URL("./ChatWindow.tsx", import.meta.url), "utf8");
  assert.match(chatWindowSource, /onEditContent=\{handleEditContent\}/);
  assert.match(chatWindowSource, /editDisabled=\{sessionBusy\}/);
  assert.match(messageSource, /disabled=\{editBlocked\}/);
  assert.match(messageSource, /t\("i18n\.editFromHereBusyTitle"\)/);
});

test("rename and delete failures surface an error instead of being swallowed", () => {
  assert.match(sidebarSource, /sidebar\.renameFailed/);
  assert.match(sidebarSource, /sidebar\.deleteFailed/);
  // Mutation errors belong to the actual notification shelf or delete
  // confirmation dialog, not the unrelated session-list load status.
  assert.match(sidebarSource, /reportActionError = useCallback\(\(message: string\) => \{\s*appNotify\.error\(\{ message \}\)/);
  assert.match(sidebarSource, /reportActionError\(t\("sidebar\.renameFailed"/);
  assert.match(sidebarSource, /if \(confirmDelete \|\| folderDeleteOpen\) setDeleteError\(message\);\s*else reportActionError\(message\)/);
  assert.match(sidebarSource, /<ChatConfirmDialog[\s\S]*?error=\{deleteError\}/);
  const shelf = readFileSync(new URL("./AppNoticeShelf.tsx", import.meta.url), "utf8");
  assert.match(shelf, /role="status"\s+aria-live="polite"/);
  assert.match(shelf, /\{notice\.message\}/);
  const confirmDialog = readFileSync(new URL("./ChatConfirmDialog.tsx", import.meta.url), "utf8");
  assert.match(confirmDialog, /error && <div role="alert"[^>]*>\{error\}/);
  assert.doesNotMatch(sidebarSource, /\/\* ignore \*\//);
});

test("interrupted tool calls render a cancelled marker instead of success styling", () => {
  // No paired result once the run is over ⇒ aborted; while the run goes on
  // (streaming, or parallel tools outliving their assistant message) ⇒ pending.
  assert.match(messageSource, /const pending = !result && \(isStreaming \|\| toolsPending\);/);
  assert.match(messageSource, /aborted=\{!result && !pending\}/);
  assert.match(messageSource, /t\("chat\.toolCancelled"\)/);
  // Aborted styling is neutral (text-dim marker, border token), distinct from the
  // green success border. The literal slate rgba that pinned this before was
  // replaced by the theme tokens; the intent — neutral, never success green — is
  // what this checks.
  assert.match(messageSource, /aborted \? "var\(--text-dim\)"/);
  assert.match(messageSource, /t\("chat\.toolCancelled"\)[\s\S]{0,240}solid var\(--border\)/);
  assert.doesNotMatch(messageSource, /chat\.toolCancelled"\)[\s\S]{0,240}(success|--accent)/);
  // Upstream's pending-state coverage: a still-running tool shows "running", not success,
  // and the parent re-renders the row only when that flag flips.
  assert.match(messageSource, /t\("chat\.toolRunning"\)/);
  assert.match(messageSource, /prev\.toolsPending === next\.toolsPending/);
  assert.match(chatSource, /toolsPending=\{agentRunning && idx > lastUserIdx\}/);
});
