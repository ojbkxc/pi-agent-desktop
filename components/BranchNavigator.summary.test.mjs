import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const navigatorSource = (await readFile(new URL("./BranchNavigator.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const chatInputSource = (await readFile(new URL("./ChatInput.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const composerNoticesSource = (await readFile(new URL("./ComposerRuntimeNotices.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const hookSource = (await readFile(new URL("../hooks/useAgentSession.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const branchSummarySource = (await readFile(new URL("../hooks/useBranchSummary.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const themeSource = (await readFile(new URL("../app/native-theme.css", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("a plain click stays a plain switch; the summarized switch is its own action", () => {
  // Rows are also how branches are browsed, so asking on every click would get in the way.
  assert.match(navigatorSource, /onClick=\{onSelect \? \(\) => onSelect\(rep\.entry\.id\) : undefined\}/);
  assert.match(navigatorSource, /summary && !isOnPath && summary\.targetId !== rep\.entry\.id && \(/);
  assert.match(navigatorSource, /onLeafChange\(id, \{ summarize: true, customInstructions: customInstructions\.trim\(\) \|\| undefined \}\)/);
  // Locked switching hides the action with the click.
  assert.match(navigatorSource, /useMemo<BranchSummaryControls \| undefined>\(\(\) => locked \? undefined :/);
  // Touch screens have no hover to reveal it.
  assert.match(themeSource, /@media \(hover: none\) \{\s*\.branch-summary-action \{ opacity: 1; \}/);
});

test("the plain switch is a native keyboard action and stays separate from summary", () => {
  assert.match(navigatorSource, /const RowContent = onSelect \? "button" : "div";/);
  assert.match(navigatorSource, /<RowContent[\s\S]*?aria-current=\{isActive \|\| undefined\}[\s\S]*?<\/RowContent>\s*\{summary &&/);
  assert.match(navigatorSource, /const selectBranch = locked \? undefined : handleSelect;/);
  assert.match(navigatorSource, /className="branch-summary-action"[\s\S]*?onClick=\{\(\) => summary.open\(rep.entry.id\)\}/);
  assert.match(navigatorSource, /panel.querySelector<HTMLButtonElement>\("button.branch-tree-select"\) \?\? panel/);
  assert.match(themeSource, /button\.branch-tree-select:focus-visible \{\s*outline:/);
});

test("the summary runs server-first, can be stopped, and holds the composer", () => {
  assert.match(branchSummarySource, /type: "navigate_tree",\s*targetId: leafId,\s*summarize: true,/);
  assert.match(branchSummarySource, /sendAgentCommand\(sid, \{ type: "abort_branch_summary" \}\)/);
  assert.match(hookSource, /agentRunningRef\.current \|\| bashRunningRef\.current \|\| branchSummaryHolds\(branchSummarySessionIdRef\.current, sessionIdRef\.current\)\) \{\s*restoreSubmission/);
  assert.match(chatInputSource, /<ComposerRuntimeNotices[\s\S]*?branchSummaryPending=\{branchSummaryPending\}[\s\S]*?onAbortBranchSummary=\{onAbortBranchSummary\}/);
  assert.match(composerNoticesSource, /\{branchSummaryPending && <Notice[\s\S]*?onClick=\{onAbortBranchSummary\}[\s\S]*?chat\.branchSummarizing/);
  assert.match(composerNoticesSource, /function NoticeAction[\s\S]*?<button type="button" className="composer-runtime-notice-action" onClick=\{onClick\}/);
});
