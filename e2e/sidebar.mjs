import assert from "node:assert/strict";

/*
 * The sidebar's sessions and files in either layout: on a desktop the files
 * sit below the sessions by default (both in view; the files section may be
 * folded to its header row), phones and Settings › General › File browser
 * "Separate tab" show one tab at a time. Both panels keep their ids in both.
 */

/** Shows the explorer: the Files tab, or the files section opened. */
export async function showSidebarFiles(page) {
  const files = page.locator("#session-sidebar-panel-files");
  const tab = page.getByRole("tab", { name: "Files", exact: true });
  const toggle = files.locator(".sidebar-files-section-toggle");
  await tab.or(toggle).first().waitFor();
  if (await tab.count()) {
    if (await tab.getAttribute("aria-selected") !== "true") await tab.click();
  } else if (await toggle.getAttribute("aria-expanded") !== "true") {
    await toggle.click();
  }
  await files.locator(".sidebar-files-body").waitFor({ state: "visible" });
}

/** Shows the session rows: the Sessions tab, or nothing to do below the files. */
export async function showSidebarSessions(page) {
  const tab = page.getByRole("tab", { name: "Sessions", exact: true });
  await tab.or(page.locator(".sidebar-brand")).first().waitFor();
  if (await tab.count() && await tab.getAttribute("aria-selected") !== "true") await tab.click();
  await page.locator("#session-sidebar-panel-sessions").waitFor({ state: "visible" });
}

/**
 * On a desktop both regions show by default; "Separate tab" brings the tabs
 * back and "Below sessions" returns, the file tree mounted throughout: its
 * own root stays on the page and its file search keeps its query, which a
 * remount would lose (open folders would come back from the per-folder
 * memory, so they prove nothing).
 */
export async function checkFilesPlacement(page) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  const sessions = page.getByRole("region", { name: "Sessions", exact: true });
  const files = page.getByRole("region", { name: "Files", exact: true });
  const tablist = page.getByRole("tablist", { name: "Sidebar view", exact: true });
  await sessions.waitFor();
  await files.waitFor();
  assert.equal(await tablist.count(), 0, "No tabs while the files sit below the sessions");
  await showSidebarFiles(page);
  await page.getByRole("separator", { name: "Resize file browser", exact: true }).waitFor();
  const fileSearch = files.getByRole("button", { name: "Search files", exact: true });
  const fileQuery = page.locator("#file-search-input");
  if (await fileSearch.getAttribute("aria-expanded") !== "true") await fileSearch.click();
  await fileQuery.fill("e2e-placement");
  // FileExplorer's root, not the scroll box the sidebar always renders around it.
  const tree = await page.locator("#session-sidebar-panel-files .sidebar-files-scroll > *").first().elementHandle();
  const choose = async (label) => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.locator(".settings-section-tabs").getByRole("button", { name: "General", exact: true }).click();
    const radio = page.getByRole("radio", { name: label, exact: true });
    await radio.locator("..").click();
    assert.equal(await radio.isChecked(), true);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Settings", exact: true }).waitFor({ state: "hidden" });
  };

  await choose("Separate tab");
  await tablist.waitFor();
  assert.equal(await tablist.getByRole("tab").count(), 2);
  assert.equal(await tablist.getByRole("tab", { name: "Files", exact: true }).count(), 1);
  assert.equal(await sessions.count() + await files.count(), 0, "The panels are the tabs' again");
  assert.equal(await page.locator(".sidebar-files-section").count(), 0);
  await showSidebarFiles(page);
  await page.getByRole("tabpanel", { name: "Files", exact: true }).waitFor();

  await choose("Below sessions");
  await sessions.waitFor();
  await files.waitFor();
  assert.equal(await tablist.count(), 0);
  assert.equal(await tree.evaluate((element) => element.isConnected), true, "Switching layouts keeps the file tree mounted");
  assert.equal(await fileQuery.inputValue(), "e2e-placement", "and its file search");
  await tree.dispose();
  await fileQuery.fill("");
  await fileSearch.click();
  await fileQuery.waitFor({ state: "detached" });
}

/**
 * Moving the mouse over an unopened session used to load the transcript into
 * a cache the actual session loader never consulted. Exercise the row and
 * record the exact request prefix before the regular click path runs.
 */
export async function checkSessionRowOpensWithoutPrefetch(page, { id, rowTitle, transcriptText }) {
  const showSidebar = page.getByRole("button", { name: "Show sidebar", exact: true });
  if (await showSidebar.isVisible()) await showSidebar.click();
  // The fork's session tree is always part of the desktop sidebar; unlike
  // upstream layouts it has neither a Sessions tab nor .sidebar-brand.
  const pathname = `/api/sessions/${encodeURIComponent(id)}`;
  const requests = [];
  const record = (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === pathname) requests.push(url);
  };
  page.on("request", record);
  try {
    const row = page.getByRole("treeitem").filter({ hasText: rowTitle }).first();
    if (!(await row.isVisible().catch(() => false))) {
      // A project group lists at most MAX_VISIBLE_PROJECT_SESSIONS rows before
      // its "Show N more" button. This check is about the hover prefetch, not
      // about where the row sits in the group, so expand the groups first.
      // (The archived toggle shares the class; expanding it would open a
      // different list, so leave it alone.)
      const showMore = page.locator(".sidebar-project-tree-show-more:not(.sidebar-chats-archived-toggle)");
      for (const button of await showMore.all()) {
        if (await button.isVisible().catch(() => false)) {
          await button.click({ timeout: 2000 }).catch(() => {});
        }
      }
    }
    await row.hover();
    const afterHover = requests.length;
    await row.click();
    await page.getByText(transcriptText, { exact: true }).waitFor();
    assert.equal(afterHover, 0, "Hover must not fetch an unopened session");
    assert.ok(requests.some((url) => url.searchParams.get("tree") === "summary"),
      "Click still uses the existing summary-window loader");
    assert.ok(!requests.some((url) => url.searchParams.has("deferThinking") && !url.searchParams.has("tree")),
      "Opening a session must not issue a duplicate body prefetch");
  } finally {
    page.off("request", record);
  }
}
