// Dedicated packaged-rehearsal receipt observer. Observe actual compiled Next UI;
// never create or spoof elements, submit prompts or expose native credentials.
(async () => {
  const session = "independent-combined-workbench-fixture";
  const title = "combined-workbench-fixed-synthetic-session";
  const reply = "combined-workbench-fixed-synthetic-reply";
  const visible = el => !!el && el.getClientRects().length > 0;
  const pause = () => new Promise(resolve => setTimeout(resolve, 200));
  let selected = false;
  const phases = new Set();
  const checkpoint = phase => {
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (!invoke || phases.has(phase)) return;
    phases.add(phase);
    try { void Promise.resolve(invoke("report_independent_packaged_workbench_phase",{phase})).catch(()=>{}); } catch { /* diagnostic only */ }
  };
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
      if (invoke) checkpoint("bridge-ready");
      if (nativeMarker) checkpoint("native-marker");
      if (productionAssets) checkpoint("production-assets");
      if (visible(sidebar)) checkpoint("sidebar-visible");
      if (visible(row)) checkpoint("synthetic-row-visible");
      if (selectedUrl) checkpoint("selection-url");
      if (composer) checkpoint("composer-visible");
      if (userHistory) checkpoint("user-history-visible");
      if (assistantHistory) checkpoint("assistant-history-visible");
      if (invoke && nativeMarker && productionAssets && sidebar && visible(row) && !selected) {
        row.click();
        selected = true;
        checkpoint("synthetic-row-clicked");
      }
      if (selected && selectedUrl && nativeMarker && productionAssets && visible(sidebar) && composer && userHistory && assistantHistory) {
        const token = await invoke("get_desktop_api_token");
        if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) { checkpoint("token-rejected"); return; }
        checkpoint("token-verified");
        const headers = {"x-pi-desktop-token":token};
        const sessions = await fetch("/api/sessions", {headers,redirect:"error"});
        if (!sessions.ok) { checkpoint("session-http-rejected"); return; }
        checkpoint("session-http-ok");
        const body = await sessions.json();
        if (!Array.isArray(body.sessions) || body.sessions.length !== 1 || body.sessions[0]?.id !== session ||
            !Array.isArray(body.runningSessionIds) || body.runningSessionIds.length !== 0) { checkpoint("session-list-rejected"); return; }
        checkpoint("session-list-verified");
        const update = await fetch("/api/updates?refresh=1", {headers,redirect:"error"});
        if (update.status !== 403 || (await update.json()).error !== "Independent development has no configured release feed") { checkpoint("update-rejected"); return; }
        checkpoint("update-denied");
        const receipt = await invoke("report_independent_packaged_workbench_receipt", {serialized:JSON.stringify({
          schemaVersion:1,kind:"real-independent-packaged-workbench",nativeMarker:true,productionAssets:true,
          sidebar:true,composer:true,syntheticHistory:true,readOnlySession:true,updateDenied:true
        })});
        if (receipt.status === "verified") await invoke("quit_app");
        else checkpoint("final-receipt-rejected");
        return;
      }
      await pause();
    }
    checkpoint("observer-timeout");
  } catch { checkpoint("observer-error"); }
})();
