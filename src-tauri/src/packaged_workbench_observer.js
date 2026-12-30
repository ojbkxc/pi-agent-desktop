// Dedicated launcher-only native observer. Observe actual compiled Next UI;
// never create or spoof elements, submit prompts or expose native credentials.
(async () => {
  const session = "independent-combined-workbench-fixture";
  const title = "combined-workbench-fixed-synthetic-session";
  const reply = "combined-workbench-fixed-synthetic-reply";
  const visible = el => !!el && el.getClientRects().length > 0;
  const pause = () => new Promise(resolve => setTimeout(resolve, 200));
  let selected = false;
  try {
    for (let i = 0; i < 300; i++) {
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      const nativeMarker = document.documentElement?.classList.contains("native-desktop");
      const productionAssets = !!document.querySelector('script[src^="/_next/static/"]');
      const sidebar = document.querySelector(".sidebar-project-tree");
      const rowTitle = [...document.querySelectorAll(".session-item-title")].find(el => el.textContent.trim() === title);
      const row = rowTitle?.closest("[data-sidebar-tree-row]");
      const selectedUrl = location.search === "?session=" + session;
      const composer = visible(document.querySelector(".chat-input-textarea"));
      const userHistory = !!document.querySelector('[data-entry-id="combined-user"]')?.textContent.includes(title);
      const assistantHistory = !!document.querySelector('[data-entry-id="combined-assistant"]')?.textContent.includes(reply);
      if (invoke && nativeMarker && productionAssets && sidebar && visible(row) && !selected) {
        row.click();
        selected = true;

      }
      if (selected && selectedUrl && nativeMarker && productionAssets && visible(sidebar) && composer && userHistory && assistantHistory) {
        const token = await invoke("get_desktop_api_token");
        if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) { return; }

        const headers = {"x-pi-desktop-token":token};
        const sessions = await fetch("/api/sessions", {headers,redirect:"error"});
        if (!sessions.ok) { return; }

        const body = await sessions.json();
        if (!Array.isArray(body.sessions) || body.sessions.length !== 1 || body.sessions[0]?.id !== session ||
            !Array.isArray(body.runningSessionIds) || body.runningSessionIds.length !== 0) { return; }

        const update = await fetch("/api/updates?refresh=1", {headers,redirect:"error"});
        if (update.status !== 403 || (await update.json()).error !== "Independent development has no configured release feed") { return; }

        // All actual production UI, token, selected session and update gates
        // passed. No new command or debug ACL. The exact native window title
        // callback checks the local scope and owned lock before normal quit.
        document.title = "INDEPENDENT_PACKAGED_WORKBENCH_VERIFIED_V1";
        return;
      }
      await pause();
    }

  } catch { /* no success receipt */ }
})();
