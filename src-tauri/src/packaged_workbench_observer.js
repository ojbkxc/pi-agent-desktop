// Dedicated packaged-rehearsal receipt observer. Observe actual compiled Next UI;
// never create or spoof elements, submit prompts or expose native credentials.
(async () => {
  const session = "independent-combined-workbench-fixture";
  const title = "combined-workbench-fixed-synthetic-session";
  const reply = "combined-workbench-fixed-synthetic-reply";
  function fixedIdleState(live,session){
    const state=live?.state,queued=state?.queuedMessages;
    if(live?.running!==true||state?.sessionId!==session||typeof state.ownedNativeQueueCaptureObserved!=="boolean"||
      !["isRunning","isAgentRunActive","isStreaming","isPromptRunning","isCompacting","isBashRunning"].every(k=>state[k]===false)||state.pendingMessageCount!==0||
      !["steering","followUp","pending"].every(k=>Array.isArray(queued?.[k])&&queued[k].length===0))return undefined;
    return state.ownedNativeQueueCaptureObserved;
  }
  function stillSelected(href,session,row){return href==="http://127.0.0.1:30142/?session="+session&&!!row?.isConnected&&row.getClientRects().length>0&&row.getAttribute("aria-selected")==="true";}
  const visible = el => !!el && el.getClientRects().length > 0;
  const pause = () => new Promise(resolve => setTimeout(resolve, 200));
  let selected = false;
  let readyRow = null;
  let prereqsVerified = null;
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
      const rowSelected = row?.getAttribute("aria-selected") === "true";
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
      if (rowSelected) checkpoint("synthetic-row-selected");
      if (userHistory) checkpoint("user-history-visible");
      if (assistantHistory) checkpoint("assistant-history-visible");
      // A catalogue row can render before the initial cwd/blank composer is
      // committed. Do not spend the one actual click during that startup
      // transition. Require the real sidebar to report readiness and the
      // same actionable row across two observations of the complete UI.
      const actionable = invoke && nativeMarker && productionAssets && visible(sidebar)
        && sidebar.getAttribute("aria-busy") === "false" && composer
        && visible(row) && row.isConnected && !row.closest("[inert]")
        && row.getAttribute("aria-disabled") !== "true"
        && document.visibilityState === "visible" && document.readyState === "complete"
        && location.pathname === "/" && location.search === "" && !rowSelected;
      if (!selected) {
        if (actionable && readyRow === row) {
          checkpoint("navigation-ready");
          selected = true;
          row.click();
          checkpoint("synthetic-row-clicked");
        }
        readyRow = actionable ? row : null;
      }
      if (selected && selectedUrl && rowSelected && nativeMarker && productionAssets && visible(sidebar) && composer && userHistory && assistantHistory) {
        if (!prereqsVerified) {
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
          prereqsVerified = { headers };
        }
        const { headers } = prereqsVerified;
        // Only the ACTUAL selected, idle fixed session. GET never creates or
        // resumes it; a missing wrapper/response is not compatible evidence.
        const identity = async () => {
          const res=await fetch("/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(5000)});
          const value=res.headers.get("x-pi-desktop-instance");
          return res.status===204&&typeof value==="string"&&/^[a-f0-9]{64}$/.test(value)?value:null;
        };
        const instance=await identity();
        const stateResponse=await fetch("/api/agent/"+session+"?systemPrompt=0",{headers,redirect:"error",signal:AbortSignal.timeout(5000)});
        if(!instance||stateResponse.status!==200||!stateResponse.body){checkpoint("session-state-rejected");return;}
        const reader=stateResponse.body.getReader();let bytes=0;const chunks=[];
        try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>65536){await reader.cancel();checkpoint("session-state-rejected");return;}chunks.push(part.value);}}
        finally{reader.releaseLock();}
        const buffer=new Uint8Array(bytes);let offset=0;for(const part of chunks){buffer.set(part,offset);offset+=part.byteLength;}
        let live;try{live=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(buffer));}catch{checkpoint("session-state-rejected");return;}
        // History renders before the parallel SSE stream finishes initializing
        // the idle wrapper. Wait briefly only for strictly absent wrapper state;
        // reject malformed, queued, active, wrong-session or changed-instance replies.
        if(live&&typeof live==="object"&&!Array.isArray(live)&&Object.keys(live).length===1&&live.running===false){
          if(await identity()!==instance||!stillSelected(location.href,session,row)){checkpoint("session-state-rejected");return;}
          await pause();
          continue;
        }
        const ownedSdkRuntimeObserved=fixedIdleState(live,session);
        if(typeof ownedSdkRuntimeObserved!=="boolean"||await identity()!==instance||!stillSelected(location.href,session,row)){
          checkpoint("session-state-rejected");return;
        }
        checkpoint("session-state-verified");
        const receipt = await invoke("report_independent_packaged_workbench_receipt", {serialized:JSON.stringify({
          schemaVersion:2,kind:"real-independent-packaged-workbench",nativeMarker:true,productionAssets:true,
          sidebar:true,composer:true,syntheticHistory:true,readOnlySession:true,updateDenied:true,
          idleSessionVerified:true,ownedSdkRuntimeObserved,instanceId:instance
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
