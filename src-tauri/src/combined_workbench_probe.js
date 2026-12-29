// Test-only native initialization observer. Observe actual compiled Next UI;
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
      if (invoke && nativeMarker && productionAssets && sidebar && visible(row) && !selected) {
        row.click();
        selected = true;
      }
      if (selected && location.search === "?session=" + session &&
          nativeMarker && productionAssets && visible(sidebar) &&
          visible(document.querySelector(".chat-input-textarea")) &&
          document.querySelector('[data-entry-id="combined-user"]')?.textContent.includes(title) &&
          document.querySelector('[data-entry-id="combined-assistant"]')?.textContent.includes(reply)) {
        const token = await invoke("get_desktop_api_token");
        if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return;
        const headers = {"x-pi-desktop-token":token};
        const sessions = await fetch("/api/sessions", {headers,redirect:"error"});
        if (!sessions.ok) return;
        const body = await sessions.json();
        if (!Array.isArray(body.sessions) || body.sessions.length !== 1 || body.sessions[0]?.id !== session ||
            !Array.isArray(body.runningSessionIds) || body.runningSessionIds.length !== 0) return;
        const update = await fetch("/api/updates?refresh=1", {headers,redirect:"error"});
        if (update.status !== 403 || (await update.json()).error !== "Independent development has no configured release feed") return;
        const receipt = await invoke("report_independent_combined_workbench_probe", {serialized:JSON.stringify({
          schemaVersion:1,kind:"real-independent-workbench",nativeMarker:true,productionAssets:true,
          sidebar:true,composer:true,syntheticHistory:true,readOnlySession:true,updateDenied:true
        })});
        if (receipt.status === "verified") await invoke("quit_app");
        return;
      }
      await pause();
    }
  } catch { /* The host times out; never echo raw UI or credential material. */ }
})();
