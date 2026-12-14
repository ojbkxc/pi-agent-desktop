import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

// Upstream (agegr/pi-web) files this fork deleted: modules its own components never
// imported, browser checks written for upstream UI the fork replaced (they never ran here and
// fail against it). A merge where upstream changed one of them brings it back as a
// modify/delete conflict that is easy to resolve the wrong way.
// A failure here means "take the deletion again", not "drop the path from this list".
//
// Deliberately NOT listed — the fork keeps and uses these, even though upstream
// deleted them (upstream never wired them, or rewrote the feature differently):
//   demo/, .github/workflows/demo-pages.yml   the fork keeps its demo site
//   lib/markdown-blocks.ts                    used by components/StreamingMarkdown.tsx
//   hooks/useStreamingSelector.ts             used by components/ChatWindow.tsx
//   lib/turn-duration.ts                      used by ChatWindow.tsx and MessageView.tsx
//   lib/favicon-badge.ts                      used by components/SessionSidebar.tsx
const DELETED = [
  "lib/highlight-queue.ts",
  "lib/turn-views.ts",
  "lib/stream-token-rate.ts",
  "lib/page-debug.ts",
  "lib/session-tree.ts",
  "lib/session-links.ts",
  "lib/project-groups.ts",
  "lib/file-tree-expansion.ts",
  "lib/minimap-preview-lock.ts",
  "lib/notice-text.ts",
  "lib/session-stats-format.ts",
  "hooks/useSidebarMotion.ts",
  "hooks/useFilesPlacement.ts",
  "components/side-tab-state.ts",
  "components/PiWebTitle.tsx",
  "e2e/model-context.mjs",
  "e2e/model-discovery.mjs",
  "e2e/model-order.mjs",
  "e2e/model-selector.mjs",
  "e2e/session-navigation.mjs",
  "e2e/project-navigation.mjs",
  "e2e/streaming-metrics.mjs",
];

test("upstream files this fork deleted stay deleted", () => {
  const back = DELETED.filter((path) => existsSync(new URL(`../${path}`, import.meta.url)));
  assert.deepEqual(back, [], `an upstream merge brought these back; delete them again: ${back.join(", ")}`);
});
